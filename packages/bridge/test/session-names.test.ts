// #189: session names. The store (~/.tabagent/session-names.json) survives a bridge restart; renames arrive
// only on the paired extension socket (session.rename) or from the local CLI; agents.listed and the recordings
// list carry the names; no tool can rename a session.
import { mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentNameKey, cleanSessionName, MASKING_VERSION, SESSION_NAMES_FEATURE, TOOLS, sessionNameKey, validNameKey } from "@tabagent/protocol";
import { withNames } from "../src/agents";
import { claudeNameKey, toAgent } from "../src/agents/discovery";
import { claudeSessionIdOf, sessionIdFromRecord } from "../src/agents/remote";
import { recordingsCommand, sessionsCommand } from "../src/commands";
import type { Daemon } from "../src/daemon";
import { newRecordingId, RecordingStore } from "../src/recordings";
import { summaryOf } from "../src/recordingsRead";
import { onSessionNamesMessage, parseNames, resolveSessionKey, SESSION_NAMES_MAX, SessionNameStore } from "../src/sessionNames";
import { claudeRecord, StubClaude } from "./agents-fakes";
import { FakeExt, pairedExt, startDaemon, tempHome } from "./helpers";

const tmp = (p = "tabagent-names-") => mkdtempSync(join(tmpdir(), p));

describe("keys and names (protocol)", () => {
  it("REST sessions are keyed by their (stable) id; MCP sessions (new id per process) by client label", () => {
    expect(sessionNameKey({ id: "rest:local:default", label: "local" })).toBe("session:rest:local:default");
    expect(sessionNameKey({ id: "mcp:local:42-abc", label: "claude-code" })).toBe("client:claude-code");
    expect(sessionNameKey({ id: "mcp-1a2b3c4d", label: "claude-code" })).toBe("client:claude-code");
  });
  it("agents are keyed by a digest of Claude's session id (not the pid; the id never goes on the wire) or the Codex thread", () => {
    expect(agentNameKey({ id: "claude:10:1000", vendor: "claude" }, "d1")).toBe("claude:h-d1");
    expect(agentNameKey({ id: "claude:10:1000", vendor: "claude" })).toBe("agent:claude:10:1000");
    expect(claudeNameKey("abc-1")).toMatch(/^claude:h-[0-9a-f]{32}$/);
    expect(claudeNameKey("abc-1")).not.toContain("abc-1");
    expect(claudeNameKey("abc-1")).toBe(claudeNameKey("abc-1"));
    expect(claudeNameKey("abc-2")).not.toBe(claudeNameKey("abc-1"));
    expect(validNameKey(claudeNameKey("abc-1"))).toBe(true);
    expect(agentNameKey({ id: "codex:t-1", vendor: "codex" })).toBe("codex:t-1");
  });
  it("keys are validated; names are cleaned and an empty one means reset", () => {
    for (const k of ["session:rest:a:b", "client:x", "claude:abc", "codex:t", "agent:claude:1:2"]) expect(validNameKey(k)).toBe(true);
    for (const k of ["", "other:x", "client:", "client:a\nb", 7, "session:" + "x".repeat(400)]) expect(validNameKey(k)).toBe(false);
    expect(cleanSessionName("  a\u0000b \n c ")).toBe("a b c");
    expect(cleanSessionName("   ")).toBeNull();
    expect(cleanSessionName(5)).toBeNull();
    expect(cleanSessionName("y".repeat(300))).toHaveLength(80);
  });
});

describe("SessionNameStore", () => {
  it("persists names to disk (mode 0600) and a new store (a restarted bridge) reads them back", () => {
    const path = join(tmp(), "session-names.json");
    const a = new SessionNameStore(path);
    expect(a.set("client:claude-code", "  Taxes  ")).toBe("Taxes");
    expect(a.set("claude:abc", "Inbox zero")).toBe("Inbox zero");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const b = new SessionNameStore(path);
    expect(b.all()).toEqual({ "client:claude-code": "Taxes", "claude:abc": "Inbox zero" });
    expect(b.forSession({ id: "mcp-zz", label: "claude-code" })).toBe("Taxes");
    // Reset with an empty name.
    expect(b.set("claude:abc", "")).toBeNull();
    expect(new SessionNameStore(path).get("claude:abc")).toBeUndefined();
  });

  it("load() picks up another writer's change (the CLI) and says whether names changed", () => {
    const path = join(tmp(), "session-names.json");
    const daemonSide = new SessionNameStore(path);
    expect(daemonSide.load()).toBe(false);
    writeFileSync(path, JSON.stringify({ names: { "client:x": "From CLI" } }));
    const later = new Date(Date.now() + 5_000);
    utimesSync(path, later, later);
    expect(daemonSide.load()).toBe(true);
    expect(daemonSide.get("client:x")).toBe("From CLI");
    expect(daemonSide.load()).toBe(false);
  });

  it("a corrupt or hostile file yields no names, never a throw", () => {
    const path = join(tmp(), "session-names.json");
    writeFileSync(path, "{nope");
    expect(new SessionNameStore(path).all()).toEqual({});
    expect(parseNames({ names: { "bad key": "x", "client:ok": "  fine ", "client:empty": "", "client:num": 3 } })).toEqual({ "client:ok": "fine" });
    expect(parseNames(null)).toEqual({});
  });

  it("refuses bad keys and caps the number of names", () => {
    const s = new SessionNameStore(join(tmp(), "n.json"));
    expect(() => s.set("nope", "x")).toThrow();
    for (let i = 0; i < SESSION_NAMES_MAX + 3; i++) (s as any).names[`client:c${i}`] = "n";
    s.set("client:last", "kept");
    expect(Object.keys(s.all())).toHaveLength(SESSION_NAMES_MAX);
    expect(s.get("client:last")).toBe("kept");
    expect(s.get("client:c0")).toBeUndefined();
  });
});

describe("onSessionNamesMessage", () => {
  it("sets, replies, audits the key only and announces the change; bad requests are refused", () => {
    const store = new SessionNameStore(join(tmp(), "n.json"));
    const sent: any[] = [];
    const audits: any[] = [];
    let changed = 0;
    const handle = (m: unknown) => onSessionNamesMessage(m, { store, send: (x) => sent.push(x), changed: () => changed++, audited: (d) => audits.push(d) });
    expect(handle({ type: "recording.list", id: "x" })).toBe(false);
    expect(handle({ type: "session.rename", id: "r1", key: "client:a", name: "Secret project" })).toBe(true);
    expect(sent.pop()).toEqual({ type: "session.renamed", id: "r1", ok: true, name: "Secret project" });
    expect(audits.pop()).toEqual({ key: "client:a", reset: false });
    expect(JSON.stringify(audits)).not.toContain("Secret");
    expect(changed).toBe(1);
    handle({ type: "session.rename", id: "r2", key: "client:a", name: null });
    expect(sent.pop()).toMatchObject({ ok: true, name: null });
    expect(store.get("client:a")).toBeUndefined();
    handle({ type: "session.rename", id: "r3", key: "evil:../x", name: "y" });
    expect(sent.pop()).toEqual({ type: "session.renamed", id: "r3", ok: false, code: "BAD_REQUEST" });
    handle({ type: "session.rename", key: "client:a", name: "no id" });
    expect(sent).toHaveLength(0);
  });
});

describe("over the paired socket", () => {
  let d: Daemon | undefined;
  let e: FakeExt | undefined;
  afterEach(async () => {
    e?.close();
    e = undefined;
    await d?.stop();
    d = undefined;
  });

  it("welcome advertises session.names, the names follow it, and a rename survives a bridge restart", async () => {
    const home = tempHome();
    ({ d } = await startDaemon({}, home));
    e = await pairedExt(d, undefined, ["files.resolve", SESSION_NAMES_FEATURE]);
    expect(e.msgs.find((m) => m.type === "welcome").features).toContain(SESSION_NAMES_FEATURE);
    expect((await e.next("session.names")).names).toEqual({});
    e.send({ type: "session.rename", id: "R", key: "session:rest:local:default", name: "Taxes" });
    expect(await e.next("session.renamed", (m) => m.id === "R")).toMatchObject({ ok: true, name: "Taxes" });
    expect((await e.next("session.names")).names).toEqual({ "session:rest:local:default": "Taxes" });
    expect(JSON.parse(readFileSync(join(home, "session-names.json"), "utf8")).names).toEqual({ "session:rest:local:default": "Taxes" });
    e.close();
    await d.stop();
    ({ d } = await startDaemon({}, home));
    e = await pairedExt(d, undefined, ["files.resolve", SESSION_NAMES_FEATURE]);
    expect((await e.next("session.names")).names).toEqual({ "session:rest:local:default": "Taxes" });
  });

  it("an extension that does not apply names gets none pushed", async () => {
    ({ d } = await startDaemon());
    e = await pairedExt(d);
    await new Promise((r) => setTimeout(r, 100));
    expect(e.msgs.some((m) => m.type === "session.names")).toBe(false);
  });

  it("no tool can rename a session", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names.filter((n) => /rename|session[._]name/i.test(n))).toEqual([]);
    expect(JSON.stringify(TOOLS.find((t) => t.name === "session.info") ?? {})).not.toMatch(/rename/i);
  });
});

describe("agents carry their key and the user's name", () => {
  it("toAgent adds nameKey; withNames adds userName only where the key has a name", () => {
    const a = toAgent({ id: "claude:10:1000", vendor: "claude", name: "x", cwd: "/w", startedAt: 1000, status: "idle", sessionId: "sid-1" });
    expect(a.nameKey).toBe(claudeNameKey("sid-1"));
    expect(JSON.stringify(a)).not.toContain("sid-1");
    expect(a).not.toHaveProperty("sessionId");
    const c = toAgent({ id: "codex:t", vendor: "codex", name: null, cwd: "/w", startedAt: 1, status: "idle" });
    const out = withNames([a, c], (k) => (k === claudeNameKey("sid-1") ? "Renamed" : undefined));
    expect(out[0].userName).toBe("Renamed");
    expect(out[1]).not.toHaveProperty("userName");
    expect(withNames([a], undefined)).toEqual([a]);
  });

  let claude: StubClaude;
  let d: Daemon | undefined;
  let e: FakeExt | undefined;
  beforeEach(() => {
    claude = new StubClaude();
  });
  afterEach(async () => {
    e?.close();
    await d?.stop();
    claude.cleanup();
  });

  it("agents.listed: activeAt from the transcript's last write, and the rename by Claude session id", async () => {
    const home = tempHome();
    writeFileSync(join(home, "session-names.json"), JSON.stringify({ names: { [claudeNameKey("sid-a")]: "My chat" } }));
    claude.transcript("/work/a", "sid-a", [{ type: "ai-title", aiTitle: "Generated" }]);
    claude.agents([claudeRecord(10, 1000, { cwd: "/work/a", sessionId: "sid-a" })]);
    ({ d } = await startDaemon({ agents: { claudeBin: claude.bin, codexSocket: join(claude.dir, "none.sock"), claudeProjectsDir: claude.projectsDir } }, home));
    e = await pairedExt(d, undefined, ["agents"]);
    e.send({ type: "agents.list", id: "L" });
    const r = await e.next("agents.listed", (m) => m.id === "L", 8000);
    expect(r.agents[0]).toMatchObject({ title: "Generated", nameKey: claudeNameKey("sid-a"), userName: "My chat" });
    expect(JSON.stringify(r)).not.toContain("sid-a");
    expect(r.agents[0].activeAt).toBeGreaterThan(Date.now() - 60_000);
  });
});

describe("recordings show the user's name", () => {
  const T0 = Date.parse("2026-11-01T10:00:00Z");
  function recorded(root: string, sessionId: string, label: string) {
    const store = new RecordingStore(root);
    const id = newRecordingId();
    store.start({ type: "recording.start", recordingId: id, sessionId, label, startedAt: T0, source: "session", maskingVersion: MASKING_VERSION });
    store.stop({ type: "recording.stop", recordingId: id, endedAt: T0 + 1000 });
    return { store, id };
  }

  it("summaryOf adds sessionName (the Replay page and panel use it)", () => {
    const { store } = recorded(tmp(), "mcp-1a2b3c4d", "claude-code");
    const info = store.list()[0];
    expect(summaryOf(info, []).sessionName).toBeUndefined();
    expect(summaryOf(info, [], (s) => (s.label === "claude-code" ? "Taxes" : undefined)).sessionName).toBe("Taxes");
  });

  it("tabagent recordings list shows the name; --json carries sessionName", () => {
    const root = tmp();
    recorded(root, "rest:local:default", "local");
    const names = new SessionNameStore(join(tmp(), "n.json"));
    names.set("session:rest:local:default", "Taxes");
    expect(recordingsCommand([], {}, { root, names }).out[0]).toContain("Taxes");
    expect(JSON.parse(recordingsCommand([], { json: true }, { root, names }).out[0])[0]).toMatchObject({ sessionLabel: "local", sessionName: "Taxes" });
  });
});

describe("tabagent sessions", () => {
  it("rename resolves a session id, a key or an agent id; list shows names and recorded sessions; empty resets", () => {
    const root = tmp();
    const store = new RecordingStore(root);
    store.start({ type: "recording.start", recordingId: newRecordingId(), sessionId: "mcp-1a2b3c4d", label: "claude-code", startedAt: Date.now(), source: "session", maskingVersion: MASKING_VERSION });
    const names = new SessionNameStore(join(tmp(), "n.json"));
    const o = { names, recordingsRoot: root, claudeSessionId: (pid: number) => (pid === 10 ? "sid-10" : undefined) };
    expect(sessionsCommand([], {}, o).out.join("\n")).toContain("client:claude-code  (not renamed)");
    expect(sessionsCommand(["rename", "mcp-1a2b3c4d", "Daily", "standup"], {}, o).out[0]).toBe('Renamed client:claude-code to "Daily standup".');
    expect(sessionsCommand(["rename", "rest:local:default", "Taxes"], {}, o).code).toBe(0);
    expect(sessionsCommand(["rename", "claude:10:1000", "Chat"], {}, o).code).toBe(0);
    expect(sessionsCommand(["rename", "codex:t-1", "Thread"], {}, o).code).toBe(0);
    expect(names.all()).toEqual({ "client:claude-code": "Daily standup", "session:rest:local:default": "Taxes", [claudeNameKey("sid-10")]: "Chat", "codex:t-1": "Thread" });
    expect(JSON.parse(sessionsCommand(["list"], { json: true }, o).out[0])).toContainEqual({ key: claudeNameKey("sid-10"), name: "Chat" });
    // Claude's session id as typed reaches the same key as the agent id.
    expect(sessionsCommand(["rename", "claude:sid-10", ""], {}, o).out[0]).toBe(`Reset the name of ${claudeNameKey("sid-10")}.`);
    expect(names.get(claudeNameKey("sid-10"))).toBeUndefined();
    // Errors: unknown ids, a dead agent, missing arguments, unknown subcommands.
    expect(sessionsCommand(["rename", "mcp-ffffffff", "x"], {}, o).code).toBe(1);
    expect(sessionsCommand(["rename", "claude:99:1", "x"], {}, o).err[0]).toMatch(/No running Claude session/);
    expect(sessionsCommand(["rename", "client:x"], {}, o).code).toBe(1);
    expect(sessionsCommand(["frob"], {}, o).code).toBe(1);
  });

  it("list with nothing renamed or recorded says how to rename", () => {
    const o = { names: new SessionNameStore(join(tmp(), "n.json")), recordingsRoot: tmp() };
    expect(sessionsCommand(["list"], {}, o).out[0]).toMatch(/No sessions renamed yet/);
  });

  it("resolveSessionKey covers every id form", () => {
    const ctx = { recordings: [{ sessionId: "mcp-1", sessionLabel: "cli" }] };
    expect(resolveSessionKey(" rest:local:x ", ctx)).toEqual({ key: "session:rest:local:x" });
    expect(resolveSessionKey("mcp:local:999-zz", ctx)).toHaveProperty("error");
    expect(resolveSessionKey("client:cli", ctx)).toEqual({ key: "client:cli" });
    expect(resolveSessionKey("mcp-1", ctx)).toEqual({ key: "client:cli" });
    expect(resolveSessionKey("claude:1:2", ctx)).toHaveProperty("error");
    expect(resolveSessionKey("whatever", ctx)).toHaveProperty("error");
  });

  it("Claude's session id comes from its session record, checked against pid and start time", () => {
    expect(sessionIdFromRecord(JSON.stringify({ pid: 10, startedAt: 1000, sessionId: "abc-1" }), 10, 1000)).toBe("abc-1");
    expect(sessionIdFromRecord(JSON.stringify({ pid: 11, startedAt: 1000, sessionId: "abc-1" }), 10, 1000)).toBeUndefined();
    expect(sessionIdFromRecord(JSON.stringify({ pid: 10, startedAt: 9, sessionId: "abc-1" }), 10, 1000)).toBeUndefined();
    expect(sessionIdFromRecord(JSON.stringify({ pid: 10, sessionId: "../x" }), 10, 1000)).toBeUndefined();
    expect(sessionIdFromRecord("nope", 10, 1000)).toBeUndefined();
    const dir = tmp();
    writeFileSync(join(dir, "10.json"), JSON.stringify({ pid: 10, startedAt: 1000, sessionId: "abc-2" }));
    expect(claudeSessionIdOf(10, 1000, dir)).toBe("abc-2");
    expect(claudeSessionIdOf(12, 1000, dir)).toBeUndefined();
  });
});
