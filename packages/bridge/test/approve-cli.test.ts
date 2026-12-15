// #108: `tabagent approve`. macOS only (LocalAuthentication); everything else refuses and points to the
// side panel or the phone page. The CLI never sends anything that could stand in for presence: the
// bridge runs the Touch ID / password check itself.
import { describe, expect, it } from "vitest";
import type { MirroredPrompt } from "@tabagent/protocol";
import { approveCommand } from "../src/commands";

const P = (id: string, over: Partial<MirroredPrompt> = {}): MirroredPrompt => ({
  promptId: id,
  title: `jarvis wants to read https://${id}.example`,
  detail: "It will be able to see page content.",
  summary: `open https://${id}.example/`,
  reasons: ["first visit"],
  tool: "nav.goto",
  sessionLabel: "jarvis",
  origin: `https://${id}.example`,
  expires: 100_000,
  answers: ["deny", "always", "once"],
  alwaysLabel: "Always allow read",
  ...over,
});

function api(list: unknown, answerReply: unknown = { ok: true, outcome: "applied", channel: "cli-presence" }) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  const fn = async (path: string, method = "GET", body?: unknown) => {
    calls.push({ path, method, body });
    if (path === "/v1/approvals") return list;
    if (path === "/v1/approvals/answer") return answerReply;
    if (path === "/v1/approvals/phone") return { ok: true, url: "http://100.100.100.100:47615/approve/abc?t=xyz", expiresAt: 3_700_000 };
    return { ok: false };
  };
  return { calls, fn };
}

const listed = (prompts: MirroredPrompt[], enabled = true) => ({ ok: true, enabled, presence: "macos-localauthentication", prompts });
const deps = (a: ReturnType<typeof api>, platform: NodeJS.Platform = "darwin") => ({ platform, api: a.fn, now: () => 40_000 });

describe("tabagent approve", () => {
  it.each(["linux", "win32", "freebsd"] as const)("refuses on %s and points to the side panel or the phone page", async (platform) => {
    const a = api(listed([P("a")]));
    const o = await approveCommand(["1", "once"], {}, deps(a, platform));
    expect(o.code).toBe(1);
    const text = o.err.join("\n");
    expect(text).toMatch(/macOS/);
    expect(text).toMatch(/side panel/);
    expect(text).toMatch(/phone/);
    expect(a.calls).toEqual([]);
  });
  it("lists pending prompts with the panel's exact text", async () => {
    const a = api(listed([P("a"), P("b", { answers: ["deny", "once"], alwaysLabel: undefined })]));
    const o = await approveCommand([], {}, deps(a));
    expect(o.code).toBe(0);
    const text = o.out.join("\n");
    for (const s of [P("a").title, P("a").detail, P("a").summary, "- first visit", "Tool: nav.goto", "60s left", P("b").title]) expect(text).toContain(s);
    expect(text).toContain("1. ");
    expect(text).toContain("2. ");
    expect(text).toMatch(/once \| always \| deny/);
    expect(text).toMatch(/once \| deny(?! \|)/);
    expect(text).toMatch(/tabagent approve <number> once\|always\|deny/);
  });
  it("says so when nothing is pending", async () => {
    const o = await approveCommand([], {}, deps(api(listed([]))));
    expect(o.code).toBe(0);
    expect(o.out.join("\n")).toMatch(/No pending/);
  });
  it("explains how to turn outside approvals on when the panel has them off", async () => {
    const o = await approveCommand([], {}, deps(api(listed([], false))));
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(/side panel/);
  });
  it("answers by number or prompt id with only {promptId, answer}", async () => {
    const a = api(listed([P("a"), P("b")]));
    const o = await approveCommand(["2", "always"], {}, deps(a));
    expect(o.code).toBe(0);
    expect(a.calls.at(-1)).toEqual({ path: "/v1/approvals/answer", method: "POST", body: { promptId: "b", answer: "always" } });
    expect(o.out.join("\n")).toContain(`Always allow read: ${P("b").title}`);
    const b = api(listed([P("a"), P("b")]));
    await approveCommand(["a", "deny"], {}, deps(b));
    expect(b.calls.at(-1)?.body).toEqual({ promptId: "a", answer: "deny" });
  });
  it("no flag can skip presence: extra flags never reach the bridge", async () => {
    const a = api(listed([P("a")]));
    await approveCommand(["1", "once"], { "skip-presence": true, yes: true, force: true, proof: "x", "no-touch-id": true }, deps(a));
    expect(a.calls.at(-1)?.body).toEqual({ promptId: "a", answer: "once" });
  });
  it("refuses an answer the prompt does not offer without calling the bridge", async () => {
    const a = api(listed([P("a", { answers: ["deny", "once"], alwaysLabel: undefined })]));
    const o = await approveCommand(["1", "always"], {}, deps(a));
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(/offers once \| deny/);
    expect(a.calls.map((c) => c.path)).toEqual(["/v1/approvals"]);
  });
  it("rejects bad input", async () => {
    expect((await approveCommand(["9", "once"], {}, deps(api(listed([P("a")]))))).code).toBe(1);
    expect((await approveCommand(["1", "maybe"], {}, deps(api(listed([P("a")]))))).code).toBe(1);
  });
  it("reports already answered, presence failures and expiry", async () => {
    const cases: [unknown, RegExp][] = [
      [{ ok: false, outcome: "already_answered", by: "panel" }, /already answered.*side panel/i],
      [{ ok: false, outcome: "presence_failed", error: { code: "PERMISSION_DENIED", message: "Touch ID or password was not confirmed" } }, /not confirmed/],
      [{ ok: false, outcome: "expired" }, /expired/i],
    ];
    for (const [reply, re] of cases) {
      const o = await approveCommand(["1", "once"], {}, deps(api(listed([P("a")]), reply)));
      expect(o.code).toBe(1);
      expect(o.err.join("\n")).toMatch(re);
    }
  });
  it("--phone prints the one-time link (the bridge asks for presence first)", async () => {
    const a = api(listed([P("a")]));
    const o = await approveCommand([], { phone: true, ttl: "30" }, deps(a));
    expect(o.code).toBe(0);
    expect(a.calls.at(-1)).toEqual({ path: "/v1/approvals/phone", method: "POST", body: { ttlMin: 30 } });
    expect(o.out.join("\n")).toContain("http://100.100.100.100:47615/approve/abc?t=xyz");
  });
});

describe("tabagent approve: paired phones (stage 0a)", () => {
  function phonesApi(replies: Record<string, unknown>) {
    const calls: { path: string; method: string; body: unknown }[] = [];
    const fn = async (path: string, method = "GET", body?: unknown) => {
      calls.push({ path, method, body });
      return replies[path] ?? { ok: false };
    };
    return { calls, fn };
  }
  const URL_ = "https://nols-mac-mini.tailfdbc7f.ts.net/pair/abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
  /** The bridge side of a pairing: the phone finishes after `finishAfter` status polls. */
  function pairingApi(o: { finishAfter?: number; final?: Record<string, unknown>; confirmReply?: Record<string, unknown> } = {}) {
    const calls: { path: string; method: string; body: unknown }[] = [];
    let polls = 0;
    const fn = async (path: string, method = "GET", body?: unknown) => {
      calls.push({ path, method, body });
      if (path === "/v1/approvals/phones/pair") return { ok: true, url: URL_, expiresAt: 640_000, pairingId: "f".repeat(32) };
      if (path === "/v1/approvals/phones/pair/status") {
        polls++;
        if (polls <= (o.finishAfter ?? 2)) return { ok: true, state: "open", name: "iphone" };
        return o.final ?? { ok: true, state: "finished", name: "iphone", code: "123 456", backupEligible: true };
      }
      if (path === "/v1/approvals/phones/pair/confirm") {
        const yes = (body as { confirm?: boolean }).confirm;
        return o.confirmReply ?? (yes ? { ok: true, phone: { name: "iphone", backupEligible: true } } : { ok: false, state: "refused" });
      }
      return { ok: false };
    };
    return { calls, fn };
  }
  const pairDeps = (a: ReturnType<typeof pairingApi>, answer: string | null) => {
    const said: string[] = [];
    const asked: string[] = [];
    return {
      said,
      asked,
      d: {
        platform: "darwin" as const,
        api: a.fn,
        now: () => 40_000,
        say: (l: string) => said.push(l),
        ask: answer === null ? undefined : async (q: string) => (asked.push(q), answer),
        sleep: async () => {},
      },
    };
  };
  it("--pair-phone prints the URL at once, waits for the phone, shows the code and stores only after y", async () => {
    const a = pairingApi();
    const p = pairDeps(a, "y");
    const o = await approveCommand([], { "pair-phone": true, name: "iphone", proof: "x" }, p.d);
    expect(o.code).toBe(0);
    expect(a.calls[0]).toEqual({ path: "/v1/approvals/phones/pair", method: "POST", body: { name: "iphone" } });
    expect(p.said.join("\n")).toContain(URL_);
    expect(p.said.join("\n")).toMatch(/10 minutes/);
    expect(p.asked.join("\n")).toContain("123 456");
    expect(a.calls.filter((c) => c.path === "/v1/approvals/phones/pair/status")).toHaveLength(3);
    expect(a.calls.at(-1)).toEqual({ path: "/v1/approvals/phones/pair/confirm", method: "POST", body: { pairingId: "f".repeat(32), confirm: true } });
    expect(o.out.join("\n")).toMatch(/Paired .iphone.*synced passkey/);
  });
  it.each(["n", "", "yes please", "Y "])("anything but y (%j) refuses and stores nothing", async (answer) => {
    const a = pairingApi();
    const o = await approveCommand([], { "pair-phone": true, name: "iphone" }, pairDeps(a, answer).d);
    expect(o.code).toBe(1);
    expect(a.calls.at(-1)?.body).toEqual({ pairingId: "f".repeat(32), confirm: false });
    expect(o.err.join("\n")).toMatch(/Not paired/);
  });
  it("prints a device-bound passkey as such", async () => {
    const a = pairingApi({ final: { ok: true, state: "finished", name: "iphone", code: "000 001", backupEligible: false }, confirmReply: { ok: true, phone: { name: "iphone", backupEligible: false } } });
    const o = await approveCommand([], { "pair-phone": true, name: "iphone" }, pairDeps(a, "y").d);
    expect(o.out.join("\n")).toMatch(/device-bound passkey/);
  });
  it("without a terminal to answer at, it refuses before asking the bridge for anything", async () => {
    const a = pairingApi();
    const o = await approveCommand([], { "pair-phone": true, name: "iphone" }, pairDeps(a, null).d);
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(/terminal/);
    expect(a.calls).toEqual([]);
  });
  it.each([
    ["expired", /expired|10 minutes/],
    ["failed", /refused the passkey|failed/],
  ])("a pairing that ends %s stores nothing and says so", async (state, re) => {
    const a = pairingApi({ final: { ok: true, state, name: "iphone" } });
    const o = await approveCommand([], { "pair-phone": true, name: "iphone" }, pairDeps(a, "y").d);
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(re);
    expect(a.calls.some((c) => c.path === "/v1/approvals/phones/pair/confirm")).toBe(false);
  });
  it("--pair-phone needs --name", async () => {
    const a = phonesApi({});
    const o = await approveCommand([], { "pair-phone": true }, { platform: "darwin", api: a.fn, ask: async () => "y" });
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(/--name/);
    expect(a.calls).toEqual([]);
  });
  it.each(["linux", "win32"] as const)("--pair-phone on %s refuses: no presence check, and side-panel pairing (0b) is not built yet", async (platform) => {
    const a = phonesApi({});
    const o = await approveCommand([], { "pair-phone": true, name: "iphone" }, { platform, api: a.fn });
    expect(o.code).toBe(1);
    const text = o.err.join("\n");
    expect(text).toMatch(/Touch ID|presence/);
    expect(text).toMatch(/not built yet/);
    expect(a.calls).toEqual([]);
  });
  it("relays the bridge's refusal and hint", async () => {
    const a = phonesApi({ "/v1/approvals/phones/pair": { ok: false, error: { code: "BAD_REQUEST", message: "Set the approvals page name first", hint: "tabagent config approvals.publicName <name>" } } });
    const o = await approveCommand([], { "pair-phone": true, name: "iphone" }, { platform: "darwin", api: a.fn, ask: async () => "y" });
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toContain("tabagent config approvals.publicName");
  });
  it.each(["darwin", "linux"] as const)("--list-phones lists names, sync state and dates on %s", async (platform) => {
    const a = phonesApi({ "/v1/approvals/phones": { ok: true, publicName: "mini.ts.net", phones: [{ name: "iphone", backupEligible: true, createdAt: "2026-12-14T10:00:00.000Z", credentialId: "abcd1234" }] } });
    const o = await approveCommand([], { "list-phones": true }, { platform, api: a.fn });
    expect(o.code).toBe(0);
    const text = o.out.join("\n");
    expect(text).toContain("iphone");
    expect(text).toMatch(/synced/);
    expect(text).toContain("https://mini.ts.net/approve");
  });
  it("--list-phones with none paired says how to pair", async () => {
    const a = phonesApi({ "/v1/approvals/phones": { ok: true, publicName: null, phones: [] } });
    const o = await approveCommand([], { "list-phones": true }, { platform: "darwin", api: a.fn });
    expect(o.out.join("\n")).toMatch(/--pair-phone/);
  });
  it.each(["darwin", "linux"] as const)("--revoke-phone <name> removes it on %s", async (platform) => {
    const a = phonesApi({ "/v1/approvals/phones/revoke": { ok: true, removed: "iphone" } });
    const o = await approveCommand([], { "revoke-phone": "iphone" }, { platform, api: a.fn });
    expect(o.code).toBe(0);
    expect(a.calls).toEqual([{ path: "/v1/approvals/phones/revoke", method: "POST", body: { name: "iphone" } }]);
    expect(o.out.join("\n")).toMatch(/Revoked.*iphone/);
  });
  it("--revoke-phone reports an unknown name", async () => {
    const a = phonesApi({ "/v1/approvals/phones/revoke": { ok: false, error: { code: "NOT_FOUND", message: "No paired phone named nope" } } });
    const o = await approveCommand([], { "revoke-phone": "nope" }, { platform: "darwin", api: a.fn });
    expect(o.code).toBe(1);
    expect(o.err.join("\n")).toMatch(/nope/);
  });
  it("already answered on the paired phone names it", async () => {
    const o = await approveCommand(["1", "once"], {}, deps(api(listed([P("a")]), { ok: false, outcome: "already_answered", by: "passkey" })));
    expect(o.err.join("\n")).toMatch(/paired phone/);
  });
});
