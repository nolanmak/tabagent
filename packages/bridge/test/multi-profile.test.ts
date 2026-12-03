// Several Chrome profiles on one bridge (docs/specs/multi-profile.md). Real daemon, fake extensions.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BROWSERS_FEATURE, PROTOCOL_VERSION, SESSION_NAMES_FEATURE } from "@tabagent/protocol";
import type { Daemon } from "../src/daemon";
import { EXT_ID, FakeExt, OTHER_ID, okEnvelope, pairedExt, rest, startDaemon } from "./helpers";

const WORK = "aaaaaaaa-1111-4111-8111-111111111111";
const HOME = "bbbbbbbb-2222-4222-8222-222222222222";
const FEATURES = ["files.resolve", BROWSERS_FEATURE];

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

/** Pair a fake browser with a fresh code (each profile pairs separately, D1). */
async function browser(d: Daemon, browserId: string, browserName: string, extra: Record<string, unknown> = {}) {
  const e = new FakeExt(d.port);
  const w = await e.hello({ pairCode: d.newPairCode(), features: FEATURES, browserId, browserName, ...extra });
  if (w.type !== "welcome") throw new Error(JSON.stringify(w));
  return e;
}

/** Answer every command with the browser's own view, after `delayMs`. */
function serve(e: FakeExt, label: string, delayMs = 0) {
  e.onCommand = (cmd) => {
    const result = cmd.tool === "tabs" ? { tabs: [{ tabId: 7, url: `https://${label}.test/`, title: label }], tabId: 7, url: `https://${label}.test/` } : { url: `https://${label}.test/`, from: label };
    const reply = () => e.send({ type: "result", id: cmd.id, ...okEnvelope(result, cmd.tool) });
    if (delayMs) setTimeout(reply, delayMs);
    else reply();
    return undefined;
  };
}

const call = (base: string, token: string, tool: string, body: unknown, session: string, headers: Record<string, string> = {}) =>
  rest(base, `/v1/${tool}`, token, body, { "x-tabagent-session": session, ...headers });

const commands = (e: FakeExt) => e.msgs.filter((m) => m.type === "command");

describe("simultaneous browsers", () => {
  it("two browsers pair and stay connected together; neither replaces the other", async () => {
    const { d, base, cfg } = await boot();
    const a = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    await new Promise((r) => setTimeout(r, 50));
    expect(a.ws.readyState).toBe(1);
    expect(b.ws.readyState).toBe(1);
    const s = await rest(base, "/v1/status", cfg.secret);
    expect(s.body.extension).toBe(true);
    expect(s.body.browsers.map((x: any) => [x.id, x.name, x.connected])).toEqual([
      [WORK, "work", true],
      [HOME, "home", true],
    ]);
  });

  it("two profiles racing for one pairing code: exactly one wins; the other pairs with a fresh code", async () => {
    const { d } = await boot();
    const code = d.pairCode!;
    const a = new FakeExt(d.port);
    const b = new FakeExt(d.port);
    await Promise.all([a.opened(), b.opened()]);
    const [ra, rb] = await Promise.all([
      a.hello({ pairCode: code, features: FEATURES, browserId: WORK, browserName: "work" }),
      b.hello({ pairCode: code, features: FEATURES, browserId: HOME, browserName: "home" }),
    ]);
    expect([ra.type, rb.type].sort()).toEqual(["error", "welcome"]);
    const loser = ra.type === "error" ? WORK : HOME;
    const again = new FakeExt(d.port);
    expect((await again.hello({ pairCode: d.newPairCode(), features: FEATURES, browserId: loser, browserName: "late" })).type).toBe("welcome");
    expect(d.browserList().filter((x) => x.connected)).toHaveLength(2);
  });

  it("browsers with saved secrets connecting at the same moment are both added", async () => {
    const { d } = await boot();
    (await browser(d, WORK, "work")).close();
    await new Promise((r) => setTimeout(r, 30));
    const a = new FakeExt(d.port);
    const b = new FakeExt(d.port);
    const [ra, rb] = await Promise.all([
      a.hello({ secret: d.cfg.secret, features: FEATURES, browserId: WORK, browserName: "work" }),
      b.hello({ secret: d.cfg.secret, features: FEATURES, browserId: HOME, browserName: "home" }),
    ]);
    expect([ra.type, rb.type]).toEqual(["welcome", "welcome"]);
    expect(d.browserList().filter((x) => x.connected).map((x) => x.id).sort()).toEqual([WORK, HOME].sort());
  });

  it("interleaved calls from sessions bound to different browsers each reach only their own socket", async () => {
    const { d, base, cfg } = await boot();
    const a = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    serve(a, "work", 400); // a slow browser must not hold up the other
    serve(b, "home");
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: "work" }, "A")).body.ok).toBe(true);
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: "home" }, "B")).body.ok).toBe(true);
    const order: string[] = [];
    const runs: Promise<any>[] = [];
    for (let i = 0; i < 5; i++) {
      runs.push(call(base, cfg.secret, "page.markdown", {}, "A").then((r) => (order.push("A"), r)));
      runs.push(call(base, cfg.secret, "page.markdown", {}, "B").then((r) => (order.push("B"), r)));
    }
    const out = await Promise.all(runs);
    out.forEach((r, i) => expect(r.body.result.from ?? JSON.stringify(r.body.result)).toContain(i % 2 === 0 ? "work" : "home"));
    // B's five calls all finished before A's slow ones: no cross-browser blocking.
    expect(order.slice(0, 5)).toEqual(["B", "B", "B", "B", "B"]);
    expect(commands(a).every((c) => c.session.id === "rest:local:A")).toBe(true);
    expect(commands(b).every((c) => c.session.id === "rest:local:B")).toBe(true);
    expect(commands(a)).toHaveLength(6);
    expect(commands(b)).toHaveLength(6);
    // The profile param never reaches the extension.
    expect(commands(a)[0].params.profile).toBeUndefined();
  });

  it("the same numeric tabId in two browsers never collides", async () => {
    const { d, base, cfg } = await boot();
    const a = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    serve(a, "work");
    serve(b, "home");
    await call(base, cfg.secret, "tabs", { action: "new", profile: "work" }, "A");
    await call(base, cfg.secret, "tabs", { action: "new", profile: "home" }, "B");
    const la = await call(base, cfg.secret, "tabs", { action: "list" }, "A");
    const lb = await call(base, cfg.secret, "tabs", { action: "list" }, "B");
    expect(JSON.stringify(la.body.result)).toContain("work.test");
    expect(JSON.stringify(lb.body.result)).toContain("home.test");
    await call(base, cfg.secret, "nav.goto", { tabId: 7, url: "https://x.test/" }, "B");
    const gotoA = commands(a).filter((c) => c.tool === "nav.goto");
    const gotoB = commands(b).filter((c) => c.tool === "nav.goto");
    expect(gotoA).toHaveLength(0);
    expect(gotoB).toHaveLength(1);
    expect(gotoB[0].params.tabId).toBe(7);
  });

  it("one browser disconnecting fails only its own in-flight commands and sessions", async () => {
    const { d, base, cfg } = await boot();
    const a = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    serve(b, "home");
    a.onCommand = () => undefined; // never answers
    serve(a, "work");
    await call(base, cfg.secret, "tabs", { action: "new", profile: "work" }, "A");
    await call(base, cfg.secret, "tabs", { action: "new", profile: "home" }, "B");
    a.onCommand = () => undefined;
    const stuck = call(base, cfg.secret, "act.click", { ref: "e1" }, "A");
    await a.next("command", (m) => m.tool === "act.click");
    a.close();
    const r = await stuck;
    expect(r.body.error.code).toBe("NO_EXTENSION");
    // B is untouched.
    expect((await call(base, cfg.secret, "page.markdown", {}, "B")).body.result.from).toBe("home");
    // A's later calls name its profile; there is no fallback to home (D2).
    const later = await call(base, cfg.secret, "page.markdown", {}, "A");
    expect(later.body.error.code).toBe("NO_EXTENSION");
    expect(later.body.error.message).toContain('"work"');
    expect(commands(b).filter((c) => c.session.id === "rest:local:A")).toHaveLength(0);
  });
});

describe("binding (D2, MP3-MP5)", () => {
  it("a mismatching profile after binding fails; the same one is fine", async () => {
    const { d, base, cfg } = await boot();
    serve(await browser(d, WORK, "work"), "work");
    serve(await browser(d, HOME, "home"), "home");
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: "work" }, "A")).body.ok).toBe(true);
    expect((await call(base, cfg.secret, "tabs", { action: "list", profile: "WORK" }, "A")).body.ok).toBe(true);
    const r = await call(base, cfg.secret, "tabs", { action: "new", profile: "home" }, "A");
    expect(r.body.error.code).toBe("BAD_REQUEST");
    expect(r.body.error.message).toMatch(/bound to "work"/);
  });

  it("unknown and ambiguous profiles", async () => {
    const { d, base, cfg } = await boot();
    serve(await browser(d, WORK, "same"), "a");
    serve(await browser(d, HOME, "same"), "b");
    const r1 = await call(base, cfg.secret, "tabs", { action: "new", profile: "nope" }, "A");
    expect(r1.body.error.code).toBe("NOT_FOUND");
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: "x".repeat(101) }, "A")).body.error.code).toBe("BAD_REQUEST");
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: "  " }, "A")).body.error.code).toBe("BAD_REQUEST");
    const r2 = await call(base, cfg.secret, "tabs", { action: "new", profile: "same" }, "B");
    expect(r2.body.error.code).toBe("BAD_REQUEST");
    expect(r2.body.error.message).toContain(WORK);
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: HOME.slice(0, 8) }, "C")).body.result.url).toContain("b.test");
  });

  it("x-tabagent-browser binds a session at its first call", async () => {
    const { d, base, cfg } = await boot();
    serve(await browser(d, WORK, "work"), "work");
    serve(await browser(d, HOME, "home"), "home");
    const r = await call(base, cfg.secret, "page.markdown", {}, "A", { "x-tabagent-browser": "home" });
    expect(r.body.result.from).toBe("home");
    // The header is read only until the session is bound.
    expect((await call(base, cfg.secret, "page.markdown", {}, "A", { "x-tabagent-browser": "work" })).body.result.from).toBe("home");
  });

  it("no profile: the owner default, else the first connected browser", async () => {
    const { d, base, cfg } = await boot();
    serve(await browser(d, WORK, "work"), "work");
    serve(await browser(d, HOME, "home"), "home");
    expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("work");
    const set = await rest(base, "/v1/browsers/default", cfg.secret, { browser: "home" });
    expect(set.body.ok).toBe(true);
    expect((await call(base, cfg.secret, "page.markdown", {}, "B")).body.result.from).toBe("home");
    // A stays bound to work.
    expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("work");
    expect(JSON.parse(readFileSync(join(process.env.TABAGENT_HOME!, "config.json"), "utf8")).defaultBrowser).toBe(HOME);
  });

  it("an offline owner default fails without falling back", async () => {
    const { d, base, cfg } = await boot();
    const h = await browser(d, HOME, "home");
    serve(await browser(d, WORK, "work"), "work");
    await rest(base, "/v1/browsers/default", cfg.secret, { browser: "home" });
    h.close();
    await h.closed;
    const r = await call(base, cfg.secret, "page.markdown", {}, "A");
    expect(r.body.error.code).toBe("NO_EXTENSION");
    expect(r.body.error.message).toContain('"home"');
  });

  it("only the owner may set the default", async () => {
    const { d, base } = await boot();
    await browser(d, WORK, "work");
    const tok = (await import("../src/tokens")).createToken(d.cfg, "agent", "act", [], new Date());
    (await import("../src/config")).saveConfig(d.cfg);
    const r = await rest(base, "/v1/browsers/default", tok, { browser: "work" });
    expect(r.status).toBe(403);
  });

  it("the extension can make itself the default", async () => {
    const { d } = await boot();
    const a = await browser(d, WORK, "work");
    await browser(d, HOME, "home");
    a.send({ type: "browsers.setDefault", id: "r1", browserId: WORK });
    expect((await a.next("browsers.defaultSet")).ok).toBe(true);
    expect(d.browserList().find((x) => x.id === WORK)!.isDefault).toBe(true);
  });
});

describe("browsers tool and pushes", () => {
  it("lists browsers with tab counts and the session's binding", async () => {
    const { d, base, cfg } = await boot();
    serve(await browser(d, WORK, "work", { tabCount: 3 }), "work");
    const h = await browser(d, HOME, "home");
    serve(h, "home");
    h.send({ type: "browser.update", tabCount: 5, browserName: "Home" });
    await new Promise((r) => setTimeout(r, 30));
    const before = await call(base, cfg.secret, "browsers", {}, "A");
    expect(before.body.result.bound).toBeNull();
    await call(base, cfg.secret, "tabs", { action: "new", profile: "Home" }, "A");
    const r = await call(base, cfg.secret, "browsers", {}, "A");
    expect(r.body.result).toMatchObject({
      bound: HOME,
      browsers: [
        { id: WORK, name: "work", connected: true, isDefault: false, tabCount: 3 },
        { id: HOME, name: "Home", connected: true, isDefault: false, tabCount: 5 },
      ],
    });
  });

  it("browsers.list goes to browsers with the feature on connect and disconnect", async () => {
    const { d } = await boot();
    const a = await browser(d, WORK, "work");
    const first = await a.next("browsers.list");
    expect(first.self).toBe(WORK);
    const b = await browser(d, HOME, "home");
    const seen = await a.next("browsers.list", (m) => m.browsers.length === 2);
    expect(seen.browsers.map((x: any) => x.connected)).toEqual([true, true]);
    b.close();
    const gone = await a.next("browsers.list", (m) => m.browsers.some((x: any) => x.id === HOME && !x.connected));
    expect(gone).toBeTruthy();
  });

  it("disconnected browsers stay listed by name (known browsers survive in config)", async () => {
    const { d, base, cfg } = await boot();
    const a = await browser(d, WORK, "work");
    a.close();
    await a.closed;
    await new Promise((r) => setTimeout(r, 30));
    const r = await rest(base, "/v1/browsers", cfg.secret);
    expect(r.body.browsers).toEqual([{ id: WORK, name: "work", connected: false, isDefault: false, tabCount: null }]);
  });

  it("session.kill_all reaches every browser", async () => {
    const { d, base, cfg } = await boot();
    const a = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    for (const [e, paused] of [[a, true], [b, false]] as const) e.onCommand = (c) => okEnvelope({ status: "killed", alreadyPaused: paused }, c.tool);
    const r = await call(base, cfg.secret, "session.kill_all", {}, "K");
    expect(r.body.ok).toBe(true);
    expect(r.body.result.alreadyPaused).toBe(false);
    expect(commands(a).map((c) => c.tool)).toEqual(["session.kill_all"]);
    expect(commands(b).map((c) => c.tool)).toEqual(["session.kill_all"]);
  });
});

describe("legacy and duplicates (MP6, MP7)", () => {
  it("a legacy extension (no browserId) works next to a new browser", async () => {
    const { d, base, cfg } = await boot();
    const legacy = await pairedExt(d);
    serve(legacy, "legacy");
    serve(await browser(d, WORK, "work"), "work");
    expect(d.browserList().map((x) => x.name)).toEqual(["Chrome", "work"]);
    expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("legacy");
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: "work" }, "B")).body.result.url).toContain("work.test");
    expect(legacy.msgs.some((m) => m.type === "browsers.list")).toBe(false);
  });

  it("two legacy sockets from different extension ids: the second is refused as today", async () => {
    const { d } = await boot();
    await pairedExt(d);
    d.cfg.extensionIds.push(OTHER_ID);
    const other = new FakeExt(d.port, OTHER_ID);
    const r = await other.hello({ secret: d.cfg.secret });
    expect(r.error.message).toMatch(/already connected/);
  });

  it("the same browserId reconnecting replaces only its own connection", async () => {
    const { d } = await boot();
    const a1 = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    const a2 = new FakeExt(d.port);
    expect((await a2.hello({ secret: d.cfg.secret, features: FEATURES, browserId: WORK, browserName: "work" })).type).toBe("welcome");
    expect((await a1.closed).code).toBe(4002);
    expect(b.ws.readyState).toBe(1);
  });

  it("a healthy browserId taken over three times in a minute is refused as a duplicate", async () => {
    const { d } = await boot();
    let last = await browser(d, WORK, "work");
    for (let i = 0; i < 2; i++) {
      const next = new FakeExt(d.port);
      expect((await next.hello({ secret: d.cfg.secret, features: FEATURES, browserId: WORK, browserName: "clone" })).type).toBe("welcome");
      last = next;
    }
    const third = new FakeExt(d.port);
    const r = await third.hello({ secret: d.cfg.secret, features: FEATURES, browserId: WORK, browserName: "clone" });
    expect(r.type).toBe("error");
    expect(r.error.message).toMatch(/same TabAgent browser id/);
    expect(r.error.message).not.toMatch(/secret/i);
    expect(last.ws.readyState).toBe(1);
  });
});

describe("legacy profile upgraded in place (MP6a, #239)", () => {
  const LEGACY = `legacy-${EXT_ID}`;
  const auditLines = (home: string) => readFileSync(join(home, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  async function until(fn: () => boolean, ms = 3000) {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error("condition not met");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  /** A session bound to the legacy browser, which then goes away (the profile reloads with the new build). */
  async function boundToLegacy(d: Daemon, base: string, secret: string) {
    const legacy = new FakeExt(d.port);
    expect((await legacy.hello({ pairCode: d.newPairCode(), features: ["files.resolve"] })).type).toBe("welcome");
    serve(legacy, "legacy");
    expect((await call(base, secret, "page.markdown", {}, "A", { "x-tabagent-browser": LEGACY })).body.result.from).toBe("legacy");
    legacy.close();
    await until(() => d.browserList().find((b) => b.id === LEGACY)?.connected === false);
  }

  it("rebinds to the one browser that connected since the legacy one dropped", async () => {
    const { d, base, cfg, home } = await boot({ extWaitMs: 200 });
    // Connected before the drop: not a candidate.
    serve(await browser(d, HOME, "home"), "home");
    await boundToLegacy(d, base, cfg.secret);
    serve(await browser(d, WORK, "me@example.com"), "work");
    expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("work");
    expect((await call(base, cfg.secret, "browsers", {}, "A")).body.result.bound).toBe(WORK);
    const ev = auditLines(home).find((l) => l.event === "browser.rebind");
    expect(ev?.data).toMatchObject({ from: LEGACY, to: WORK, toName: "me@example.com", sessions: 1, why: "only" });
  });

  it("several new browsers and no default: stays bound, and the error names them and the fix", async () => {
    const { d, base, cfg } = await boot({ extWaitMs: 200 });
    await boundToLegacy(d, base, cfg.secret);
    serve(await browser(d, WORK, "work"), "work");
    serve(await browser(d, HOME, "home"), "home");
    const r = await call(base, cfg.secret, "page.markdown", {}, "A");
    expect(r.body.ok).toBe(false);
    expect(r.body.error.code).toBe("NO_EXTENSION");
    expect(r.body.error.message).toContain('"work"');
    expect(r.body.error.message).toContain('"home"');
    expect(r.body.error.hint).toContain("tabagent profiles default <name>");
    expect(r.body.error.hint).toMatch(/reconnect/i);
    expect((await call(base, cfg.secret, "browsers", {}, "A")).body.result.bound).toBe(LEGACY);
    // The owner picks the default: the session moves there on its next call.
    d.setDefaultBrowser("home");
    expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("home");
  });

  it("an owner default that is connected settles it when several connected", async () => {
    const { d, base, cfg } = await boot({ extWaitMs: 200 });
    await boundToLegacy(d, base, cfg.secret);
    serve(await browser(d, WORK, "work"), "work");
    serve(await browser(d, HOME, "home"), "home");
    d.setDefaultBrowser("work");
    expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("work");
  });

  it("the legacy extension coming back (still the old build) keeps its sessions", async () => {
    const { d, base, cfg } = await boot({ extWaitMs: 200 });
    await boundToLegacy(d, base, cfg.secret);
    const again = new FakeExt(d.port);
    expect((await again.hello({ secret: d.cfg.secret, features: ["files.resolve"] })).type).toBe("welcome");
    serve(again, "legacy-again");
    serve(await browser(d, WORK, "work"), "work");
    expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("legacy-again");
  });

  it("a legacy entry disconnected for longer than the limit leaves the list, unless a session is bound to it", async () => {
    const { d, base, cfg, home } = await boot({ extWaitMs: 200, legacyStaleMs: 50 });
    await boundToLegacy(d, base, cfg.secret);
    await new Promise((r) => setTimeout(r, 80));
    // Session A still points at it: still listed, so its error and the browsers tool make sense.
    expect(d.browserList().some((b) => b.id === LEGACY)).toBe(true);
    serve(await browser(d, WORK, "work"), "work");
    await call(base, cfg.secret, "page.markdown", {}, "A"); // rebinds A to work
    expect(d.browserList().map((b) => b.id)).toEqual([WORK]);
    expect((await rest(base, "/v1/status", cfg.secret)).body.browsers.map((b: any) => b.id)).toEqual([WORK]);
    expect((await call(base, cfg.secret, "browsers", {}, "B")).body.result.browsers.map((b: any) => b.id)).toEqual([WORK]);
    // The audit keeps it.
    expect(auditLines(home).some((l) => l.event === "browser.disconnected" && l.data.browserId === LEGACY)).toBe(true);
  });

  describe("eager move (#241)", () => {
    const SETTLE = 40;
    const settle = () => new Promise((r) => setTimeout(r, SETTLE * 3));
    const boundOf = async (base: string, secret: string, sid: string) => (await call(base, secret, "browsers", {}, sid)).body.result.bound;
    const rebinds = (home: string) => auditLines(home).filter((l) => l.event === "browser.rebind");

    it("one profile connects after the legacy one dropped: its sessions move without a call, audited and pushed", async () => {
      const { d, base, cfg, home } = await boot({ extWaitMs: 200, legacyRebindSettleMs: SETTLE, legacyStaleMs: 20 });
      await boundToLegacy(d, base, cfg.secret);
      await new Promise((r) => setTimeout(r, 40)); // the legacy entry is stale, but session A keeps it listed
      const work = await browser(d, WORK, "me@example.com");
      serve(work, "work");
      await until(() => rebinds(home).length > 0);
      // The browsers tool reads the binding without routing a call: the move already happened.
      expect(await boundOf(base, cfg.secret, "A")).toBe(WORK);
      expect(rebinds(home)[0].data).toMatchObject({ from: LEGACY, to: WORK, toName: "me@example.com", sessions: 1, why: "only", trigger: "connect" });
      // The side panel got a fresh list without the dead "Chrome" entry.
      await until(() => {
        const lists = work.msgs.filter((m) => m.type === "browsers.list");
        return lists.length > 0 && !lists[lists.length - 1].browsers.some((b: any) => b.id === LEGACY);
      });
      expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("work");
    });

    it("two profiles come back at once: no guess, the next call still fails with the fix", async () => {
      const { d, base, cfg, home } = await boot({ extWaitMs: 200, legacyRebindSettleMs: SETTLE });
      await boundToLegacy(d, base, cfg.secret);
      serve(await browser(d, WORK, "work"), "work");
      serve(await browser(d, HOME, "home"), "home");
      await settle();
      expect(await boundOf(base, cfg.secret, "A")).toBe(LEGACY);
      expect(rebinds(home)).toHaveLength(0);
      const r = await call(base, cfg.secret, "page.markdown", {}, "A");
      expect(r.body.error.code).toBe("NO_EXTENSION");
      expect(r.body.error.hint).toContain("tabagent profiles default <name>");
    });

    it("setting the default settles it at once", async () => {
      const { d, base, cfg, home } = await boot({ extWaitMs: 200, legacyRebindSettleMs: SETTLE });
      await boundToLegacy(d, base, cfg.secret);
      serve(await browser(d, WORK, "work"), "work");
      serve(await browser(d, HOME, "home"), "home");
      await settle();
      d.setDefaultBrowser("home");
      expect(await boundOf(base, cfg.secret, "A")).toBe(HOME);
      expect(rebinds(home)).toHaveLength(1);
      expect(rebinds(home)[0].data).toMatchObject({ from: LEGACY, to: HOME, toName: "home", sessions: 1, why: "default", trigger: "default" });
    });

    it("moves once: later connects, default changes and calls do not move or audit again", async () => {
      const { d, base, cfg, home } = await boot({ extWaitMs: 200, legacyRebindSettleMs: SETTLE });
      await boundToLegacy(d, base, cfg.secret);
      serve(await browser(d, WORK, "work"), "work");
      await until(() => rebinds(home).length > 0);
      serve(await browser(d, HOME, "home"), "home");
      await settle();
      d.setDefaultBrowser("home");
      expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("work");
      expect(await boundOf(base, cfg.secret, "A")).toBe(WORK);
      expect(rebinds(home)).toHaveLength(1);
    });

    it("a call waiting while an eager move happens routes to the session's new binding", async () => {
      const { d, base, cfg } = await boot({ extWaitMs: 400, legacyRebindSettleMs: SETTLE });
      await boundToLegacy(d, base, cfg.secret);
      serve(await browser(d, WORK, "work"), "work");
      serve(await browser(d, HOME, "home"), "home");
      await settle();
      const pending = call(base, cfg.secret, "page.markdown", {}, "A");
      await new Promise((r) => setTimeout(r, 100));
      d.setDefaultBrowser("home"); // moves A to home now
      d.setDefaultBrowser("work"); // A is no longer legacy-bound: stays on home
      expect((await pending).body.result.from).toBe("home");
      expect(await boundOf(base, cfg.secret, "A")).toBe(HOME);
    });

    it("a session moved by its own call first is not moved or audited again by the eager pass", async () => {
      const { d, base, cfg, home } = await boot({ extWaitMs: 200, legacyRebindSettleMs: SETTLE });
      await boundToLegacy(d, base, cfg.secret);
      serve(await browser(d, WORK, "work"), "work");
      expect((await call(base, cfg.secret, "page.markdown", {}, "A")).body.result.from).toBe("work");
      await settle();
      expect(rebinds(home)).toHaveLength(1);
      expect(rebinds(home)[0].data.trigger).toBe("call");
    });
  });

  it("a recently disconnected legacy entry is still listed (default limit)", async () => {
    const { d } = await boot();
    const legacy = await pairedExt(d);
    legacy.close();
    await until(() => d.browserList().find((b) => b.id === LEGACY)?.connected === false);
    expect(d.browserList().some((b) => b.id === LEGACY)).toBe(true);
  });
});

describe("per-browser state", () => {
  it("prompts from two browsers merge; an answer reaches only the owner; one leaving clears only its prompts", async () => {
    const { d } = await boot();
    const a = await browser(d, WORK, "work");
    const b = await browser(d, HOME, "home");
    const prompt = (id: string) => ({ promptId: id, title: "t", detail: "d", summary: "click", reasons: [], tool: "act.click", sessionLabel: "x", origin: "https://a.test", expires: Date.now() + 60_000, answers: ["once", "deny"] });
    a.send({ type: "prompts.sync", enabled: true, prompts: [prompt("pa")] });
    b.send({ type: "prompts.sync", enabled: true, prompts: [prompt("pb")] });
    await new Promise((r) => setTimeout(r, 50));
    expect(d.approvals.prompts.list().map((p) => p.promptId).sort()).toEqual(["pa", "pb"]);
    const sent = (d.approvals as any).toExtension("pb", "once", "cli-presence");
    const got = await b.next("prompt.answer");
    expect(got.promptId).toBe("pb");
    expect(a.msgs.some((m) => m.type === "prompt.answer")).toBe(false);
    b.send({ type: "prompt.answer.result", id: got.id, ok: true, outcome: "applied" });
    expect((await sent).ok).toBe(true);
    a.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(d.approvals.prompts.list().map((p) => p.promptId)).toEqual(["pb"]);
  });

  it("audit lines carry browserId and browserName", async () => {
    const { d, base, cfg, home } = await boot();
    serve(await browser(d, WORK, "work"), "work");
    await call(base, cfg.secret, "tabs", { action: "new", profile: "work" }, "A");
    const lines = readFileSync(join(home, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const rec = lines.find((l) => l.tool === "tabs");
    expect(rec).toMatchObject({ browserId: WORK, browserName: "work" });
    expect(lines.some((l) => l.event === "browser.connected" && l.data.browserId === WORK)).toBe(true);
  });

  it("site.clear_data is audited with its site and types, the session and the browser (#249)", async () => {
    const { d, base, cfg, home } = await boot();
    const e = await browser(d, WORK, "work");
    e.onCommand = (cmd) => {
      const result = cmd.tool === "site.clear_data" ? { site: "example.com", types: ["cookies"], cookies: 2, origins: 4, reloaded: 1 } : { tabs: [], tabId: 7, url: "https://app.example.com/" };
      const params = cmd.tool === "site.clear_data" ? { types: ["cookies"], site: "example.com" } : {};
      e.send({ type: "result", id: cmd.id, ...okEnvelope(result, cmd.tool), audit: { tool: cmd.tool, origin: "https://app.example.com", params, outcome: "ok", resultSummary: { bytes: 1, sha256: "x" } } });
      return undefined;
    };
    await call(base, cfg.secret, "tabs", { action: "new", profile: "work" }, "S");
    expect((await call(base, cfg.secret, "site.clear_data", { types: ["cookies"] }, "S")).body.ok).toBe(true);
    const lines = readFileSync(join(home, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.find((l) => l.tool === "site.clear_data")).toMatchObject({ session: expect.stringMatching(/:S$/), browserId: WORK, browserName: "work", params: { site: "example.com", types: ["cookies"] }, outcome: "ok" });
  });

  it("session names go to every browser that asked for them (one at its welcome, then each broadcast)", async () => {
    const { d } = await boot();
    const a = await browser(d, WORK, "work", { features: [...FEATURES, SESSION_NAMES_FEATURE] });
    const b = await browser(d, HOME, "home", { features: [...FEATURES, SESSION_NAMES_FEATURE] });
    d.newPairCode();
    const legacy = await pairedExt(d, EXT_ID, ["files.resolve"]);
    d.sendSessionNames();
    for (const e of [a, b]) {
      await e.next("session.names");
      await e.next("session.names");
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(legacy.msgs.some((m) => m.type === "session.names")).toBe(false);
  });

  it("each browser has its own silence clock", async () => {
    let now = 1_000_000;
    const { d } = await boot({ now: () => now, heartbeatCheckMs: 60_000 });
    const a = await browser(d, WORK, "work");
    now += 30_000;
    const b = await browser(d, HOME, "home");
    now += 20_000; // a silent 50s, b 20s
    d.checkSilent();
    await a.closed;
    expect(b.ws.readyState).toBe(1);
    expect(d.browserList().find((x) => x.id === HOME)!.connected).toBe(true);
  });
});

describe("hello shape", () => {
  it("welcome advertises the browsers feature", async () => {
    const { d } = await boot();
    const e = new FakeExt(d.port, EXT_ID);
    const w = await e.hello({ pairCode: d.pairCode, protocolVersion: PROTOCOL_VERSION, browserId: WORK, browserName: "work" });
    expect(w.features).toContain(BROWSERS_FEATURE);
  });
});
