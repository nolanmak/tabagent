import { readFileSync } from "node:fs";
import { EXTENSION_RELOAD_FEATURE, getTool } from "@tabagent/protocol";
import { afterEach, expect, it } from "vitest";
import { saveConfig } from "../src/config";
import type { Daemon } from "../src/daemon";
import { createToken } from "../src/tokens";
import { FakeExt, pairedExt, rest, startDaemon } from "./helpers";

const PATH = "/v1/extension/reload";
const BROWSER_ID = "aaaaaaaa-1111-4111-8111-111111111111";
let daemon: Daemon | undefined;

afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

async function boot() {
  const started = await startDaemon();
  daemon = started.d;
  return started;
}

it("sends a socket reload and reports the acknowledged profile's new build after reconnect", async () => {
  const { d, base, cfg } = await boot();
  const ext = new FakeExt(d.port);
  expect((await ext.hello({ pairCode: d.pairCode, browserId: BROWSER_ID, features: [EXTENSION_RELOAD_FEATURE], buildId: "old" })).type).toBe("welcome");
  const response = rest(base, PATH, cfg.secret, {});
  const request = await ext.next(EXTENSION_RELOAD_FEATURE);
  expect(request).toEqual({ type: "extension.reload", __seen: true });
  expect((await rest(base, PATH, cfg.secret, {})).status).toBe(409);
  ext.send({ type: "extension.reload.ack" });
  ext.close();
  await ext.closed;

  const next = new FakeExt(d.port);
  expect((await next.hello({ secret: cfg.secret, browserId: BROWSER_ID, buildId: "new", extensionVersion: "9.9.10" })).type).toBe("welcome");
  expect(await response).toEqual({ status: 200, body: { ok: true, version: "9.9.10", buildId: "new" } });
  const audit = readFileSync(d.audit.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  expect(audit).toContainEqual(expect.objectContaining({
    event: "extension.reloaded",
    caller: "local",
    data: { browserId: BROWSER_ID, version: "9.9.10", buildId: "new" },
  }));
});

it("gives older extensions a manual reload hint without sending the message", async () => {
  const { d, base, cfg } = await boot();
  const ext = await pairedExt(d);
  const { body } = await rest(base, PATH, cfg.secret, {});
  expect(body).toMatchObject({ ok: false, error: { code: "UNSUPPORTED", message: expect.stringContaining("chrome://extensions") } });
  expect(ext.msgs.some((m) => m.type === EXTENSION_RELOAD_FEATURE)).toBe(false);
});

it("refuses agent tokens even with full and viewer access, and has no tool registration", async () => {
  const { d, base, cfg } = await boot();
  const ext = await pairedExt(d, undefined, [EXTENSION_RELOAD_FEATURE]);
  const token = createToken(cfg, "agent", "full", [], new Date(), { viewer: true });
  saveConfig(cfg);
  const { status, body } = await rest(base, PATH, token, {});
  expect(status).toBe(403);
  expect(body).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
  expect(ext.msgs.some((m) => m.type === EXTENSION_RELOAD_FEATURE)).toBe(false);
  expect(getTool(EXTENSION_RELOAD_FEATURE)).toBeUndefined();
});
