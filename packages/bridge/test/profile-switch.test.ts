// #248: a session moves to another Chrome profile only by an explicit browsers {action: "switch"} that the
// owner approves in the target profile's side panel (or YOLO there). docs/specs/multi-profile.md MP3a.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BROWSER_SWITCH_FEATURE, BROWSERS_FEATURE } from "@tabagent/protocol";
import type { Daemon } from "../src/daemon";
import { FakeExt, okEnvelope, rest, startDaemon } from "./helpers";

const WORK = "aaaaaaaa-1111-4111-8111-111111111111";
const HOME = "bbbbbbbb-2222-4222-8222-222222222222";
const FEATURES = ["files.resolve", BROWSERS_FEATURE, BROWSER_SWITCH_FEATURE];
const SID = "rest:local:A";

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

async function browser(d: Daemon, browserId: string, browserName: string, features = FEATURES) {
  const e = new FakeExt(d.port);
  const w = await e.hello({ pairCode: d.newPairCode(), features, browserId, browserName });
  if (w.type !== "welcome") throw new Error(JSON.stringify(w));
  e.onCommand = (cmd) => ({ ...okEnvelope({ url: `https://${browserName}.test/`, from: browserName, tabId: 7 }, cmd.tool) });
  return e;
}

const call = (base: string, token: string, tool: string, body: unknown, session = "A") => rest(base, `/v1/${tool}`, token, body, { "x-tabagent-session": session });
const auditLines = (home: string) => readFileSync(join(home, "audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const switches = (home: string) => auditLines(home).filter((l) => l.event === "browser.switch");

/** A session "A" bound to work, with both profiles connected. */
async function boundToWork(opts = {}, homeFeatures = FEATURES) {
  const r = await boot(opts);
  const work = await browser(r.d, WORK, "work");
  const home = await browser(r.d, HOME, "home", homeFeatures);
  expect((await call(r.base, r.cfg.secret, "tabs", { action: "new", profile: "work" })).body.ok).toBe(true);
  return { ...r, homeDir: r.home, work, home };
}

describe("browsers switch (#248)", () => {
  it("approved: asks in the target profile, rebinds, releases the old profile's tabs and audits", async () => {
    const { base, cfg, homeDir, work, home } = await boundToWork();
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    const ask = await home.next("browser.switch.ask");
    expect(ask).toMatchObject({ session: { id: SID }, from: { id: WORK, name: "work" }, to: { id: HOME, name: "home" } });
    // Only the target is asked; the old profile is not.
    expect(work.msgs.some((m) => m.type === "browser.switch.ask")).toBe(false);
    home.send({ type: "browser.switch.answer", id: ask.id, ok: true, approvedBy: "owner" });
    const r = await pending;
    expect(r.body.ok).toBe(true);
    expect(r.body.result).toMatchObject({ switched: true, from: WORK, bound: HOME });
    // The old profile drops the session's tab ownership; its tabs stay open (no session.closed).
    expect((await work.next("session.release")).sessionId).toBe(SID);
    expect(work.msgs.some((m) => m.type === "session.closed")).toBe(false);
    // Later calls go to home.
    expect((await call(base, cfg.secret, "page.markdown", {})).body.result.from).toBe("home");
    expect((await call(base, cfg.secret, "browsers", {})).body.result.bound).toBe(HOME);
    const ev = switches(homeDir);
    expect(ev).toHaveLength(1);
    expect(ev[0].data).toMatchObject({ from: WORK, fromName: "work", to: HOME, toName: "home", session: SID, approvedBy: "owner" });
  });

  it("denied: PERMISSION_DENIED and the session stays where it was", async () => {
    const { base, cfg, homeDir, work, home } = await boundToWork();
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    const ask = await home.next("browser.switch.ask");
    home.send({ type: "browser.switch.answer", id: ask.id, ok: false, error: { code: "PERMISSION_DENIED", message: "The user denied moving to home" } });
    const r = await pending;
    expect(r.body.error.code).toBe("PERMISSION_DENIED");
    expect((await call(base, cfg.secret, "page.markdown", {})).body.result.from).toBe("work");
    expect(work.msgs.some((m) => m.type === "session.release")).toBe(false);
    expect(switches(homeDir)).toHaveLength(0);
  });

  it("nobody answers in the panel: PROMPT_TIMEOUT, still bound", async () => {
    const { base, cfg, home } = await boundToWork();
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    const ask = await home.next("browser.switch.ask");
    home.send({ type: "browser.switch.answer", id: ask.id, ok: false, error: { code: "PROMPT_TIMEOUT", message: "Nobody answered" } });
    expect((await pending).body.error.code).toBe("PROMPT_TIMEOUT");
    expect((await call(base, cfg.secret, "page.markdown", {})).body.result.from).toBe("work");
  });

  it("the target never answers at all: the bridge gives up with PROMPT_TIMEOUT", async () => {
    const { base, cfg, home } = await boundToWork({ switchWaitMs: 150 });
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    await home.next("browser.switch.ask");
    expect((await pending).body.error.code).toBe("PROMPT_TIMEOUT");
    expect((await call(base, cfg.secret, "page.markdown", {})).body.result.from).toBe("work");
  });

  it("the target disconnects while asking: NO_EXTENSION, still bound", async () => {
    const { base, cfg, home } = await boundToWork();
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    await home.next("browser.switch.ask");
    home.close();
    const r = await pending;
    expect(r.body.error.code).toBe("NO_EXTENSION");
    expect(r.body.error.message).toContain('"home"');
    expect((await call(base, cfg.secret, "page.markdown", {})).body.result.from).toBe("work");
  });

  it("YOLO in the target profile: switched without a prompt there, still audited as yolo", async () => {
    const { base, cfg, homeDir, home } = await boundToWork();
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    const ask = await home.next("browser.switch.ask");
    home.send({ type: "browser.switch.answer", id: ask.id, ok: true, approvedBy: "yolo" });
    expect((await pending).body.result).toMatchObject({ switched: true, bound: HOME });
    expect(switches(homeDir)[0].data).toMatchObject({ from: WORK, to: HOME, approvedBy: "yolo" });
  });

  it("the same profile is a no-op: nothing is asked", async () => {
    const { base, cfg, homeDir, work } = await boundToWork();
    const r = await call(base, cfg.secret, "browsers", { action: "switch", profile: "WORK" });
    expect(r.body.result).toMatchObject({ switched: false, bound: WORK });
    expect(work.msgs.some((m) => m.type === "browser.switch.ask")).toBe(false);
    expect(switches(homeDir)).toHaveLength(0);
  });

  it("an unknown profile: NOT_FOUND naming the known ones", async () => {
    const { base, cfg } = await boundToWork();
    const r = await call(base, cfg.secret, "browsers", { action: "switch", profile: "nope" });
    expect(r.body.error.code).toBe("NOT_FOUND");
    expect(r.body.error.message).toContain('"home"');
  });

  it("a known but disconnected profile: NO_EXTENSION naming it, still bound", async () => {
    const { d, base, cfg, home } = await boundToWork();
    home.close();
    await home.closed;
    for (let i = 0; i < 50 && d.browserList().find((b) => b.id === HOME)?.connected; i++) await new Promise((r) => setTimeout(r, 10));
    const r = await call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    expect(r.body.error.code).toBe("NO_EXTENSION");
    expect(r.body.error.message).toContain('"home"');
    expect((await call(base, cfg.secret, "browsers", {})).body.result.bound).toBe(WORK);
  });

  it("a target extension too old to ask: UNSUPPORTED, still bound", async () => {
    const { base, cfg } = await boundToWork({}, ["files.resolve", BROWSERS_FEATURE]);
    const r = await call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    expect(r.body.error.code).toBe("UNSUPPORTED");
    expect((await call(base, cfg.secret, "browsers", {})).body.result.bound).toBe(WORK);
  });

  it("a source extension too old to release its tabs: UNSUPPORTED before asking, still bound", async () => {
    const r0 = await boot();
    const work = await browser(r0.d, WORK, "work", ["files.resolve", BROWSERS_FEATURE]);
    const home = await browser(r0.d, HOME, "home");
    expect((await call(r0.base, r0.cfg.secret, "tabs", { action: "new", profile: "work" })).body.ok).toBe(true);
    const r = await call(r0.base, r0.cfg.secret, "browsers", { action: "switch", profile: "home" });
    expect(r.body.error.code).toBe("UNSUPPORTED");
    expect(r.body.error.message).toContain('"work"');
    expect(home.msgs.some((m) => m.type === "browser.switch.ask")).toBe(false);
    expect(work.msgs.some((m) => m.type === "session.release")).toBe(false);
    expect((await call(r0.base, r0.cfg.secret, "browsers", {})).body.result.bound).toBe(WORK);
  });

  it("an unbound session that gets bound while the switch waits for the target is asked, not moved silently", async () => {
    const { d, base, cfg } = await boot({ extWaitMs: 1500 });
    await browser(d, WORK, "work");
    const first = await browser(d, HOME, "home");
    first.close();
    await first.closed;
    for (let i = 0; i < 50 && d.browserList().find((b) => b.id === HOME)?.connected; i++) await new Promise((r) => setTimeout(r, 10));
    // The switch waits for home; meanwhile the session binds to work through another call.
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    await new Promise((r) => setTimeout(r, 100));
    expect((await call(base, cfg.secret, "tabs", { action: "new", profile: "work" })).body.ok).toBe(true);
    const home = await browser(d, HOME, "home");
    const ask = await home.next("browser.switch.ask");
    expect(ask.from.id).toBe(WORK);
    home.send({ type: "browser.switch.answer", id: ask.id, ok: false, error: { code: "PERMISSION_DENIED", message: "no" } });
    expect((await pending).body.error.code).toBe("PERMISSION_DENIED");
    expect((await call(base, cfg.secret, "browsers", {})).body.result.bound).toBe(WORK);
  });

  it("a source profile that is offline at the switch releases the session's tabs when it reconnects", async () => {
    const { d, base, cfg, work, home } = await boundToWork();
    work.close();
    await work.closed;
    for (let i = 0; i < 50 && d.browserList().find((b) => b.id === WORK)?.connected; i++) await new Promise((r) => setTimeout(r, 10));
    const pending = call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    const ask = await home.next("browser.switch.ask");
    home.send({ type: "browser.switch.answer", id: ask.id, ok: true, approvedBy: "owner" });
    expect((await pending).body.result).toMatchObject({ switched: true, from: WORK, bound: HOME });
    const back = await browser(d, WORK, "work");
    expect((await back.next("session.release")).sessionId).toBe(SID);
  });

  it("switch needs a profile", async () => {
    const { base, cfg } = await boundToWork();
    expect((await call(base, cfg.secret, "browsers", { action: "switch" })).body.error.code).toBe("BAD_REQUEST");
  });

  it("an unbound session just binds to the profile: there is no identity to leave yet", async () => {
    const { d, base, cfg, home: homeDir } = await boot();
    await browser(d, WORK, "work");
    const home = await browser(d, HOME, "home");
    const r = await call(base, cfg.secret, "browsers", { action: "switch", profile: "home" });
    expect(r.body.result).toMatchObject({ switched: true, from: null, bound: HOME });
    expect(home.msgs.some((m) => m.type === "browser.switch.ask")).toBe(false);
    expect((await call(base, cfg.secret, "page.markdown", {})).body.result.from).toBe("home");
    expect(switches(homeDir)).toHaveLength(0);
  });

  it("tabs naming another profile points at the switch", async () => {
    const { base, cfg } = await boundToWork();
    const r = await call(base, cfg.secret, "tabs", { action: "new", profile: "home" });
    expect(r.body.error.code).toBe("BAD_REQUEST");
    expect(r.body.error.message).toMatch(/bound to "work"/);
    expect(`${r.body.error.message} ${r.body.error.hint}`).toMatch(/browsers.*switch/);
  });
});
