import { describe, expect, it } from "vitest";
import { applySensitiveAnswer, applySiteAnswer, clearSessionGrants, effectiveLevel, GMAIL_OFF_HINT, hostMatches, isHardDenied, isVaultDenied, resolve, VAULT_DENY_HOSTS, vaultDenyHosts, type Level, type PolicyRequest, type PolicyState, type StoredPolicy } from "../src/background/policy";

const A = "https://a.example";
const base = (over: Partial<PolicyState> = {}): PolicyState => ({ paused: false, sites: {}, denylist: ["*.bank.example"], grants: {}, ...over });
const req = (over: Partial<PolicyRequest> = {}): PolicyRequest => ({ sessionId: "s1", cap: "full", sites: [], url: `${A}/page`, level: "read", ...over });

describe("resolve: stored level x required level", () => {
  const stored: (StoredPolicy | undefined)[] = [undefined, "deny", "read", "act", "full"];
  const required: Level[] = ["read", "act", "full"];
  const rank = { deny: 0, read: 1, act: 2, full: 3 } as const;
  for (const s of stored) {
    for (const r of required) {
      it(`stored ${s ?? "(none)"} / required ${r}`, () => {
        const st = base({ sites: s ? { [A]: { policy: s } } : {} });
        const d = resolve(st, req({ level: r }));
        if (s === undefined) expect(d).toMatchObject({ decision: "ask", kind: "site", origin: A, level: r });
        else if (s === "deny") expect(d).toMatchObject({ decision: "deny", code: "PERMISSION_DENIED" });
        else if (rank[s] >= rank[r]) expect(d.decision).toBe("allow");
        else expect(d).toMatchObject({ decision: "ask", kind: "site", level: r, reason: expect.stringContaining(`"${s}"`) });
      });
    }
  }
  it("unknown origin asks", () => {
    expect(resolve(base(), req()).decision).toBe("ask");
  });
});

describe("resolve: evaluation order (D16)", () => {
  it("paused beats everything, including allow", () => {
    const d = resolve(base({ paused: true, sites: { [A]: { policy: "full" } } }), req());
    expect(d).toMatchObject({ decision: "deny", code: "KILLED" });
  });
  it("paused beats a not-site-scoped call too", () => {
    expect(resolve(base({ paused: true }), req({ url: "", level: null }))).toMatchObject({ code: "KILLED" });
  });
  it("denylist beats an Always", () => {
    const u = "https://my.bank.example/login";
    const d = resolve(base({ sites: { "https://my.bank.example": { policy: "full" } } }), req({ url: u }));
    expect(d).toMatchObject({ decision: "deny", message: expect.stringContaining("denylist") });
  });
  it("token cap read beats site policy act", () => {
    const d = resolve(base({ sites: { [A]: { policy: "act" } } }), req({ cap: "read", level: "act" }));
    expect(d).toMatchObject({ decision: "deny", message: expect.stringContaining('limited to "read"') });
  });
  it("token --sites miss denies without a prompt", () => {
    const d = resolve(base(), req({ sites: ["*.other.example"] }));
    expect(d).toMatchObject({ decision: "deny", code: "PERMISSION_DENIED", message: expect.stringContaining("not allowed on a.example") });
  });
  it("token --sites hit continues to site policy", () => {
    expect(resolve(base(), req({ sites: ["a.example"] })).decision).toBe("ask");
  });
  it("site policy is checked before the sensitive gate", () => {
    expect(resolve(base(), req({ sensitive: "c" }))).toMatchObject({ decision: "ask", kind: "site" });
    expect(resolve(base({ sites: { [A]: { policy: "full" } } }), req({ sensitive: "c" }))).toMatchObject({ decision: "ask", kind: "sensitive", category: "c" });
  });
});

describe("hard deny", () => {
  for (const u of ["chrome://settings", "chrome-extension://abc/page.html", "devtools://devtools/x", "https://chromewebstore.google.com/detail/x", "https://chrome.google.com/webstore/detail/x", "view-source:https://a.example"]) {
    it(`${u} is denied and cannot be unlocked`, () => {
      const o = (() => {
        try {
          return new URL(u).origin;
        } catch {
          return u;
        }
      })();
      const st = base({ denylist: [], sites: { [o]: { policy: "full" } } });
      expect(isHardDenied(u)).toBe(true);
      expect(resolve(st, req({ url: u }))).toMatchObject({ decision: "deny", code: "PERMISSION_DENIED" });
    });
  }
  it("about:blank is allowed and not hard denied", () => {
    expect(isHardDenied("about:blank")).toBe(false);
    expect(resolve(base(), req({ url: "about:blank" })).decision).toBe("allow");
  });
  it("unsupported schemes are denied", () => {
    expect(resolve(base(), req({ url: "ftp://x.example/" }))).toMatchObject({ decision: "deny" });
  });
});

describe("hostMatches", () => {
  it.each([
    ["*.github.com", "github.com", true],
    ["*.github.com", "gist.github.com", true],
    ["*.github.com", "github.com.evil.example", false],
    ["*.github.com", "evilgithub.com", false],
    ["github.com", "github.com", true],
    ["github.com", "gist.github.com", false],
    ["*", "anything.example", true],
    ["", "a", false],
  ])("%s vs %s -> %s", (g, h, want) => expect(hostMatches(g, h)).toBe(want));
});

describe("answers", () => {
  it("once = same session + origin only; covers lower levels", () => {
    const st = applySiteAnswer(base(), "s1", A, "act", "once");
    expect(resolve(st, req({ level: "act" })).decision).toBe("allow");
    expect(resolve(st, req({ level: "read" })).decision).toBe("allow");
    expect(resolve(st, req({ sessionId: "s2", level: "read" })).decision).toBe("ask");
    expect(resolve(st, req({ url: "https://b.example/", level: "read" })).decision).toBe("ask");
  });
  it("a higher request asks again", () => {
    const st = applySiteAnswer(base(), "s1", A, "read", "once");
    expect(resolve(st, req({ level: "act" }))).toMatchObject({ decision: "ask", level: "act" });
  });
  it("once does not downgrade an earlier higher once", () => {
    let st = applySiteAnswer(base(), "s1", A, "full", "once");
    st = applySiteAnswer(st, "s1", A, "read", "once");
    expect(resolve(st, req({ level: "full" })).decision).toBe("allow");
  });
  it("once is gone at session end and after kill", () => {
    const st = applySiteAnswer(base(), "s1", A, "act", "once");
    expect(resolve(clearSessionGrants(st, "s1"), req()).decision).toBe("ask");
    expect(resolve(clearSessionGrants(st), req()).decision).toBe("ask");
    const two = applySiteAnswer(st, "s2", A, "act", "once");
    expect(resolve(clearSessionGrants(two, "s1"), req({ sessionId: "s2" })).decision).toBe("allow");
  });
  it("always stores exactly the requested level", () => {
    const st = applySiteAnswer(base(), "s1", A, "act", "always");
    expect(st.sites[A].policy).toBe("act");
    expect(resolve(st, req({ sessionId: "other", level: "act" })).decision).toBe("allow");
    expect(resolve(st, req({ level: "full" })).decision).toBe("ask");
  });
  it("deny sticks for the session at and above the denied level", () => {
    const st = applySiteAnswer(base(), "s1", A, "act", "deny");
    expect(resolve(st, req({ level: "act" }))).toMatchObject({ decision: "deny" });
    expect(resolve(st, req({ level: "full" }))).toMatchObject({ decision: "deny" });
    expect(resolve(st, req({ level: "read" })).decision).toBe("ask");
    expect(resolve(st, req({ sessionId: "s2", level: "act" })).decision).toBe("ask");
    const lower = applySiteAnswer(st, "s1", A, "read", "deny");
    expect(resolve(lower, req({ level: "read" })).decision).toBe("deny");
  });
});

describe("frames and navigation", () => {
  it("cross-origin frame uses the frame's own origin", () => {
    const st = base({ sites: { [A]: { policy: "full" }, "https://frame.example": { policy: "deny" } } });
    expect(resolve(st, req({ url: "https://frame.example/embed" })).decision).toBe("deny");
  });
  it("a tab that navigated to a denied origin is denied on the next command", () => {
    const st = base({ sites: { [A]: { policy: "full" } } });
    expect(resolve(st, req({ url: `${A}/x` })).decision).toBe("allow");
    expect(resolve(st, req({ url: "https://x.bank.example/" })).decision).toBe("deny");
  });
});

describe("sensitive gate (D18)", () => {
  const full = (over: Partial<PolicyState> = {}) => base({ sites: { [A]: { policy: "full" } }, ...over });
  for (const c of ["a", "b", "c", "d", "e"] as const) {
    it(`category ${c} asks, and pre-approval on the origin passes`, () => {
      expect(resolve(full(), req({ sensitive: c }))).toMatchObject({ decision: "ask", kind: "sensitive", category: c });
      const st = applySensitiveAnswer(full(), A, c, "always");
      expect(resolve(st, req({ sensitive: c })).decision).toBe("allow");
    });
  }
  it("pre-approval for a on X does not cover c on X nor a on Y", () => {
    const st = applySensitiveAnswer(base({ sites: { [A]: { policy: "full" }, "https://y.example": { policy: "full" } } }), A, "a", "always");
    expect(resolve(st, req({ sensitive: "c" })).decision).toBe("ask");
    expect(resolve(st, req({ url: "https://y.example/", sensitive: "a" })).decision).toBe("ask");
  });
  it("tabs attach (f) can't be pre-approved and devAllowSensitive does not skip it", () => {
    const st = applySensitiveAnswer(full({ devAllowSensitive: true }), A, "f", "always");
    expect(st.sites[A].preapproved).toBeUndefined();
    expect(resolve(st, req({ sensitive: "f" }))).toMatchObject({ decision: "ask", category: "f" });
  });
  it("devAllowSensitive passes a-e without prompting", () => {
    for (const c of ["a", "b", "c", "d", "e"] as const) expect(resolve(full({ devAllowSensitive: true }), req({ sensitive: c })).decision).toBe("allow");
  });
  it("denylist policy changes always ask: neither YOLO, developer mode nor Always persists an approval", () => {
    const on = full({ devAllowSensitive: true, yolo: true });
    expect(resolve(on, req({ url: "", level: "full", sensitive: "p" }))).toMatchObject({ decision: "ask", kind: "sensitive", category: "p" });
    expect(applySensitiveAnswer(on, A, "p", "always")).toBe(on);
  });
  it("once / deny on a sensitive prompt change nothing", () => {
    const st = full();
    expect(applySensitiveAnswer(st, A, "c", "once")).toBe(st);
    expect(applySensitiveAnswer(st, A, "c", "deny")).toBe(st);
  });
  it("blank page sensitive asks keyed to about:blank", () => {
    expect(resolve(base(), req({ url: "about:blank", level: null, sensitive: "c" }))).toMatchObject({ decision: "ask", origin: "about:blank" });
  });
});

describe("auth category g (M6)", () => {
  const on = (extra = {}) => base({ sites: { [A]: { policy: "full", auth: true, ...extra } } });
  it("is denied unless sign-in is enabled for the origin", () => {
    expect(resolve(base({ sites: { [A]: { policy: "full" } } }), req({ sensitive: "g", accountId: "x" }))).toMatchObject({ decision: "deny", message: expect.stringContaining("not enabled") });
  });
  it("asks when enabled, and Always remembers that account only", () => {
    expect(resolve(on(), req({ sensitive: "g", accountId: "acct1" }))).toMatchObject({ decision: "ask", category: "g" });
    const st = applySensitiveAnswer(on(), A, "g", "always", "acct1");
    expect(st.sites[A].authAlways).toEqual(["acct1"]);
    expect(resolve(st, req({ sensitive: "g", accountId: "acct1" })).decision).toBe("allow");
    expect(resolve(st, req({ sensitive: "g", accountId: "acct2" })).decision).toBe("ask");
    expect(applySensitiveAnswer(st, A, "g", "always", "acct1")).toBe(st);
    expect(applySensitiveAnswer(st, A, "g", "always")).toBe(st);
  });
  it("pre-approving a does not cover g, devAllowSensitive does not skip it", () => {
    const st = applySensitiveAnswer(on(), A, "a", "always");
    expect(resolve({ ...st, devAllowSensitive: true }, req({ sensitive: "g", accountId: "x" })).decision).toBe("ask");
  });
  it("banking sign-in (#100): asks once removed from the denylist and enabled; refused otherwise", () => {
    const o = "https://app.mercury.com";
    const on = base({ denylist: [], sites: { [o]: { policy: "full", auth: true } } });
    expect(resolve(on, req({ url: `${o}/login`, sensitive: "g", accountId: "x" })).decision).toBe("ask");
    const listed = base({ denylist: ["*.mercury.com"], sites: { [o]: { policy: "full", auth: true } } });
    expect(resolve(listed, req({ url: `${o}/login`, sensitive: "g", accountId: "x" })).decision).toBe("deny");
    const off = base({ denylist: [], sites: { [o]: { policy: "full" } } });
    expect(resolve(off, req({ url: `${o}/login`, sensitive: "g", accountId: "x" }))).toMatchObject({ decision: "deny", message: expect.stringContaining("not enabled") });
  });
  it("password-manager hosts stay denied for auth even when enabled and removed from the denylist", () => {
    const o = "https://my.1password.com";
    const st = base({ denylist: [], sites: { [o]: { policy: "full", auth: true } } });
    expect(resolve(st, req({ url: `${o}/signin`, sensitive: "g", accountId: "x" }))).toMatchObject({ decision: "deny" });
  });
  it("Google sign-in (#81): allowed once not denylisted, enabled and policy act; refused otherwise", () => {
    const o = "https://accounts.google.com";
    const on = base({ denylist: [], sites: { [o]: { policy: "act", auth: true } } });
    expect(resolve(on, req({ url: `${o}/v3/signin/identifier`, sensitive: "g", accountId: "x" })).decision).toBe("ask");
    const listed = base({ denylist: ["accounts.google.com"], sites: { [o]: { policy: "act", auth: true } } });
    expect(resolve(listed, req({ url: `${o}/v3/signin/identifier`, sensitive: "g", accountId: "x" })).decision).toBe("deny");
    const off = base({ denylist: [], sites: { [o]: { policy: "act", auth: false } } });
    expect(resolve(off, req({ url: `${o}/v3/signin/identifier`, sensitive: "g", accountId: "x" }))).toMatchObject({ decision: "deny", message: expect.stringContaining("not enabled") });
  });
  it("Google sign-in is on by default when the origin has no entry, and still asks for consent", () => {
    const o = "https://accounts.google.com";
    expect(resolve(base({ denylist: [], yolo: true }), req({ url: `${o}/v3/signin/identifier`, sensitive: "g", accountId: "x" })).decision).toBe("ask");
    expect(resolve(base({ denylist: [], yolo: true, sites: { [o]: { policy: "full", auth: false } } }), req({ url: `${o}/`, sensitive: "g", accountId: "x" })).decision).toBe("deny");
    expect(resolve(base({ denylist: ["accounts.google.com"], yolo: true }), req({ url: `${o}/`, sensitive: "g", accountId: "x" })).decision).toBe("deny");
  });
  it("YOLO enables sign-in everywhere but still asks consent per account (#110)", () => {
    const o = "https://shop.example.com";
    expect(resolve(base({ yolo: true }), req({ url: `${o}/login`, sensitive: "g", accountId: "x" })).decision).toBe("ask");
    expect(resolve(base({ yolo: false, sites: { [o]: { policy: "full" } } }), req({ url: `${o}/login`, sensitive: "g", accountId: "x" })).decision).toBe("deny");
  });
  it("Google account pages stay never-reachable after the change (D4)", () => {
    const st = base({ denylist: [], yolo: true, sites: { "https://myaccount.google.com": { policy: "full", auth: true } } });
    expect(resolve(st, req({ url: "https://myaccount.google.com/security" })).decision).toBe("deny");
  });
  it("needs an http(s) page", () => {
    expect(resolve(base(), req({ url: "about:blank", level: null, sensitive: "g" }))).toMatchObject({ decision: "deny" });
  });
});

describe("sign in without asking: authAuto (#131)", () => {
  const auto = (extra = {}, over: Partial<PolicyState> = {}) => base({ sites: { [A]: { policy: "full", auth: true, authAuto: true, ...extra } }, ...over });
  it.each(["code-source:sms", "code-source:email", "1password:item1", "confirm-link:email"])("allows g for %s on that origin with no prompt, and says authAuto did it", (accountId) => {
    expect(resolve(auto(), req({ sensitive: "g", accountId }))).toEqual({ decision: "allow", origin: A, via: "authAuto" });
  });
  it("is off by default: the same request asks", () => {
    expect(resolve(base({ sites: { [A]: { policy: "full", auth: true } } }), req({ sensitive: "g", accountId: "code-source:sms" }))).toMatchObject({ decision: "ask", category: "g" });
    expect(resolve(auto({ authAuto: false }), req({ sensitive: "g", accountId: "code-source:sms" }))).toMatchObject({ decision: "ask", category: "g" });
  });
  it("covers that exact origin only", () => {
    expect(resolve(auto(), req({ url: "https://b.a.example/login", sensitive: "g", accountId: "x" })).decision).not.toBe("allow");
    expect(resolve(auto(), req({ url: "http://a.example/login", sensitive: "g", accountId: "x" })).decision).not.toBe("allow");
  });
  it("needs sign-in explicitly on: default-on, YOLO-on or off sign-in never auto-allows", () => {
    const g = "https://accounts.google.com";
    expect(resolve(base({ denylist: [], sites: { [g]: { policy: "act", authAuto: true } } }), req({ url: `${g}/signin`, sensitive: "g", accountId: "x" })).decision).toBe("ask");
    expect(resolve(base({ yolo: true, sites: { [A]: { authAuto: true } } }), req({ sensitive: "g", accountId: "x" })).decision).toBe("ask");
    expect(resolve(auto({ auth: false }), req({ sensitive: "g", accountId: "x" })).decision).toBe("deny");
  });
  it("YOLO alone never implies it (#116): sign-in still asks per account", () => {
    expect(resolve(base({ yolo: true }), req({ sensitive: "g", accountId: "code-source:sms" })).decision).toBe("ask");
    expect(resolve(base({ yolo: true, sites: { [A]: { auth: true } } }), req({ sensitive: "g", accountId: "code-source:sms" })).decision).toBe("ask");
    expect(resolve(auto({}, { yolo: true }), req({ sensitive: "g", accountId: "code-source:sms" }))).toMatchObject({ decision: "allow", via: "authAuto" });
  });
  it("never applies to a sign-up (#112), which asks every time", () => {
    expect(resolve(auto(), req({ sensitive: "g", signup: true }))).toMatchObject({ decision: "ask", category: "g" });
  });
  it("YOLO skips confirmation only for disposable loopback HTTP signups", () => {
    const url = "http://localhost:4310/signup";
    const qa = req({ url, level: null, sensitive: "g", signup: true, localQaSignup: true });
    expect(resolve(base({ yolo: true }), qa)).toMatchObject({ decision: "allow" });
    expect(resolve(base({ sites: { "http://localhost:4310": { auth: true, authAuto: true } } }), qa)).toMatchObject({ decision: "ask", category: "g" });
    expect(resolve(base({ yolo: true, denylist: ["localhost"] }), qa)).toMatchObject({ decision: "deny" });
    expect(resolve(base({ yolo: true, sites: { "http://localhost:4310": { auth: false } } }), qa)).toMatchObject({ decision: "deny" });
    expect(resolve(base({ yolo: true, sites: { "http://localhost:4310": { policy: "deny" } } }), qa)).toMatchObject({ decision: "deny" });
    expect(resolve(base({ yolo: true }), { ...qa, url: "http://localhost.evil.test/signup" })).toMatchObject({ decision: "deny" });
    expect(resolve(base({ yolo: true }), { ...qa, url: "https://localhost:4310/signup" })).toMatchObject({ decision: "deny" });
    expect(resolve(auto({}, { yolo: true }), req({ sensitive: "g", signup: true }))).toMatchObject({ decision: "ask", category: "g" });
  });
  it("an Always grant for that account still allows, without claiming authAuto", () => {
    expect(resolve(auto({ authAlways: ["code-source:sms"] }), req({ sensitive: "g", accountId: "code-source:sms" }))).toEqual({ decision: "allow", origin: A });
  });
  it.each([
    ["https://www.chase.com", ["*.chase.com"], "denylist"],
    ["https://app.mercury.com", ["*.mercury.com"], "denylist"],
    ["https://my.1password.com", [], "never lets agents open"],
    ["https://mail.google.com", [], "Gmail is off"],
    ["https://shop.example.com", ["*.example.com"], "denylist"],
  ])("a stored flag on blocked host %s never auto-allows", (o, denylist, why) => {
    const st = base({ denylist, sites: { [o]: { policy: "full", auth: true, authAuto: true } } });
    expect(resolve(st, req({ url: `${o}/login`, sensitive: "g", accountId: "code-source:sms" }))).toMatchObject({ decision: "deny", message: expect.stringContaining(why) });
  });
  it("password-manager hosts stay refused even when off the denylist (AUTH_DENY_HOSTS)", () => {
    const o = "https://start.1password.com";
    expect(resolve(base({ denylist: [], sites: { [o]: { policy: "full", auth: true, authAuto: true } } }), req({ url: `${o}/`, sensitive: "g", accountId: "x" })).decision).toBe("deny");
  });
  it("a bank the user took off the denylist follows the same opt-in (#101)", () => {
    const o = "https://app.mercury.com";
    expect(resolve(base({ denylist: [], sites: { [o]: { policy: "full", auth: true } } }), req({ url: `${o}/`, sensitive: "g", accountId: "code-source:sms" })).decision).toBe("ask");
    expect(resolve(base({ denylist: [], sites: { [o]: { policy: "full", auth: true, authAuto: true } } }), req({ url: `${o}/`, sensitive: "g", accountId: "code-source:sms" }))).toMatchObject({ decision: "allow", via: "authAuto" });
  });
  it("re-checks at use time: a later denylist entry wins over the stored flag", () => {
    const st = auto();
    expect(resolve(st, req({ sensitive: "g", accountId: "x" })).decision).toBe("allow");
    expect(resolve({ ...st, denylist: ["a.example"] }, req({ sensitive: "g", accountId: "x" })).decision).toBe("deny");
    expect(resolve({ ...st, paused: true }, req({ sensitive: "g", accountId: "x" })).decision).toBe("deny");
  });
  it("does not skip any other category's prompt", () => {
    for (const c of ["a", "c", "f", "p"] as const) expect(resolve(auto(), req({ sensitive: c })).decision).toBe("ask");
  });
});

describe("effectiveLevel (session.permissions)", () => {
  it("reports stored, once, denylist, token cap", () => {
    expect(effectiveLevel(base(), { sessionId: "s1", cap: "full", sites: [], url: `${A}/` })).toMatchObject({ level: "ask" });
    expect(effectiveLevel(base({ sites: { [A]: { policy: "full" } } }), { sessionId: "s1", cap: "read", sites: [], url: `${A}/` })).toMatchObject({ level: "read", source: expect.stringContaining("token cap") });
    const once = applySiteAnswer(base(), "s1", A, "act", "once");
    expect(effectiveLevel(once, { sessionId: "s1", cap: "full", sites: [], url: `${A}/` })).toMatchObject({ level: "act", source: expect.stringContaining("once") });
    expect(effectiveLevel(base(), { sessionId: "s1", cap: "full", sites: [], url: "https://x.bank.example/" })).toMatchObject({ level: "deny" });
    expect(effectiveLevel(base(), { sessionId: "s1", cap: "full", sites: ["b.example"], url: `${A}/` })).toMatchObject({ level: "deny" });
    expect(effectiveLevel(base(), { sessionId: "s1", cap: "act", sites: [], url: "about:blank" })).toMatchObject({ level: "act" });
    expect(effectiveLevel(base(), { sessionId: "s1", cap: "act", sites: [], url: "chrome://x" })).toMatchObject({ level: "deny" });
  });
});

describe("YOLO mode (allow every site without asking)", () => {
  const y = (over: Partial<PolicyState> = {}) => base({ yolo: true, ...over });
  it("allows any level on an unknown site", () => {
    for (const level of ["read", "act", "full"] as const) expect(resolve(y(), req({ level })).decision).toBe("allow");
  });
  it("allows above a lower stored level", () => {
    expect(resolve(y({ sites: { [A]: { policy: "read" } } }), req({ level: "full" })).decision).toBe("allow");
  });
  it("passes sensitive a-e", () => {
    for (const c of ["a", "b", "c", "d", "e"] as const) expect(resolve(y(), req({ sensitive: c })).decision).toBe("allow");
  });
  it("still asks for f (take over a user tab) and g (sign in)", () => {
    expect(resolve(y(), req({ sensitive: "f" })).decision).toBe("ask");
    expect(resolve(y({ sites: { [A]: { auth: true } } }), req({ sensitive: "g", accountId: "x" })).decision).toBe("ask");
  });
  it("keeps the kill switch, hard denies, denylist, explicit site deny, session deny and token limits", () => {
    expect(resolve(y({ paused: true }), req())).toMatchObject({ code: "KILLED" });
    expect(resolve(y(), req({ url: "chrome://settings" })).decision).toBe("deny");
    expect(resolve(y(), req({ url: "https://my.bank.example/" })).decision).toBe("deny");
    expect(resolve(y({ sites: { [A]: { policy: "deny" } } }), req()).decision).toBe("deny");
    expect(resolve(y({ grants: { s1: { [A]: { denied: "act" } } } }), req({ level: "act" })).decision).toBe("deny");
    expect(resolve(y(), req({ cap: "read", level: "act" })).decision).toBe("deny");
    expect(resolve(y(), req({ sites: ["b.example"] })).decision).toBe("deny");
  });
  it("DA12 (review M3): Google password/account/mail surfaces and vault apps are denied even with an empty denylist, under YOLO and site allow", () => {
    for (const url of ["https://passwords.google.com/", "https://myaccount.google.com/security", "https://mail.google.com/mail/u/0/", "https://vault.bitwarden.eu/", "https://my.1password.eu/", "https://my.1password.ca/"]) {
      const origin = new URL(url).origin;
      const st = y({ denylist: [], sites: { [origin]: { policy: "full", preapproved: { c: true, d: true } } } });
      expect(resolve(st, req({ url, level: "read" })), url).toMatchObject({ decision: "deny", code: "PERMISSION_DENIED" });
      expect(resolve(st, req({ url, level: null })).decision, url).toBe("deny");
      expect(effectiveLevel(st, { sessionId: "s1", cap: "full", sites: [], url }).level, url).toBe("deny");
    }
    expect(resolve(y({ denylist: [] }), req({ url: "https://docs.google.com/" })).decision).toBe("allow");
  });
  it("#188: Allow agents in Gmail opens mail.google.com only; passwords, account and password managers stay denied", () => {
    const gmail = "https://mail.google.com/mail/u/0/#inbox";
    const strict = ["https://passwords.google.com/", "https://myaccount.google.com/security", "https://vault.bitwarden.com/", "https://my.1password.com/", "https://x.lastpass.com/", "https://app.dashlane.com/", "https://keepersecurity.eu/"];
    // Off (the default): denied with a hint that says how the user turns it on.
    expect(resolve(y({ denylist: [] }), req({ url: gmail }))).toMatchObject({ decision: "deny", code: "PERMISSION_DENIED", hint: GMAIL_OFF_HINT });
    expect(GMAIL_OFF_HINT).toBe('Turn on "Allow agents in Gmail" in TabAgent Settings or run: tabagent config gmail.allow on');
    // On: open, defaulting to act with no stored policy; full still asks.
    const on = base({ denylist: [], allowGmail: true });
    expect(resolve(on, req({ url: gmail, level: "act" })).decision).toBe("allow");
    expect(resolve(on, req({ url: gmail, level: "full" }))).toMatchObject({ decision: "ask", kind: "site", level: "full" });
    expect(effectiveLevel(on, { sessionId: "s1", cap: "full", sites: [], url: gmail }).level).toBe("act");
    // The user can still set any level for it, deny included.
    expect(resolve(base({ denylist: [], allowGmail: true, sites: { "https://mail.google.com": { policy: "deny" } } }), req({ url: gmail })).decision).toBe("deny");
    expect(resolve(base({ denylist: [], allowGmail: true, sites: { "https://mail.google.com": { policy: "read" } } }), req({ url: gmail, level: "act" })).decision).toBe("ask");
    // Sends (D18 b) still ask with Gmail on, unless the user said Always for that origin.
    expect(resolve(on, req({ url: gmail, level: "act", sensitive: "b" }))).toMatchObject({ decision: "ask", kind: "sensitive", category: "b" });
    // The user's denylist still wins.
    expect(resolve(base({ denylist: ["mail.google.com"], allowGmail: true }), req({ url: gmail })).decision).toBe("deny");
    // The other vault hosts: denied with the setting on, under YOLO and with a stored full policy.
    for (const url of strict) {
      const origin = new URL(url).origin;
      const st = y({ denylist: [], allowGmail: true, sites: { [origin]: { policy: "full" } } });
      expect(resolve(st, req({ url })), url).toMatchObject({ decision: "deny", code: "PERMISSION_DENIED" });
      expect(effectiveLevel(st, { sessionId: "s1", cap: "full", sites: [], url }).level, url).toBe("deny");
      expect(isVaultDenied(url, { allowGmail: true }), url).toBe(true);
    }
    // The strict check (screencasts, recordings, sign-in automation) still counts Gmail as a vault host.
    expect(isVaultDenied(gmail)).toBe(true);
    expect(isVaultDenied(gmail, { allowGmail: true })).toBe(false);
    expect(isVaultDenied("https://evilmail.google.com.example/", { allowGmail: true })).toBe(false);
    expect(isVaultDenied("https://x.mail.google.com/", { allowGmail: false })).toBe(false);
    expect(vaultDenyHosts({ allowGmail: true })).toEqual(VAULT_DENY_HOSTS.filter((h) => h !== "mail.google.com"));
  });
  it("effectiveLevel reports the token cap with source yolo", () => {
    expect(effectiveLevel(y(), { sessionId: "s1", cap: "act", sites: [], url: `${A}/` })).toMatchObject({ level: "act", source: expect.stringContaining("YOLO") });
    expect(effectiveLevel(y({ sites: { [A]: { policy: "deny" } } }), { sessionId: "s1", cap: "full", sites: [], url: `${A}/` })).toMatchObject({ level: "deny" });
  });
});

describe("category s: moving a session into this Chrome profile (#248)", () => {
  const sw = (over: Partial<PolicyState> = {}) => resolve(base(over), req({ url: "", level: null, sensitive: "s" }));
  it("asks by default, even with developer mode on", () => {
    expect(sw()).toMatchObject({ decision: "ask", kind: "sensitive", category: "s" });
    expect(sw({ devAllowSensitive: true })).toMatchObject({ decision: "ask", category: "s" });
  });
  it("YOLO lets it through without asking", () => {
    expect(sw({ yolo: true }).decision).toBe("allow");
  });
  it("the kill switch still wins", () => {
    expect(sw({ yolo: true, paused: true })).toMatchObject({ decision: "deny", code: "KILLED" });
  });
  it("an Always answer is never stored", () => {
    const st = base();
    expect(applySensitiveAnswer(st, A, "s", "always")).toBe(st);
  });
});
