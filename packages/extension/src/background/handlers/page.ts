// page.snapshot, page.screenshot, page.find (#6, #8, #20, #26).
import { isForeignExtensionFrameError } from "@nolmak/tabagent-core/foreignFrame";
import { authMaskedNodes } from "../auth/mask";
import { liteSnapshot } from "../driver";
import { baselines } from "../refstore";
import { normalizeFind } from "@nolmak/tabagent-core/wait";
import { onTab, tabUrl, titleOf, type Ctx, type TabCtx } from "../tabctx";

type Handler = (c: Ctx) => Promise<unknown>;

const NO_DEBUGGER_WARNING =
  "This page holds a chrome-extension:// frame, so Chrome blocks debugging the tab. This snapshot was read without the debugger: content inside frames is missing, and actions on the tab will fail. To act on this page, ask the user to turn on lite mode for the site in the TabAgent side panel.";

/**
 * #175: any page can make Chrome refuse the debugger by framing a chrome-extension:// URL. Reading is
 * the one thing that must still work, or the page blinds the agent; so this read, and only this read,
 * goes through the content script. Actions keep the mode the user chose (D26).
 */
async function snapshot(c: Ctx, t: TabCtx, o: { mode: "interactive" | "full"; root?: string; maxTokens?: number }) {
  try {
    return { r: await t.drv.snapshot(o) };
  } catch (e) {
    if (t.drv.kind !== "cdp" || !isForeignExtensionFrameError(String((e as Error)?.message ?? e))) throw e;
    c.signal?.throwIfAborted();
    // Fields TabAgent filled are remembered by debugger node ids, which mean nothing here: hide all values.
    const r = await liteSnapshot(t.tabId, { ...o, hideValues: authMaskedNodes(t.tabId).length > 0 });
    return { r, warning: NO_DEBUGGER_WARNING };
  }
}

export const pageHandlers: Record<string, Handler> = {
  async "page.snapshot"(c) {
    return onTab(c, "read", async (t) => {
      const mode = c.p.mode ?? "interactive";
      const { r, warning } = await snapshot(c, t, { mode, root: c.p.root, maxTokens: c.p.maxTokens });
      const url = warning ? await tabUrl(t.tabId) : await t.drv.currentUrl();
      const head = { url, title: await titleOf(t.tabId), ...(warning ? { warning } : {}) };
      const body = { snapshot: r.text, refs: r.refs.length, ...(r.truncated ? { truncated: true } : {}) };
      // Root and full-mode snapshots don't move the (interactive, whole-page) baseline.
      if (c.p.root !== undefined || mode !== "interactive") return { ...head, ...body };
      if (c.p.diff) {
        const d = baselines.deliver(c.meta.id, t.tabId, r.lines, { maxChars: (c.p.maxTokens ?? 6000) * 4 });
        if (!d) return { ...head, ...body, full: true };
        return { ...head, snapshot: d.added || d.removed || d.changed ? d.text : "(no changes)", diff: true };
      }
      baselines.set(c.meta.id, t.tabId, r.lines);
      return { ...head, ...body };
    });
  },

  async "page.screenshot"(c) {
    return onTab(c, "read", async (t) => {
      const target = c.p.target ?? (c.p.ref !== undefined ? "ref" : c.p.fullPage ? "full" : "viewport");
      return t.drv.screenshot({ target, ref: c.p.ref, format: c.p.format, quality: c.p.quality, marks: c.p.marks });
    });
  },

  async "page.find"(c) {
    const spec = normalizeFind(c.p);
    return onTab(c, "read", async (t) => t.drv.find(spec));
  },
};
