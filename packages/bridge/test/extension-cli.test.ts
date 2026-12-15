// #224 `tabagent extension reload | version`: what the CLI prints for the bridge's answers, and its exit code.
import { describe, expect, it } from "vitest";
import { extensionCommand } from "../src/extensionCli";

type Call = { path: string; method?: string; body?: unknown };
function fakeApi(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const api = async (path: string, method?: string, body?: unknown) => {
    calls.push({ path, method, body });
    const a = answers[`${method ?? "GET"} ${path}`];
    if (a === undefined) throw new Error(`unexpected ${method} ${path}`);
    return a;
  };
  return { api, calls };
}

const WORK = "aaaaaaaa-1111-4111-8111-111111111111";
const reloaded = (from: string | null, to: string | null, name = "work") => ({ browserId: WORK, name, outcome: "reloaded", from: { version: "0.2.0", buildId: from }, to: { version: "0.2.1", buildId: to } });

describe("tabagent extension reload", () => {
  it("posts to the reload route and prints the new version and build id", async () => {
    const { api, calls } = fakeApi({ "POST /v1/extension/reload": { ok: true, results: [reloaded("old1", "new2")] } });
    const o = await extensionCommand(["reload"], {}, api);
    expect(calls).toEqual([{ path: "/v1/extension/reload", method: "POST", body: {} }]);
    expect(o.code).toBe(0);
    expect(o.out).toEqual(['Reloaded TabAgent in "work": 0.2.1 build new2 (was 0.2.0 build old1)']);
  });

  it("--browser names the Chrome profile", async () => {
    const { api, calls } = fakeApi({ "POST /v1/extension/reload": { ok: true, results: [reloaded("a", "b")] } });
    await extensionCommand(["reload"], { browser: "work" }, api);
    expect(calls[0].body).toEqual({ browser: "work" });
  });

  it("says so when the build id did not change", async () => {
    const { api } = fakeApi({ "POST /v1/extension/reload": { ok: true, results: [reloaded("same", "same")] } });
    const o = await extensionCommand(["reload"], {}, api);
    expect(o.code).toBe(0);
    expect(o.err.join("\n")).toMatch(/same build/);
  });

  it("an extension without reload support exits 1 with the manual hint", async () => {
    const { api } = fakeApi({
      "POST /v1/extension/reload": { ok: false, results: [{ browserId: WORK, name: "work", outcome: "unsupported", from: { version: "0.1.0", buildId: null }, message: "This TabAgent build cannot reload itself.", hint: "Open chrome://extensions and click ↻ on the TabAgent card." }] },
    });
    const o = await extensionCommand(["reload"], {}, api);
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toContain('"work"');
    expect(o.err.join("\n")).toContain("chrome://extensions");
  });

  it("a timeout exits 1 with the bridge's message", async () => {
    const { api } = fakeApi({
      "POST /v1/extension/reload": { ok: false, results: [{ browserId: WORK, name: "work", outcome: "timeout", from: { version: "0.2.0", buildId: "x" }, message: "The extension did not reconnect within 15 s.", hint: "Open chrome://extensions and click ↻ on the TabAgent card." }] },
    });
    const o = await extensionCommand(["reload"], {}, api);
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(/did not reconnect within 15 s/);
  });

  it("several browsers: one line each; any failure exits 1", async () => {
    const { api } = fakeApi({
      "POST /v1/extension/reload": { ok: false, results: [reloaded("a", "b"), { browserId: "x", name: "home", outcome: "failed", from: { version: "0.2.0", buildId: null }, message: "not now" }] },
    });
    const o = await extensionCommand(["reload"], {}, api);
    expect(o.code).toBe(1);
    expect(o.out[0]).toContain('"work"');
    expect(o.err.join("\n")).toContain('"home": not now');
  });

  it("a bridge error is printed with its code", async () => {
    const { api } = fakeApi({ "POST /v1/extension/reload": { ok: false, error: { code: "NO_EXTENSION", message: "No TabAgent extension is connected" } } });
    const o = await extensionCommand(["reload"], {}, api);
    expect(o.code).toBe(1);
    expect(o.err[0]).toBe("NO_EXTENSION: No TabAgent extension is connected");
  });

  it("a bridge too old for the route says to update it", async () => {
    const { api } = fakeApi({ "POST /v1/extension/reload": { ok: false, error: { code: "NOT_FOUND", message: "No route POST /v1/extension/reload" } } });
    const o = await extensionCommand(["reload"], {}, api);
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(/restart the bridge/i);
  });
});

describe("tabagent extension version", () => {
  it("prints each connected browser's version and build id", async () => {
    const { api } = fakeApi({
      "GET /v1/extension": {
        ok: true,
        browsers: [
          { browserId: WORK, name: "work", version: "0.2.0", buildId: "abc", reload: true },
          { browserId: "y", name: "home", version: "0.1.0", buildId: null, reload: false },
        ],
      },
    });
    const o = await extensionCommand(["version"], {}, api);
    expect(o.code).toBe(0);
    expect(o.out).toEqual(['"work": 0.2.0 build abc', '"home": 0.1.0 (no build id; reload it by hand once: chrome://extensions → ↻)']);
  });

  it("--json prints the bridge's list", async () => {
    const list = [{ browserId: WORK, name: "work", version: "0.2.0", buildId: "abc", reload: true }];
    const { api } = fakeApi({ "GET /v1/extension": { ok: true, browsers: list } });
    const o = await extensionCommand(["version"], { json: true }, api);
    expect(JSON.parse(o.out.join("\n"))).toEqual(list);
  });

  it("exits 1 when no extension is connected", async () => {
    const { api } = fakeApi({ "GET /v1/extension": { ok: true, browsers: [] } });
    const o = await extensionCommand(["version"], {}, api);
    expect(o.code).toBe(1);
  });
});

describe("usage", () => {
  it("anything else prints usage", async () => {
    const { api } = fakeApi({});
    for (const pos of [[], ["nope"]]) {
      const o = await extensionCommand(pos, {}, api);
      expect(o.code).toBe(1);
      expect(o.err[0]).toMatch(/^Usage: tabagent extension reload/);
    }
  });
});
