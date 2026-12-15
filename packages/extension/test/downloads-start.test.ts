// downloads.start (#233): URL checks, filename sanitizing, the document a tab shows,
// the gate (prompt outside YOLO, none in YOLO, denylist always) and session tracking.
import { describe, expect, it, vi } from "vitest";
import { getTool, validateParams } from "@tabagent/protocol";
import { authUrlFor, checkDownloadUrl, documentUrl, sanitizeFilename, startDownload, type StartDeps } from "../src/pure/dlstart";
import { DownloadTracker } from "../src/pure/dlattr";
import { requirementsFor } from "../src/background/authorize";
import { resolve, type PolicyState } from "../src/background/policy";
import { createRouter, RouterError, type AuthorizeRequest, type CommandLike } from "../src/background/router";

const code = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return (e as { code?: string }).code;
  }
  return "no error";
};

describe("checkDownloadUrl", () => {
  it.each(["https://a.example/r.pdf", "http://a.example/x?y=1", "data:application/pdf;base64,JVBERi0=", "blob:https://a.example/2f1c-11"])("accepts %s", (u) => {
    expect(checkDownloadUrl(u)).toBe(u);
  });
  it.each(["file:///etc/passwd", "chrome://settings", "javascript:alert(1)", "JavaScript:alert(1)", "chrome-extension://abc/x.pdf", "ftp://a.example/f", "about:blank", "blob:file:///x", "blob:null/1", "relative/path.pdf", ""])("refuses %s", (u) => {
    expect(code(() => checkDownloadUrl(u))).toBe("BAD_REQUEST");
  });
});

describe("sanitizeFilename", () => {
  it("keeps a plain basename", () => {
    expect(sanitizeFilename("Statement 2026-11.pdf")).toBe("Statement 2026-11.pdf");
  });
  it("drops directories and traversal", () => {
    expect(sanitizeFilename("../../.ssh/authorized_keys")).toBe("authorized_keys");
    expect(sanitizeFilename("C:\\Users\\me\\evil.exe")).toBe("evil.exe");
    expect(sanitizeFilename("/abs/path/report.pdf")).toBe("report.pdf");
  });
  it("replaces characters Chrome or the OS refuse and strips leading dots", () => {
    expect(sanitizeFilename('a<b>:c"|?*\u0001.pdf')).toBe("a_b__c_____.pdf");
    expect(sanitizeFilename("..hidden")).toBe("hidden");
    expect(sanitizeFilename(" name.pdf. ")).toBe("name.pdf");
  });
  it("caps the length and keeps the extension", () => {
    const n = sanitizeFilename("x".repeat(400) + ".pdf");
    expect(n.length).toBeLessThanOrEqual(200);
    expect(n.endsWith(".pdf")).toBe(true);
  });
  it("refuses a name that is empty after cleaning", () => {
    for (const bad of ["", "..", "/", "a/", "...."]) expect(code(() => sanitizeFilename(bad))).toBe("BAD_REQUEST");
  });
});

describe("documentUrl (no url = the tab's document)", () => {
  it("is the tab URL for a PDF open in Chrome's viewer", () => {
    expect(documentUrl("https://portal.example/doc/42.pdf", [{ url: "https://portal.example/doc/42.pdf", mimeType: "application/pdf", main: true }])).toBe("https://portal.example/doc/42.pdf");
  });
  it("is the tab URL when nothing else is known", () => {
    expect(documentUrl("https://portal.example/view?id=9")).toBe("https://portal.example/view?id=9");
    expect(documentUrl("https://portal.example/view?id=9", [])).toBe("https://portal.example/view?id=9");
  });
  it("is the main frame URL when it moved after a redirect", () => {
    expect(documentUrl("https://portal.example/go/42", [{ url: "https://files.portal.example/42.pdf", mimeType: "application/pdf", main: true }])).toBe("https://files.portal.example/42.pdf");
  });
  it("is the embedded PDF's URL when an HTML page shows one", () => {
    const frames = [
      { url: "https://portal.example/viewer?id=9", mimeType: "text/html", main: true },
      { url: "https://ads.example/x", mimeType: "text/html" },
      { url: "https://files.portal.example/9.pdf", mimeType: "application/pdf" },
    ];
    expect(documentUrl("https://portal.example/viewer?id=9", frames)).toBe("https://files.portal.example/9.pdf");
  });
  it("reads the PDF out of an old-style viewer URL", () => {
    const viewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html?src=" + encodeURIComponent("https://portal.example/a.pdf");
    expect(documentUrl(viewer)).toBe("https://portal.example/a.pdf");
  });
  it("an HTML page with no PDF frame is saved as itself", () => {
    expect(documentUrl("https://a.example/page", [{ url: "https://a.example/page", mimeType: "text/html", main: true }, { url: "https://b.example/frame", mimeType: "text/html" }])).toBe("https://a.example/page");
  });
});

describe("authUrlFor", () => {
  it("is the target for http(s), the blob's origin for blob:, and the tab for data:", () => {
    expect(authUrlFor("https://b.example/f.pdf", "https://a.example/")).toBe("https://b.example/f.pdf");
    expect(authUrlFor("blob:https://b.example/11-22", "https://a.example/")).toBe("https://b.example/11-22");
    expect(authUrlFor("data:text/plain,hi", "https://a.example/p")).toBe("https://a.example/p");
  });
});

function deps(over: Partial<StartDeps> = {}) {
  const log: string[] = [];
  const d: StartDeps & { log: string[] } = {
    log,
    frames: vi.fn(async () => []),
    authorize: vi.fn(async (url: string) => void log.push(`authorize ${url}`)),
    download: vi.fn(async (o) => (log.push(`download ${o.url} ${o.filename ?? "-"}`), 41)),
    claim: vi.fn((id: number) => void log.push(`claim ${id}`)),
    wait: vi.fn(async (id: number) => ({ id, url: "https://a.example/r.pdf", filename: "/Users/u/Downloads/r.pdf", state: "complete", mime: "application/pdf", totalBytes: 1234, createdAt: 1 })),
    ...over,
  };
  return d;
}

describe("startDownload", () => {
  it("no url: saves the tab's document with chrome.downloads semantics and returns the finished file", async () => {
    const d = deps();
    const r = await startDownload({ tabUrl: "https://a.example/r.pdf" }, d, 5000);
    expect(d.download).toHaveBeenCalledWith({ url: "https://a.example/r.pdf", saveAs: false, conflictAction: "uniquify" });
    expect(r).toEqual({ id: 41, filename: "/Users/u/Downloads/r.pdf", url: "https://a.example/r.pdf", state: "complete", mime: "application/pdf", bytes: 1234 });
  });
  it("uses the embedded PDF the frames show", async () => {
    const d = deps({ frames: vi.fn(async () => [{ url: "https://a.example/v", mimeType: "text/html", main: true }, { url: "https://a.example/9.pdf", mimeType: "application/pdf" }]) });
    await startDownload({ tabUrl: "https://a.example/v" }, d, 5000);
    expect((d.download as any).mock.calls[0][0].url).toBe("https://a.example/9.pdf");
  });
  it("a frame lookup that fails falls back to the tab URL", async () => {
    const d = deps({ frames: vi.fn(async () => Promise.reject(new Error("no debugger"))) });
    await startDownload({ tabUrl: "https://a.example/r.pdf" }, d, 5000);
    expect((d.download as any).mock.calls[0][0].url).toBe("https://a.example/r.pdf");
  });
  it("passes a sanitized filename", async () => {
    const d = deps();
    await startDownload({ tabUrl: "https://a.example/r.pdf", filename: "../x/Report.pdf" }, d, 5000);
    expect((d.download as any).mock.calls[0][0].filename).toBe("Report.pdf");
  });
  it("refuses a bad url before anything is asked or downloaded", async () => {
    const d = deps();
    await expect(startDownload({ url: "file:///etc/passwd", tabUrl: "https://a.example/" }, d, 5000)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(d.authorize).not.toHaveBeenCalled();
    expect(d.download).not.toHaveBeenCalled();
  });
  it("same origin as the tab: the router's approval covers it, no second ask", async () => {
    const d = deps();
    await startDownload({ url: "https://a.example/other.pdf", tabUrl: "https://a.example/page" }, d, 5000);
    expect(d.authorize).not.toHaveBeenCalled();
  });
  it("another origin is authorized too, before the download starts", async () => {
    const d = deps();
    await startDownload({ url: "https://files.example/f.pdf", tabUrl: "https://a.example/page" }, d, 5000);
    expect(d.log.slice(0, 2)).toEqual(["authorize https://files.example/f.pdf", "download https://files.example/f.pdf -"]);
  });
  it("a refused second origin starts nothing", async () => {
    const d = deps({ authorize: vi.fn(async () => Promise.reject(new RouterError("PERMISSION_DENIED", "denylisted"))) });
    await expect(startDownload({ url: "https://files.example/f.pdf", tabUrl: "https://a.example/page" }, d, 5000)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(d.download).not.toHaveBeenCalled();
  });
  it("claims the download for the session before waiting on it", async () => {
    const d = deps();
    await startDownload({ tabUrl: "https://a.example/r.pdf" }, d, 5000);
    expect(d.log).toEqual(["download https://a.example/r.pdf -", "claim 41"]);
    expect(d.wait).toHaveBeenCalledWith(41, 5000);
  });
  it("still running after the wait: the id plus in_progress", async () => {
    const d = deps({ wait: vi.fn(async () => null) });
    expect(await startDownload({ tabUrl: "https://a.example/r.pdf" }, d, 5000)).toEqual({ id: 41, state: "in_progress" });
  });
  it("an interrupted download reports its error", async () => {
    const d = deps({ wait: vi.fn(async (id: number) => ({ id, url: "https://a.example/r.pdf", filename: "", state: "interrupted", error: "SERVER_FORBIDDEN", createdAt: 1 })) });
    expect(await startDownload({ tabUrl: "https://a.example/r.pdf" }, d, 5000)).toMatchObject({ id: 41, state: "interrupted", error: "SERVER_FORBIDDEN" });
  });
});

describe("DownloadTracker.claim (session tracking)", () => {
  const owner = () => undefined;
  it("a claimed download belongs to the session for list / wait / read", async () => {
    const t = new DownloadTracker(owner);
    t.onCreated({ id: 41, url: "https://a.example/r.pdf", filename: "", state: "in_progress" }, 1000);
    t.claim(41, "S1", 7);
    expect(t.list("S1").map((d) => d.id)).toEqual([41]);
    const waiting = t.waitNext("S1", 1000, 41);
    t.onChanged({ id: 41, state: "complete", filename: "/d/r.pdf" });
    expect((await waiting)?.id).toBe(41);
    t.markReported("S1", [41]);
    expect(t.readable("S1", 41).filename).toBe("/d/r.pdf");
    expect(t.list("S2")).toEqual([]);
  });
  it("a claim made before chrome reports the download applies when it does", () => {
    const t = new DownloadTracker(owner);
    t.claim(42, "S1", 7);
    t.onCreated({ id: 42, url: "https://a.example/r.pdf", filename: "", state: "in_progress" }, 1000);
    expect(t.list("S1").map((d) => d.id)).toEqual([42]);
    expect(t.get(42)?.tabId).toBe(7);
  });
  it("a claim on an already-complete download wakes a waiter", async () => {
    const t = new DownloadTracker(owner);
    const waiting = t.waitNext("S1", 1000);
    t.onCreated({ id: 43, url: "data:text/plain,hi", filename: "/d/hi.txt", state: "complete" }, 1000);
    t.claim(43, "S1", 7);
    expect((await waiting)?.id).toBe(43);
  });
  it("waitNext on a claimed id chrome has not reported yet resolves once it completes", async () => {
    const t = new DownloadTracker(owner);
    t.claim(44, "S1", 7);
    const waiting = t.waitNext("S1", 1000, 44);
    t.onCreated({ id: 44, url: "https://a.example/r.pdf", filename: "", state: "in_progress" }, 1000);
    t.onChanged({ id: 44, state: "complete", filename: "/d/r.pdf" });
    expect((await waiting)?.filename).toBe("/d/r.pdf");
    expect(await t.waitNext("S2", 10, 44)).toBeNull();
  });
});

describe("downloads.start gate", () => {
  const tool = getTool("downloads.start")!;
  it("is level act, category e, on the tab", () => {
    expect(requirementsFor(tool as any, {})).toEqual({ level: "act", sensitive: "e", urlSource: "tab", needsTab: true });
  });
  const base: PolicyState = { paused: false, sites: { "https://a.example": { policy: "full" } }, denylist: [], grants: {} };
  const ask = (st: Partial<PolicyState>, url = "https://a.example/r.pdf") => resolve({ ...base, ...st }, { sessionId: "s1", cap: "full", sites: [], url, level: "act", sensitive: "e" });
  it("asks the user outside YOLO", () => {
    expect(ask({})).toMatchObject({ decision: "ask", kind: "sensitive", category: "e" });
  });
  it("YOLO downloads without asking", () => {
    expect(ask({ yolo: true, sites: {} })).toMatchObject({ decision: "allow" });
  });
  it("the denylist and a site set to deny still win in YOLO", () => {
    expect(ask({ yolo: true, denylist: ["a.example"] })).toMatchObject({ decision: "deny", code: "PERMISSION_DENIED" });
    expect(ask({ yolo: true, sites: { "https://a.example": { policy: "deny" } } })).toMatchObject({ decision: "deny" });
  });
});

describe("downloads.start through the router", () => {
  const meta = { id: "s1", label: "agent-7", cap: "full" as const, sites: [] as string[] };
  const cmd = (params: unknown): CommandLike => ({ type: "command", id: "c1", session: meta, tool: "downloads.start", params });
  function world(state: Partial<PolicyState> = {}) {
    const asked: AuthorizeRequest[] = [];
    const handler = vi.fn(async () => ({ id: 41, state: "complete" }));
    const router = createRouter({
      getTool: (n) => getTool(n) as any,
      validate: (t, p) => validateParams(t as any, p),
      isPaused: () => false,
      getSession: async () => ({}),
      resolveTab: async (_s, id) => id ?? 1,
      tabUrl: async () => "https://a.example/doc/42.pdf",
      attachTarget: async () => ({ tabId: 1, url: "", title: "" }),
      downloadUrl: () => undefined,
      authorize: async (r) => {
        asked.push(r);
        const d = resolve({ paused: false, sites: { "https://a.example": { policy: "full" } }, denylist: [], grants: {}, ...state }, { sessionId: r.meta.id, cap: r.meta.cap, sites: [], url: r.url, level: r.level, sensitive: r.sensitive });
        if (d.decision === "deny") throw new RouterError(d.code, d.message);
        if (d.decision === "ask") throw new RouterError("PERMISSION_DENIED", "prompted and denied");
      },
      handler: () => handler,
    });
    return { router, asked, handler };
  }
  it("prompts (category e) with the filename and origin; the session rides along in meta", async () => {
    const w = world();
    const r = await w.router.handle(cmd({ filename: "Statement.pdf" }));
    expect(r.error?.code).toBe("PERMISSION_DENIED");
    expect(w.asked[0]).toMatchObject({ tool: "downloads.start", sensitive: "e", level: "act", url: "https://a.example/doc/42.pdf", meta: { label: "agent-7" } });
    expect(w.asked[0].summary).toBe("download Statement.pdf from a.example");
    expect(w.asked[0].reasons).toEqual(["Saves a file from the site, using your sign-in, to your Downloads folder"]);
    expect(w.handler).not.toHaveBeenCalled();
  });
  it("names the tab's document when no filename or url is given", async () => {
    const w = world();
    await w.router.handle(cmd({}));
    expect(w.asked[0].summary).toBe("download 42.pdf from a.example");
  });
  it("YOLO: no prompt, the download runs, and the start is audit-logged", async () => {
    const w = world({ yolo: true });
    const r = await w.router.handle(cmd({}));
    expect(r.ok).toBe(true);
    expect(w.handler).toHaveBeenCalledTimes(1);
    expect(r.audit).toMatchObject({ tool: "downloads.start", origin: "https://a.example", outcome: "ok" });
  });
  it("a denylisted tab is refused even in YOLO, and the refusal is audit-logged", async () => {
    const w = world({ yolo: true, denylist: ["a.example"] });
    const r = await w.router.handle(cmd({}));
    expect(r.error?.code).toBe("PERMISSION_DENIED");
    expect(r.audit).toMatchObject({ tool: "downloads.start", outcome: "denied" });
    expect(w.handler).not.toHaveBeenCalled();
  });
  it("bad params never reach the gate", async () => {
    const w = world();
    expect((await w.router.handle(cmd({ url: 5 }))).error?.code).toBe("BAD_REQUEST");
    expect(w.asked).toEqual([]);
  });
});
