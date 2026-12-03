// site.clear_data (#249): Chrome's "Delete data for this site" for an agent stuck in a half-finished
// sign-in. Site scoping (eTLD+1, subdomains, both schemes), refusals, the gate (prompt outside YOLO,
// none in YOLO), the audit and the reload.
import { describe, expect, it, vi } from "vitest";
import { getTool, validateParams } from "@tabagent/protocol";
import {
  checkClearable,
  clearSiteData,
  cookieRemoval,
  cookiesToClear,
  DEFAULT_SITE_DATA_TYPES,
  dataTypeSet,
  siteClearGuard,
  siteFor,
  siteOrigins,
  type ClearDeps,
  type CookieLike,
} from "../src/pure/siteclear";
import { requirementsFor } from "../src/background/authorize";
import { AUTH_DENY_HOSTS, resolve, type PolicyState } from "../src/background/policy";
import { createRouter, RouterError, type AuthorizeRequest, type CommandLike } from "../src/background/router";

const codeOf = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "no error";
};

describe("siteFor: the registrable domain (eTLD+1) a URL belongs to", () => {
  it.each([
    ["https://example.com/", "example.com"],
    ["https://www.example.com/a?b=1", "example.com"],
    ["http://app.eu.example.com:8080/x", "example.com"],
    ["https://shop.example.co.uk/", "example.co.uk"],
    ["https://alice.github.io/repo", "alice.github.io"],
    ["http://localhost:5173/", "localhost"],
    ["http://127.0.0.1:9000/", "127.0.0.1"],
  ])("%s -> %s", (url, site) => {
    expect(siteFor(url).site).toBe(site);
  });
  it.each(["chrome://settings", "chrome-extension://abcdefghijklmnop/sidepanel.html", "devtools://devtools/x", "file:///etc/hosts", "javascript:alert(1)", "data:text/html,hi", "https://chromewebstore.google.com/detail/x"])(
    "refuses %s (http(s) sites only)",
    (url) => {
      expect(codeOf(() => siteFor(url))).toBe("PERMISSION_DENIED");
    },
  );
  it("no page (blank tab, empty url): BAD_REQUEST with a hint to pass url", () => {
    for (const u of ["", "about:blank", "not a url"]) expect(codeOf(() => siteFor(u))).toBe("BAD_REQUEST");
  });
  it("refuses a shared hosting suffix itself (it would hit every tenant)", () => {
    expect(codeOf(() => siteFor("https://github.io/"))).toBe("PERMISSION_DENIED");
    expect(codeOf(() => siteFor("https://co.uk/"))).toBe("PERMISSION_DENIED");
  });
});

describe("checkClearable: never-touched hosts inside the site", () => {
  const none = { denylist: [] as string[] };
  it("an ordinary site is clearable", () => {
    expect(checkClearable("https://app.example.com/onboarding", none)).toBe("example.com");
  });
  it("refuses password-manager (AUTH_DENY_HOSTS) and vault sites, even on a subdomain", () => {
    for (const g of AUTH_DENY_HOSTS) {
      const host = g.replace(/^\*\./, "my.");
      expect(codeOf(() => checkClearable(`https://${host}/`, none))).toBe("PERMISSION_DENIED");
    }
    expect(codeOf(() => checkClearable("https://vault.bitwarden.eu/", none))).toBe("PERMISSION_DENIED");
  });
  it("refuses google.com from any Google page: it holds the Google account and saved passwords", () => {
    expect(codeOf(() => checkClearable("https://www.google.com/search?q=x", none))).toBe("PERMISSION_DENIED");
    // Allowing Gmail opens mail.google.com only; passwords.google.com still shares the site.
    expect(codeOf(() => checkClearable("https://docs.google.com/", { denylist: [], allowGmail: true }))).toBe("PERMISSION_DENIED");
  });
  it("refuses a site with a denylisted host anywhere in it, and allows it once the user removes the entry", () => {
    expect(codeOf(() => checkClearable("https://www.bank.example/", { denylist: ["*.bank.example"] }))).toBe("PERMISSION_DENIED");
    expect(codeOf(() => checkClearable("https://www.example.com/", { denylist: ["admin.example.com"] }))).toBe("PERMISSION_DENIED");
    expect(checkClearable("https://www.bank.example/", { denylist: [] })).toBe("bank.example");
  });
  it("a denylist entry on a sibling site does not block this one", () => {
    expect(checkClearable("https://example.com/", { denylist: ["*.example.org", "notexample.com"] })).toBe("example.com");
  });
  it("a denylist of * refuses everything", () => {
    expect(codeOf(() => checkClearable("https://example.com/", { denylist: ["*"] }))).toBe("PERMISSION_DENIED");
  });
  it("the refusal names the host and says how the user can change it", () => {
    try {
      checkClearable("https://www.example.com/", { denylist: ["admin.example.com"] });
    } catch (e) {
      expect(String((e as Error).message)).toContain("admin.example.com");
      expect((e as { hint?: string }).hint).toMatch(/denylist/i);
    }
  });
});

describe("siteOrigins: every origin of the site Chrome may hold storage for", () => {
  it("the site and www, on http and https", () => {
    expect(siteOrigins("example.com", [])).toEqual(["http://example.com", "http://www.example.com", "https://example.com", "https://www.example.com"]);
  });
  it("adds subdomains seen in tabs and cookies, keeps ports, and drops sibling sites", () => {
    const o = siteOrigins("example.com", ["https://app.example.com/onboarding", "http://dev.example.com:8080/", ".auth.example.com", "evil-example.com", "https://example.org/", "https://app.example.com/other"]);
    expect(o).toContain("https://app.example.com");
    expect(o).toContain("http://app.example.com");
    expect(o).toContain("http://dev.example.com:8080");
    expect(o).toContain("https://dev.example.com:8080");
    expect(o).toContain("https://auth.example.com");
    expect(o.filter((x) => x === "https://app.example.com")).toHaveLength(1);
    expect(o.some((x) => x.includes("example.org") || x.includes("evil-example.com"))).toBe(false);
  });
  it("an IP or localhost site is just that host, with the port the tab used", () => {
    expect(siteOrigins("localhost", ["http://localhost:5173/"])).toEqual(["http://localhost", "http://localhost:5173", "https://localhost", "https://localhost:5173"]);
  });
});

const ck = (domain: string, over: Partial<CookieLike> = {}): CookieLike => ({ name: "sid", domain, path: "/", secure: false, storeId: "0", ...over });

describe("cookiesToClear: the site and its subdomains, partitioned cookies too", () => {
  it("keeps host-only and domain cookies on the site and its subdomains, drops look-alikes and siblings", () => {
    const all = [ck("example.com"), ck(".example.com"), ck("app.example.com"), ck(".auth.example.com"), ck("notexample.com"), ck("example.com.evil.net"), ck(".example.org")];
    expect(cookiesToClear(all, "example.com").map((c) => c.domain)).toEqual(["example.com", ".example.com", "app.example.com", ".auth.example.com"]);
  });
  it("includes cookies partitioned under this site (embedded third parties), not under another", () => {
    const all = [ck("widget.example.net", { partitionKey: { topLevelSite: "https://example.com" } }), ck("widget.example.net", { partitionKey: { topLevelSite: "https://other.com" } })];
    expect(cookiesToClear(all, "example.com")).toHaveLength(1);
  });
  it("removal details: scheme from secure, host without the leading dot, path, store and partition", () => {
    expect(cookieRemoval(ck(".example.com", { secure: true, path: "/app" }))).toEqual({ url: "https://example.com/app", name: "sid", storeId: "0" });
    expect(cookieRemoval(ck("app.example.com"))).toEqual({ url: "http://app.example.com/", name: "sid", storeId: "0" });
    const p = { topLevelSite: "https://example.com", hasCrossSiteAncestor: false };
    expect(cookieRemoval(ck("example.com", { secure: true, partitionKey: p }))).toEqual({ url: "https://example.com/", name: "sid", storeId: "0", partitionKey: p });
  });
});

describe("dataTypeSet", () => {
  it("defaults to cookies and the storage types; HTTP cache only when asked", () => {
    expect(DEFAULT_SITE_DATA_TYPES).toEqual(["cookies", "localStorage", "indexedDB", "cacheStorage", "serviceWorkers", "fileSystems"]);
    expect(dataTypeSet(DEFAULT_SITE_DATA_TYPES)).toEqual({ cookies: true, localStorage: true, indexedDB: true, cacheStorage: true, serviceWorkers: true, fileSystems: true });
    expect(dataTypeSet(["cache"])).toEqual({ cache: true });
  });
});

function deps(over: Partial<ClearDeps> = {}) {
  const log: string[] = [];
  const d: ClearDeps & { log: string[] } = {
    log,
    cookies: vi.fn(async () => [ck(".example.com", { secure: true }), ck("app.example.com", { name: "onboarding" }), ck(".example.org", { name: "other" })]),
    removeCookie: vi.fn(async (r) => void log.push(`cookie ${r.url} ${r.name}`)),
    tabs: vi.fn(async () => [
      { tabId: 1, url: "https://app.example.com/create-profile" },
      { tabId: 2, url: "https://example.org/" },
      { tabId: 3, url: "https://www.example.com/" },
      { tabId: 4, url: "chrome://newtab/" },
    ]),
    removeData: vi.fn(async (origins: string[], set: Record<string, true>) => void log.push(`data ${Object.keys(set).join(",")} @ ${origins.join(" ")}`)),
    reload: vi.fn(async (tabId: number) => void log.push(`reload ${tabId}`)),
    ...over,
  };
  return d;
}

describe("clearSiteData", () => {
  it("clears the site's cookies (all subdomains), then its storage for every known origin, then reloads its tabs", async () => {
    const d = deps();
    const r = await clearSiteData({ url: "https://app.example.com/create-profile" }, d);
    expect(r).toEqual({ site: "example.com", types: DEFAULT_SITE_DATA_TYPES, cookies: 2, origins: 6, reloaded: 2 });
    expect(d.log.filter((l) => l.startsWith("cookie"))).toEqual(["cookie https://example.com/ sid", "cookie http://app.example.com/ onboarding"]);
    const data = d.log.find((l) => l.startsWith("data"))!;
    expect(data).toContain("cookies,localStorage,indexedDB,cacheStorage,serviceWorkers,fileSystems");
    for (const o of ["http://example.com", "https://example.com", "https://www.example.com", "http://app.example.com", "https://app.example.com"]) expect(data).toContain(o);
    expect(data).not.toContain("example.org");
    expect(d.log.filter((l) => l.startsWith("reload"))).toEqual(["reload 1", "reload 3"]);
    expect(d.log.indexOf("reload 1")).toBeGreaterThan(d.log.indexOf(data));
  });
  it("a sibling site's cookies, storage and tabs are untouched", async () => {
    const d = deps();
    await clearSiteData({ url: "https://example.com/" }, d);
    expect(d.log.join("\n")).not.toMatch(/example\.org/);
  });
  it("reload: false leaves the tabs alone", async () => {
    const d = deps();
    const r = await clearSiteData({ url: "https://example.com/", reload: false }, d);
    expect(r.reloaded).toBe(0);
    expect(d.reload).not.toHaveBeenCalled();
  });
  it("types without cookies delete no cookie, but cookie domains still show which subdomains to clear", async () => {
    const d = deps({ tabs: vi.fn(async () => []) });
    const r = await clearSiteData({ url: "https://example.com/", types: ["localStorage", "cache"] }, d);
    expect(d.removeCookie).not.toHaveBeenCalled();
    expect((d.removeData as any).mock.calls[0][0]).toContain("http://app.example.com");
    expect(r).toMatchObject({ types: ["localStorage", "cache"], cookies: 0 });
    expect((d.removeData as any).mock.calls[0][1]).toEqual({ localStorage: true, cache: true });
  });
  it("a cookie that fails to delete does not stop the rest; it is not counted", async () => {
    const d = deps({ removeCookie: vi.fn(async (r) => { if (r.name === "sid") throw new Error("gone"); }) });
    expect((await clearSiteData({ url: "https://example.com/" }, d)).cookies).toBe(1);
    expect(d.removeData).toHaveBeenCalled();
  });
  it("a tab that fails to reload is skipped", async () => {
    const d = deps({ reload: vi.fn(async (id: number) => { if (id === 1) throw new Error("closed"); }) });
    expect((await clearSiteData({ url: "https://example.com/" }, d)).reloaded).toBe(1);
  });
  it("duplicate types are cleared once", async () => {
    const d = deps();
    expect((await clearSiteData({ url: "https://example.com/", types: ["cookies", "cookies"] }, d)).types).toEqual(["cookies"]);
  });
  it("a refused page clears nothing", async () => {
    const d = deps();
    await expect(clearSiteData({ url: "chrome://settings" }, d)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(d.cookies).not.toHaveBeenCalled();
    expect(d.removeData).not.toHaveBeenCalled();
  });
  // Documented limitation: Chrome cannot list the origins that hold storage, so storage on a
  // subdomain with no cookie and no open session tab (other than www) is not reached.
  it("does not reach storage on a subdomain it never saw", async () => {
    const d = deps({ cookies: vi.fn(async () => []), tabs: vi.fn(async () => []) });
    await clearSiteData({ url: "https://example.com/" }, d);
    expect((d.removeData as any).mock.calls[0][0]).not.toContain("https://hidden.example.com");
  });
});

describe("site.clear_data registry and gate", () => {
  const tool = getTool("site.clear_data")!;
  it("is in core, level act, statically category b (destructive), handled by the extension", () => {
    expect(tool).toMatchObject({ level: "act", sensitive: "b", profiles: ["core"], handledBy: "extension", lite: "supported" });
  });
  it("params: optional url, types (the seven Chrome data types) and reload", () => {
    expect(() => validateParams(tool as any, {})).not.toThrow();
    expect(() => validateParams(tool as any, { url: "example.com", types: ["cookies", "cache"], reload: false })).not.toThrow();
    expect(() => validateParams(tool as any, { types: ["history"] })).toThrow();
  });
  it("needs the session tab only when no url is given", () => {
    expect(requirementsFor(tool as any, {})).toMatchObject({ level: "act", sensitive: "b", urlSource: "tab-or-param", needsTab: true });
    expect(requirementsFor(tool as any, { url: "https://example.com" })).toMatchObject({ needsTab: false });
  });
  const base: PolicyState = { paused: false, sites: { "https://app.example.com": { policy: "full" } }, denylist: [], grants: {} };
  const ask = (st: Partial<PolicyState>) => resolve({ ...base, ...st }, { sessionId: "s1", cap: "full", sites: [], url: "https://app.example.com/", level: "act", sensitive: "b" });
  it("asks outside YOLO, even on a full-access site", () => {
    expect(ask({})).toMatchObject({ decision: "ask", kind: "sensitive", category: "b" });
  });
  it("YOLO clears without asking; the denylist still wins", () => {
    expect(ask({ yolo: true, sites: {} })).toMatchObject({ decision: "allow" });
    expect(ask({ yolo: true, denylist: ["*.example.com"] })).toMatchObject({ decision: "deny" });
  });
});

describe("site.clear_data through the router", () => {
  const meta = { id: "s1", label: "agent-7", cap: "full" as const, sites: [] as string[] };
  const cmd = (params: unknown): CommandLike => ({ type: "command", id: "c1", session: meta, tool: "site.clear_data", params });
  function world(state: Partial<PolicyState> = {}, o: { tabUrl?: string; noTab?: boolean; answer?: "once" | "deny" } = {}) {
    const asked: AuthorizeRequest[] = [];
    const st: PolicyState = { paused: false, sites: { "https://app.example.com": { policy: "full" }, "https://example.com": { policy: "full" } }, denylist: [], grants: {}, ...state };
    const handler = vi.fn(async (c: any) => {
      c.auditNote({ params: { site: "example.com", types: DEFAULT_SITE_DATA_TYPES } });
      return { site: "example.com", types: DEFAULT_SITE_DATA_TYPES, cookies: 2, origins: 6, reloaded: 1 };
    });
    const router = createRouter({
      getTool: (n) => getTool(n) as any,
      validate: (t, p) => validateParams(t as any, p),
      isPaused: () => false,
      getSession: async () => ({}),
      resolveTab: async (_s, id) => {
        if (o.noTab) throw new RouterError("NOT_FOUND", "This session has no tab");
        return id ?? 1;
      },
      tabUrl: async () => o.tabUrl ?? "https://app.example.com/create-profile",
      attachTarget: async () => ({ tabId: 1, url: "", title: "" }),
      downloadUrl: () => undefined,
      guard: (r) => siteClearGuard(r.tool, r.url, st),
      authorize: async (r) => {
        asked.push(r);
        const d = resolve(st, { sessionId: r.meta.id, cap: r.meta.cap, sites: [], url: r.url, level: r.level, sensitive: r.sensitive });
        if (d.decision === "deny") throw new RouterError(d.code, d.message);
        if (d.decision === "ask" && o.answer !== "once") throw new RouterError("PERMISSION_DENIED", "The user denied this action");
      },
      handler: () => handler,
    });
    return { router, asked, handler };
  }
  it("asks with the site and the sign-out warning; the agent's label rides along", async () => {
    const w = world({}, { answer: "deny" });
    const r = await w.router.handle(cmd({}));
    expect(r.error?.code).toBe("PERMISSION_DENIED");
    expect(w.asked[0]).toMatchObject({ tool: "site.clear_data", sensitive: "b", level: "act", url: "https://app.example.com/create-profile", meta: { label: "agent-7" } });
    expect(w.asked[0].summary).toBe("clear cookies and site data for example.com: you'll be signed out there");
    expect(w.asked[0].reasons).toEqual(["Deletes cookies and storage for example.com and its subdomains"]);
    expect(w.handler).not.toHaveBeenCalled();
    expect(r.audit).toMatchObject({ tool: "site.clear_data", outcome: "denied" });
  });
  it("approved once: clears, and the audit has the site and types", async () => {
    const w = world({}, { answer: "once" });
    const r = await w.router.handle(cmd({}));
    expect(r.ok).toBe(true);
    expect(w.handler).toHaveBeenCalledTimes(1);
    expect(r.audit).toMatchObject({ tool: "site.clear_data", origin: "https://app.example.com", outcome: "ok", params: { site: "example.com", types: DEFAULT_SITE_DATA_TYPES } });
  });
  it("YOLO: no prompt, it runs and is audited", async () => {
    const w = world({ yolo: true });
    const r = await w.router.handle(cmd({}));
    expect(r.ok).toBe(true);
    expect(r.audit).toMatchObject({ tool: "site.clear_data", outcome: "ok", params: { site: "example.com" } });
  });
  it("a url param is the site to clear (scheme optional); no session tab needed", async () => {
    const w = world({ yolo: true }, { noTab: true });
    const r = await w.router.handle(cmd({ url: "example.com" }));
    expect(r.ok).toBe(true);
    expect(w.asked[0].url).toBe("https://example.com");
    expect(w.handler.mock.calls[0][0].url).toBe("https://example.com");
  });
  it("no url and no session tab: NOT_FOUND before any prompt", async () => {
    const w = world({ yolo: true }, { noTab: true });
    const r = await w.router.handle(cmd({}));
    expect(r.error?.code).toBe("NOT_FOUND");
    expect(w.asked).toEqual([]);
  });
  it("chrome:// and a site holding a vault host are refused before any prompt, even in YOLO", async () => {
    for (const tabUrl of ["chrome://settings/", "https://www.google.com/"]) {
      const w = world({ yolo: true }, { tabUrl });
      const r = await w.router.handle(cmd({}));
      expect(r.error?.code).toBe("PERMISSION_DENIED");
      expect(w.asked).toEqual([]);
      expect(w.handler).not.toHaveBeenCalled();
      expect(r.audit).toMatchObject({ tool: "site.clear_data", outcome: "denied" });
    }
  });
  it("a denylisted host on the site refuses it before any prompt, even in YOLO", async () => {
    const w = world({ yolo: true, denylist: ["admin.example.com"] });
    const r = await w.router.handle(cmd({}));
    expect(r.error?.code).toBe("PERMISSION_DENIED");
    expect(w.asked).toEqual([]);
  });
  it("the guard ignores every other tool", () => {
    expect(() => siteClearGuard("cookies.get", "chrome://settings", { denylist: [] })).not.toThrow();
  });
});
