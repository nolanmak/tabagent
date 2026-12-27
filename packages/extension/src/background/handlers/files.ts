// act.upload and downloads.* (#11, D31, D18e).
import { TabAgentError, TIMEOUTS } from "@tabagent/protocol";
import { wireDownload } from "../../pure/dlattr";
import { startDownload, type FrameInfo } from "../../pure/dlstart";
import { splitKey } from "../cdp";
import { tracker } from "../downloads";
import { authorize } from "../permissions";
import { act, cdp, onTab, type Ctx } from "./ctx";
import { canonicalUploadPaths, staticGate } from "./gates";
import { noteFormInput } from "../sessions";

type Handler = (c: Ctx) => Promise<unknown>;
/** pagelib resolveFileInput after refs are minted (#230). */
type ResolvedFileInput = { ref: string; via: string } | { ambiguous: number; candidates: { ref: string | null }[] } | null;

const START_REASON = "Saves a file from the site, using your sign-in, to your Downloads folder";

/** Page.getFrameTree -> flat frame list, main frame first. */
function frameList(tree: any, main = true): FrameInfo[] {
  if (!tree?.frame) return [];
  return [{ url: String(tree.frame.url ?? ""), mimeType: tree.frame.mimeType, main }, ...((tree.childFrames ?? []) as any[]).flatMap((ch) => frameList(ch, false))];
}

/** Per session: ids already handed out by downloads.wait (so a later wait returns the next one). */
const waited = new Map<string, Set<number>>();

export const fileHandlers: Record<string, Handler> = {
  async "act.upload"(c) {
    const paths = c.p.paths as string[];
    return act(
      c,
      "act",
      async (t) => {
        if (t.drv.kind !== "cdp") throw new TabAgentError("UNSUPPORTED", "act.upload is not available in lite mode");
        const tab = cdp(t.drv).tab;
        const ref = c.p.ref as string;
        const timeout = c.p.timeout ?? TIMEOUTS.action;
        // 1) extension gate (category e) before anything touches the disk
        await staticGate(c, t.url, "e", `upload ${paths.length} file(s): ${paths.map((p) => p.split(/[\\/]/).pop()).join(", ")}`, ["Sends local files to the site"]);
        await noteFormInput(t.tabId);
        // 2) the target (#230): the file input itself, or the one associated with the ref (descendant,
        // label, the drop zone around it, the only one on the page); else a control that opens a chooser;
        // else a drop zone, which gets a real file drop.
        const found = (await t.drv.call("resolveFileInput", [], { ref })) as ResolvedFileInput;
        let target: { backendNodeId: number; sessionId?: string; input?: string; via: string } | null = null;
        if (found && "ref" in found && found.ref) {
          const ri = await t.drv.resolveRef(found.ref);
          target = { backendNodeId: ri.backendNodeId, sessionId: splitKey(ri.frameKey)[0], input: found.ref, via: found.via };
        } else {
          await tab.send("Page.setInterceptFileChooserDialog", { enabled: true });
          try {
            const opened = tab.waitEvent((m) => m === "Page.fileChooserOpened", Math.min(timeout, 3000));
            await t.drv.click(ref, { timeout });
            const ev = await opened;
            if (ev?.params?.backendNodeId) target = { backendNodeId: ev.params.backendNodeId, sessionId: ev.sessionId, via: "chooser" };
          } finally {
            await tab.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
          }
        }
        // 3) bridge path check (realpath inside uploadDirs), then 4) set the files, or drop them
        const canonical = await canonicalUploadPaths(c, paths);
        if (target) {
          await tab.send("DOM.setFileInputFiles", { files: canonical, backendNodeId: target.backendNodeId }, target.sessionId);
          return { input: target.input, via: target.via };
        }
        const dropped = await cdp(t.drv).dropFiles(ref, canonical, { timeout });
        if (!dropped.reacted) {
          const cands = found && "candidates" in found ? found.candidates.map((x) => x.ref).filter(Boolean) : [];
          throw new TabAgentError(
            "NOT_ACTIONABLE",
            `Could not upload through ${ref}: no single file input goes with it, clicking it opened no file chooser, and dropping ${paths.length} file(s) on it changed nothing`,
            cands.length
              ? `${found && "ambiguous" in found ? found.ambiguous : cands.length} file inputs are near it; pass one of their refs: ${cands.join(", ")}.`
              : "Pass the ref of the drop zone, the <input type=file>, or the button that opens the file picker; page.snapshot after a drop shows whether the page listed the files.",
          );
        }
        return { via: "drop" };
      },
      (r: { input?: string; via?: string }) => ({ files: paths.map((p) => ({ name: p.split(/[\\/]/).pop() })), ...(r?.input ? { input: r.input } : {}), ...(r?.via ? { via: r.via } : {}) }),
    );
  },

  async "downloads.list"(c) {
    const list = tracker.list(c.meta.id);
    tracker.markReported(c.meta.id, list.map((d) => d.id));
    return { downloads: list.map(wireDownload) };
  },

  async "downloads.wait"(c) {
    const sid = c.meta.id;
    const seen = waited.get(sid) ?? new Set<number>();
    waited.set(sid, seen);
    const timeout = c.p.timeout ?? TIMEOUTS.navigation;
    let d = c.p.id == null ? tracker.list(sid).find((x) => x.state === "complete" && !seen.has(x.id) && Date.now() - x.createdAt < 60_000) : undefined;
    d ??= (await tracker.waitNext(sid, timeout, c.p.id)) ?? undefined;
    if (!d) throw new TabAgentError("TIMEOUT", `No download of this session completed within ${timeout}ms`, "Start the download with act.click first; downloads.list shows what this session has.");
    seen.add(d.id);
    tracker.markReported(sid, [d.id]);
    return wireDownload(d);
  },

  // #233: the router has already gated the tab's origin (site level act + category e: a prompt
  // unless YOLO; the denylist always). A url on another origin is gated here the same way.
  async "downloads.start"(c) {
    const sid = c.meta.id;
    const tabId = c.tabId ?? (c.p.tabId as number);
    const r = await startDownload(
      { url: c.p.url, filename: c.p.filename, tabUrl: c.url ?? "" },
      {
        frames: () => onTab(c, null, async (t) => (t.drv.kind === "cdp" ? frameList((await cdp(t.drv).tab.send("Page.getFrameTree", {})).frameTree) : [])),
        authorize: (url) => authorize({ meta: c.meta, url, level: "act", sensitive: "e", tool: c.tool.name, summary: `download from ${new URL(url).host}`, reasons: [START_REASON], tabId }),
        download: async (o) => {
          const id = await chrome.downloads.download(o);
          if (typeof id !== "number") throw new TabAgentError("INTERNAL", `Chrome did not start the download${chrome.runtime.lastError?.message ? `: ${chrome.runtime.lastError.message}` : ""}`);
          return id;
        },
        claim: (id) => tracker.claim(id, sid, tabId),
        wait: (id, ms) => tracker.waitNext(sid, ms, id),
      },
      TIMEOUTS.action,
    );
    tracker.markReported(sid, [r.id]);
    // A later downloads.wait (no id) moves on to the next download instead of returning this one again.
    if (r.state === "complete") {
      const seen = waited.get(sid) ?? new Set<number>();
      waited.set(sid, seen);
      seen.add(r.id);
    }
    return r;
  },

  async "downloads.read"(c) {
    const d = tracker.readable(c.meta.id, c.p.id);
    await staticGate(c, d.finalUrl || d.url, "e", `read downloaded file ${d.filename.split(/[\\/]/).pop()}`, ["Gives the agent the file's contents"]);
    return { __bridgeRead: { id: d.id, path: d.filename, mime: d.mime }, id: d.id, filename: d.filename };
  },
};
