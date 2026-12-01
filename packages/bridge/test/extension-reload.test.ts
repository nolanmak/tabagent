// #224 `tabagent extension reload`: the bridge asks a paired extension to reload itself and waits for it to come back.
// Real daemon, fake extensions; the reload is the fake closing its socket and a new one saying hello.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BROWSERS_FEATURE, EXTENSION_RELOAD_FEATURE } from "@tabagent/protocol";
import type { Daemon } from "../src/daemon";
import { createToken } from "../src/tokens";
import { saveConfig } from "../src/config";
import { FakeExt, rest, startDaemon } from "./helpers";

const WORK = "aaaaaaaa-1111-4111-8111-111111111111";
const HOME = "bbbbbbbb-2222-4222-8222-222222222222";
const RELOADABLE = ["files.resolve", BROWSERS_FEATURE, EXTENSION_RELOAD_FEATURE];

let daemons: Daemon[] = [];
afterEach(async () => {
  for (const d of daemons) await d.stop();
  daemons = [];
});
async function boot(opts = {}) {
  const r = await startDaemon(opts);
  daemons.push(r.d);
  return r;
}

async function browser(d: Daemon, browserId: string, browserName: string, extra: Record<string, unknown> = {}) {
  const e = new FakeExt(d.port);
  const w = await e.hello({ pairCode: d.newPairCode(), features: RELOADABLE, browserId, browserName, ...extra });
  if (w.type !== "welcome") throw new Error(JSON.stringify(w));
  return e;
}

/** Act like a reloading extension: ack, drop the socket, connect again with `buildId` after `delayMs`. */
function reloadsTo(d: Daemon, e: FakeExt, browserId: string, buildId: string, delayMs = 20, onBack?: (n: FakeExt) => void, browserName = "work") {
  void e.next("extension.reload", () => true, 5000).then(async (m) => {
    e.send({ type: "extension.reloading", id: m.id, ok: true });
    e.close();
    await new Promise((r) => setTimeout(r, delayMs));
    const n = new FakeExt(d.port);
    await n.hello({ secret: d.cfg.secret, features: RELOADABLE, browserId, browserName, extensionVersion: "9.9.10", buildId });
    onBack?.(n);
  });
}

const auditLines = (home: string) =>
  readFileSync(join(home, "audit.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));

describe("POST /v1/extension/reload", () => {
  it("sends extension.reload, waits for the reconnect and reports the new version and build id", async () => {
    const { d, base, cfg, home } = await boot();
    const e = await browser(d, WORK, "work", { buildId: "old111" });
    reloadsTo(d, e, WORK, "new222");
    const r = await rest(base, "/v1/extension/reload", cfg.secret, {});
    expect(r.status).toBe(200);
    expect(r.body.ok).toBe(true);
    expect(r.body.results).toEqual([
      { browserId: WORK, name: "work", outcome: "reloaded", from: { version: "9.9.9", buildId: "old111" }, to: { version: "9.9.10", buildId: "new222" } },
    ]);
    const msg = e.msgs.find((m) => m.type === "extension.reload");
    expect(Object.keys(msg).filter((k) => k !== "__seen").sort()).toEqual(["id", "type"]);
    const ev = auditLines(home).find((l) => l.event === "extension.reloaded");
    expect(ev).toMatchObject({ caller: "local", data: { browserId: WORK, browserName: "work", outcome: "reloaded", fromBuildId: "old111", toBuildId: "new222", toVersion: "9.9.10" } });
  });

  it("an extension without the feature gets nothing and the answer carries the manual hint", async () => {
    const { d, base, cfg, home } = await boot();
    const e = await browser(d, WORK, "work", { features: ["files.resolve", BROWSERS_FEATURE] });
    const r = await rest(base, "/v1/extension/reload", cfg.secret, {});
    expect(r.body.ok).toBe(false);
    expect(r.body.results[0]).toMatchObject({ browserId: WORK, outcome: "unsupported", from: { version: "9.9.9", buildId: null } });
    expect(r.body.results[0].hint).toContain("chrome://extensions");
    await new Promise((res) => setTimeout(res, 30));
    expect(e.msgs.some((m) => m.type === "extension.reload")).toBe(false);
    expect(e.ws.readyState).toBe(1);
    expect(auditLines(home).find((l) => l.event === "extension.reloaded")?.data.outcome).toBe("unsupported");
  });

  it("times out when the extension acks but never comes back", async () => {
    const { d, base, cfg } = await boot({ reloadWaitMs: 150 });
    const e = await browser(d, WORK, "work");
    void e.next("extension.reload").then((m) => {
      e.send({ type: "extension.reloading", id: m.id, ok: true });
      e.close();
    });
    const r = await rest(base, "/v1/extension/reload", cfg.secret, {});
    expect(r.body.ok).toBe(false);
    expect(r.body.results[0].outcome).toBe("timeout");
    expect(r.body.results[0].message).toMatch(/did not reconnect/);
    expect(r.body.results[0].hint).toContain("chrome://extensions");
  });

  it("times out with a different message when the extension never answers", async () => {
    const { d, base, cfg } = await boot({ reloadWaitMs: 150 });
    await browser(d, WORK, "work");
    const r = await rest(base, "/v1/extension/reload", cfg.secret, {});
    expect(r.body.results[0].outcome).toBe("timeout");
    expect(r.body.results[0].message).toMatch(/did not answer/);
  });

  it("an ok:false ack fails at once with the extension's reason", async () => {
    const { d, base, cfg } = await boot({ reloadWaitMs: 5000 });
    const e = await browser(d, WORK, "work");
    void e.next("extension.reload").then((m) => e.send({ type: "extension.reloading", id: m.id, ok: false, error: "not now" }));
    const t0 = Date.now();
    const r = await rest(base, "/v1/extension/reload", cfg.secret, {});
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.body.results[0]).toMatchObject({ outcome: "failed", message: "not now" });
  });

  it("reloads every connected browser by default, and only the named one with {browser}", async () => {
    const { d, base, cfg } = await boot();
    const a = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    const back: Record<string, FakeExt> = {};
    reloadsTo(d, a, WORK, "a2", 20, (n) => (back[WORK] = n), "work");
    reloadsTo(d, b, HOME, "b2", 20, (n) => (back[HOME] = n), "home");
    const all = await rest(base, "/v1/extension/reload", cfg.secret, {});
    expect(all.body.ok).toBe(true);
    expect(all.body.results.map((x: any) => [x.browserId, x.outcome, x.to.buildId])).toEqual([
      [WORK, "reloaded", "a2"],
      [HOME, "reloaded", "b2"],
    ]);
    await expect.poll(() => Object.keys(back).length).toBe(2);
    reloadsTo(d, back[HOME], HOME, "b3", 20, undefined, "home");
    const one = await rest(base, "/v1/extension/reload", cfg.secret, { browser: "home" });
    expect(one.body.results.map((x: any) => [x.browserId, x.to.buildId])).toEqual([[HOME, "b3"]]);
    expect(back[WORK].msgs.some((m) => m.type === "extension.reload")).toBe(false);
  });

  it("an unknown {browser} is NOT_FOUND; none connected is NO_EXTENSION", async () => {
    const { d, base, cfg } = await boot();
    const none = await rest(base, "/v1/extension/reload", cfg.secret, {});
    expect(none.status).toBe(503);
    expect(none.body.error.code).toBe("NO_EXTENSION");
    await browser(d, WORK, "work");
    const r = await rest(base, "/v1/extension/reload", cfg.secret, { browser: "nope" });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe("NOT_FOUND");
    const bad = await rest(base, "/v1/extension/reload", cfg.secret, { browser: 7 });
    expect(bad.body.error.code).toBe("BAD_REQUEST");
  });

  it("three reloads within a minute are not mistaken for a copied profile", async () => {
    const { d, base, cfg } = await boot();
    let cur = await browser(d, WORK, "work");
    for (const id of ["r1", "r2", "r3"]) {
      let next: FakeExt | undefined;
      // Keep the old socket open until the new hello is in: the reload races the close.
      void cur.next("extension.reload").then(async (m) => {
        cur.send({ type: "extension.reloading", id: m.id, ok: true });
        const n = new FakeExt(d.port);
        await n.hello({ secret: d.cfg.secret, features: RELOADABLE, browserId: WORK, browserName: "work", buildId: id });
        next = n;
      });
      const r = await rest(base, "/v1/extension/reload", cfg.secret, {});
      expect(r.body.results[0]).toMatchObject({ outcome: "reloaded", to: { buildId: id } });
      cur = next!;
    }
  });
});

describe("only the local owner", () => {
  it("refuses an agent token on both routes, and the tool routes do not know it", async () => {
    const { d, base, cfg } = await boot();
    const e = await browser(d, WORK, "work");
    const tok = createToken(cfg, "agent", "full", [], new Date());
    saveConfig(cfg);
    const r = await rest(base, "/v1/extension/reload", tok, {});
    expect(r.status).toBe(403);
    expect(r.body.error.code).toBe("UNAUTHORIZED");
    const v = await rest(base, "/v1/extension", tok);
    expect(v.status).toBe(403);
    for (const path of ["/v1/extension.reload", "/v1/call/extension.reload"]) {
      const t = await rest(base, path, cfg.secret, {});
      expect(t.body.ok).toBe(false);
    }
    const legacy = await rest(base, "/v1/call", cfg.secret, { tool: "extension.reload", params: {} });
    expect(legacy.body.ok).toBe(false);
    await new Promise((res) => setTimeout(res, 30));
    expect(e.msgs.some((m) => m.type === "extension.reload")).toBe(false);
  });

  it("refuses a request without a bearer token", async () => {
    const { base } = await boot();
    expect((await rest(base, "/v1/extension/reload", null, {})).status).toBe(401);
  });
});

describe("GET /v1/extension", () => {
  it("lists every connected browser's version, build id and whether it can reload itself", async () => {
    const { d, base, cfg } = await boot();
    await browser(d, WORK, "work", { buildId: "abc123" });
    await browser(d, HOME, "home", { features: ["files.resolve"] });
    const r = await rest(base, "/v1/extension", cfg.secret);
    expect(r.body).toEqual({
      ok: true,
      browsers: [
        { browserId: WORK, name: "work", version: "9.9.9", buildId: "abc123", reload: true },
        { browserId: HOME, name: "home", version: "9.9.9", buildId: null, reload: false },
      ],
    });
  });
});
