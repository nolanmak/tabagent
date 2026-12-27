// D26 Driver interface, and TabAgent's CDP driver: the core package's, plus what only TabAgent does
// (uploads, drags, CAPTCHA clicks, nav.wait predicates, recording). Tool handlers talk only to a Driver.
import { splitKey, type CdpTab, type FrameInfo } from "@nolmak/tabagent-core/cdp";
import { CdpDriver as CoreDriver, type ClickOpts, type DialogInfo, type FrameCall, type Screenshot, type ScreenshotOpts, type SnapshotOpts } from "@nolmak/tabagent-core/driver";
import { ancestry, contentOffset, translateBox, type Offset, type OwnerMetrics } from "@nolmak/tabagent-core/frames";
import type { RefTable, RefTarget } from "@nolmak/tabagent-core/refs";
import type { RenderResult } from "@nolmak/tabagent-core/snapshot";
import { taErr } from "@nolmak/tabagent-core/taErr";
import type { FindMatch, FindSpec } from "@nolmak/tabagent-core/wait";
import { closedShadowMasks, type CdpNode } from "../pagelib/recordMask";
import { CAPTURE_NUDGE_MS, captureWithNudge } from "../pure/recording";
import { getCdpTab, sleep } from "./cdp";
import { LiteDriver } from "./lite-driver";
import { cdpAssets, cdpSheetTexts } from "./motion";
import { effectivePolicy } from "./permissions";
import { baselines, refTable } from "./refstore";
import { getSettings, liteForUrl } from "./settings";

export { mapEls, refSource, type ClickOpts, type DialogInfo, type FrameCall, type Screenshot, type ScreenshotOpts, type SnapshotOpts } from "@nolmak/tabagent-core/driver";

/** D26: what tool handlers may ask of a tab. CDP is one implementation, lite (#21) the other. */
export interface Driver {
  kind: "cdp" | "lite";
  tabId: number;
  snapshot(o: SnapshotOpts): Promise<RenderResult>;
  find(spec: FindSpec): Promise<{ matches: FindMatch[]; truncated: boolean }>;
  resolveRef(ref: string): Promise<RefTarget>;
  call(fn: string, args: unknown[], o?: { ref?: string; frameKey?: string }): Promise<any>;
  callAllFrames(fn: string, args: unknown[]): Promise<FrameCall[]>;
  click(ref: string, o?: ClickOpts): Promise<{ dialog?: DialogInfo }>;
  hover(ref: string, timeout?: number): Promise<void>;
  focus(ref: string, end?: boolean): Promise<void>;
  /** Wait until `ref` can take text input (attached, visible, enabled, editable). */
  prepareInput(ref: string, timeout?: number): Promise<void>;
  typeText(text: string): Promise<{ dialog?: DialogInfo }>;
  press(chord: string): Promise<{ dialog?: DialogInfo }>;
  fill(ref: string, value: string, timeout?: number): Promise<void>;
  scroll(ref: string | undefined, dx: number, dy: number): Promise<unknown>;
  drag(from: string, to: string, timeout?: number): Promise<void>;
  upload(ref: string, paths: string[]): Promise<void>;
  screenshot(o: ScreenshotOpts): Promise<Screenshot>;
  /**
   * nav.wait for=fn: an evaluator bound to an isolated world of its own (never pagelib's, which
   * agent code could otherwise tamper with), created on first use and again after the document changes.
   */
  evaluator(): (expression: string) => Promise<unknown>;
  navigate(url: string, waitUntil: string, timeout: number): Promise<{ url: string; warning?: string }>;
  history(action: "back" | "forward" | "reload", timeout: number): Promise<void>;
  waitLoad(timeout: number): Promise<boolean>;
  networkIdle(quiet: number, timeout: number): Promise<boolean>;
  /** D24: wait for the DOM to be quiet (100ms, max 1s). */
  quiet(): Promise<void>;
  settle(beforeEpoch: number, timeout?: number): Promise<void>;
  navEpoch(): number;
  currentUrl(): Promise<string>;
  dialog(): DialogInfo | null;
  handleDialog(accept: boolean, promptText?: string): Promise<unknown>;
  dispose(): void;
}

// ---------------------------------------------------------------------------
// Extra masking (D18 + M6 auth): a hook returns true for nodes whose value must
// render as •••• in snapshots and diffs (e.g. fields TabAgent autofilled).
// ---------------------------------------------------------------------------
type MaskHook = (tabId: number, backendNodeId: number, frameKey: string) => boolean;
const maskHooks: MaskHook[] = [];
export function addMaskHook(fn: MaskHook): () => void {
  maskHooks.push(fn);
  return () => {
    const i = maskHooks.indexOf(fn);
    if (i >= 0) maskHooks.splice(i, 1);
  };
}
export function maskedByHook(tabId: number, backendNodeId: number, frameKey: string): boolean {
  return maskHooks.some((f) => {
    try {
      return f(tabId, backendNodeId, frameKey);
    } catch {
      return false;
    }
  });
}

// ---------------------------------------------------------------------------
// driverFor: per-origin mode (D26/D32), never switches automatically
// ---------------------------------------------------------------------------
const drivers = new Map<number, { cdp?: CdpDriver; lite?: LiteDriver }>();

export async function driverFor(tabId: number, url: string): Promise<Driver> {
  const lite = await liteForUrl(url);
  let d = drivers.get(tabId);
  if (!d) drivers.set(tabId, (d = {}));
  if (lite) return (d.lite ??= new LiteDriver(tabId, refTable));
  return (d.cdp ??= new CdpDriver(getCdpTab(tabId), refTable));
}

/**
 * #175: one read of the page through the content script, for a tab whose frames make Chrome refuse
 * chrome.debugger. The tab's own driver (and so its mode) does not change.
 */
export async function liteSnapshot(tabId: number, o: SnapshotOpts & { hideValues?: boolean }): Promise<RenderResult> {
  let d = drivers.get(tabId);
  if (!d) drivers.set(tabId, (d = {}));
  return (d.lite ??= new LiteDriver(tabId, refTable)).snapshot(o);
}

export function peekDriver(tabId: number): Driver | undefined {
  const d = drivers.get(tabId);
  return d?.cdp ?? d?.lite;
}

export function disposeDrivers(tabId: number) {
  const d = drivers.get(tabId);
  d?.cdp?.dispose();
  d?.lite?.dispose();
  drivers.delete(tabId);
  refTable.dropTab(tabId);
  baselines.clearTab(tabId);
}

/** Frames whose origin is denied by site policy (D16): placeholder only, never touched. */
export async function deniedOrigin(url: string): Promise<string | null> {
  if (!url || /^(about|data|blob|javascript):/i.test(url)) return null;
  try {
    const e = (await effectivePolicy(url)) as unknown as { origin?: string | null; policy?: string; level?: string } | string;
    const pol = typeof e === "string" ? e : (e?.policy ?? e?.level);
    if (pol === "deny") return (typeof e === "object" && e?.origin) || new URL(url).origin;
  } catch {
    /* policy engine unavailable: treat as allowed (router already checked the tab) */
  }
  return null;
}

let waitWorldSeq = 0;

export class CdpDriver extends CoreDriver implements Driver {
  constructor(tab: CdpTab, refs: RefTable, clock?: { now(): number; sleep(ms: number): Promise<void> }) {
    super(
      tab,
      refs,
      {
        deniedFrame: (f) => deniedOrigin(f.url),
        showOverlay: async () => (await getSettings()).showOverlay,
        masked: maskedByHook,
        leftPage: (tabId) => baselines.clearTab(tabId),
      },
      clock,
    );
  }

  /**
   * #61: a trusted click at a fraction (fx, fy) of ref's box, for targets that are not elements of
   * their own: a point on a CAPTCHA canvas, or the Turnstile checkbox inside a closed shadow root.
   */
  async clickAt(ref: string, fx: number, fy: number) {
    const t = await this.resolveRef(ref);
    await this.wake();
    const b = await this.boxOf(t);
    const x = b.x + b.w * Math.min(1, Math.max(0, fx));
    const y = b.y + b.h * Math.min(1, Math.max(0, fy));
    const seq = (async () => {
      await this.tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await this.tab.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await this.tab.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
    })();
    return this.raceDialog(seq);
  }

  async drag(from: string, to: string, timeout?: number) {
    const a = await this.actionPoint(from, { timeout });
    const b = await this.actionPoint(to, { timeout });
    await this.wake();
    this.tab.dragData = null;
    await this.tab.send("Input.setInterceptDrags", { enabled: true });
    try {
      await this.tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: a.x, y: a.y });
      await this.tab.send("Input.dispatchMouseEvent", { type: "mousePressed", x: a.x, y: a.y, button: "left", buttons: 1, clickCount: 1 });
      const steps = 8;
      for (let i = 1; i <= steps; i++) {
        const x = a.x + ((b.x - a.x) * i) / steps;
        const y = a.y + ((b.y - a.y) * i) / steps;
        await this.tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
        if (this.tab.dragData) break;
      }
      await this.clock.sleep(30);
      if (this.tab.dragData) {
        const data = this.tab.dragData;
        await this.tab.send("Input.dispatchDragEvent", { type: "dragEnter", x: b.x, y: b.y, data });
        await this.tab.send("Input.dispatchDragEvent", { type: "dragOver", x: b.x, y: b.y, data });
        await this.tab.send("Input.dispatchDragEvent", { type: "drop", x: b.x, y: b.y, data });
      }
      await this.tab.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: b.x, y: b.y, button: "left", buttons: 0, clickCount: 1 });
    } finally {
      await this.tab.send("Input.setInterceptDrags", { enabled: false }).catch(() => {});
      this.tab.dragData = null;
    }
  }

  /**
   * #230: drop local files on `ref` like a user dragging them from the desktop (dragEnter, dragOver, drop at
   * its centre), for drop zones with no file input. `files` must already be validated, canonical paths.
   * Waits up to `settle` ms for the page to react; `reacted` false means it did not take the files.
   */
  async dropFiles(ref: string, files: string[], o: { timeout?: number; settle?: number } = {}): Promise<{ reacted: boolean; handled?: boolean; mutated?: boolean; filesChanged?: boolean }> {
    const { x, y, target } = await this.actionPoint(ref, { timeout: o.timeout });
    await this.tab.pagelib(target.frameKey, "dropWatch", []);
    let r: { reacted: boolean } = { reacted: false };
    try {
      await this.wake();
      // Copy (1): what a desktop file drag offers. No items: Chrome builds dataTransfer.files from the paths.
      const data = { items: [], files, dragOperationsMask: 1 };
      for (const type of ["dragEnter", "dragOver", "drop"] as const) await this.tab.send("Input.dispatchDragEvent", { type, x, y, data });
      const settle = o.settle ?? 1500;
      for (let waited = 0; ; waited += 100) {
        r = (await this.tab.pagelib(target.frameKey, "dropResult", [])).value as { reacted: boolean };
        if (r?.reacted || waited >= settle) break;
        await this.clock.sleep(100);
      }
    } finally {
      await this.tab.pagelib(target.frameKey, "dropResult", [true]).catch(() => {});
    }
    return { ...r, reacted: !!r?.reacted };
  }

  async upload(ref: string, paths: string[]) {
    const t = await this.resolveRef(ref);
    const inf = (await this.call("info", [], { ref })) as { isFile: boolean };
    if (!inf.isFile) throw taErr("NOT_ACTIONABLE", `${ref} is not a file input`, "Use page.find by=css value='input[type=file]' to locate the file input (it may be hidden behind a button).");
    const [sid] = splitKey(t.frameKey);
    await this.tab.send("DOM.setFileInputFiles", { files: paths, backendNodeId: t.backendNodeId }, sid);
  }

  /** offsetChain, plus the outermost ancestor iframe whose transform is not a uniform scale (#171). */
  private async maskChain(frameKey: string): Promise<{ chain: Offset[]; exotic?: FrameInfo }> {
    const { frames } = await this.frames();
    const chain: Offset[] = [];
    let exotic: FrameInfo | undefined;
    for (const k of ancestry(frames, frameKey)) {
      const f = frames.find((x) => x.key === k)!;
      if (f.ownerBackendNodeId == null || !f.parentKey) continue;
      const m = (await this.tab.pagelib(f.parentKey, "ownerMetrics", [], f.ownerBackendNodeId)).value as OwnerMetrics;
      if (m.nonUniform) exotic = f; // ancestry runs innermost first, so the last one found is the outermost
      chain.push(contentOffset(m));
    }
    return { chain, ...(exotic ? { exotic } : {}) };
  }

  /**
   * #171 RD3: top-level viewport boxes (CSS px) a recorded frame must cover, read without touching the page.
   * Frames the agent may not touch (denied origins) are covered whole from their parent, and so is a frame
   * whose read fails. `failed` when some frame could be neither read nor covered: the caller then stores a
   * placeholder instead of the picture. `extraMain` are main-frame nodes TabAgent filled for sign-in (DA2).
   */
  async recordingMasks(extraMain: number[] = []): Promise<{ boxes: { x: number; y: number; w: number; h: number }[]; viewport: { w: number; h: number }; failed: boolean }> {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    const { frames, allowed } = await this.frames(true);
    const isAllowed = (k: string | undefined) => !!k && allowed.some((f) => f.key === k);
    const boxes: { x: number; y: number; w: number; h: number }[] = [];
    let failed = false;
    let viewport = { w: 0, h: 0 };
    const coverWhole = async (f: FrameInfo): Promise<boolean> => {
      if (!f.parentKey || f.ownerBackendNodeId == null) return false;
      try {
        const chain = await this.offsetChain(f.parentKey);
        const b = ((await this.tab.pagelib(f.parentKey, "rectsOf", [], undefined, [f.ownerBackendNodeId])).value as ({ x: number; y: number; w: number; h: number } | null)[])[0];
        if (b) boxes.push(translateBox(b, chain));
        return true;
      } catch {
        return false;
      }
    };
    // A frame inside an iframe whose transform one scale cannot describe is covered whole from outside.
    const coveredWhole = new Set<string>();
    const chainOrCover = async (f: FrameInfo): Promise<Offset[] | null> => {
      const { chain, exotic } = await this.maskChain(f.key);
      if (!exotic) return chain;
      if (!coveredWhole.has(exotic.key)) {
        coveredWhole.add(exotic.key);
        if (!(await coverWhole(exotic))) failed = true;
      }
      return null;
    };
    for (const f of frames) {
      if (!allowed.includes(f)) {
        // Only the outermost denied frame needs covering; its children sit inside its box.
        if (isAllowed(f.parentKey) && !(await coverWhole(f))) failed = true;
        continue;
      }
      try {
        const chain = await chainOrCover(f);
        if (!chain) continue;
        const r = (await this.tab.pagelib(f.key, "recordMaskRects", [])).value as { rects: { x: number; y: number; w: number; h: number }[]; vw: number; vh: number };
        if (!f.parentKey) viewport = { w: r.vw, h: r.vh };
        for (const b of r.rects) boxes.push(translateBox(b, chain));
      } catch {
        if (!f.parentKey || !(await coverWhole(f))) failed = true;
      }
    }
    // Closed shadow roots are out of reach of the page-side walk; CDP sees into them.
    for (const sid of new Set(allowed.map((f) => f.sessionId ?? ""))) {
      try {
        const { root } = await this.tab.send<{ root: CdpNode }>("DOM.getDocument", { depth: -1, pierce: true }, sid || undefined);
        const rootFrame = sid ? allowed.find((f) => (f.sessionId ?? "") === sid && !allowed.some((p) => p.key === f.parentKey && (p.sessionId ?? "") === sid))?.frameId : this.tab.mainFrameId;
        if (!rootFrame) continue;
        for (const [frameId, nodes] of closedShadowMasks(root, rootFrame)) {
          const f = allowed.find((x) => (x.sessionId ?? "") === sid && x.frameId === frameId);
          if (!f) continue; // a denied frame: already covered whole
          const chain = await chainOrCover(f);
          if (!chain) continue;
          for (const b of (await this.tab.pagelib(f.key, "rectsOf", [], undefined, nodes)).value as ({ x: number; y: number; w: number; h: number } | null)[]) if (b) boxes.push(translateBox(b, chain));
        }
      } catch {
        failed = true;
      } finally {
        // A full DOM.getDocument makes Chrome push every later DOM change of the page to the worker as an
        // event. A page that changes all the time then floods the debugger channel, and every other command
        // (motion drains, snapshots) queues behind the flood. Fetching the document again at depth 0 drops
        // those bindings; nothing here keeps a DOM nodeId (masks use backendNodeIds).
        await this.tab.send("DOM.getDocument", { depth: 0 }, sid || undefined).catch(() => {});
      }
    }
    for (const n of extraMain) {
      try {
        const b = ((await this.tab.pagelib(this.tab.mainKey(), "rectsOf", [], undefined, [n])).value as ({ x: number; y: number; w: number; h: number } | null)[])[0];
        if (b) boxes.push(b);
      } catch {
        /* not in the main frame, or gone; pagelib's own filled set still covers fields it marked */
      }
    }
    if (!viewport.w || !viewport.h) failed = true;
    return { boxes, viewport, failed };
  }

  /**
   * #173: call the motion recorder in the top frame's pagelib world (motionStart / motionDrain / motionStop).
   * Only on a tab the debugger is already attached to: motion never attaches it.
   */
  async motion(name: "motionStart" | "motionDrain" | "motionStop", args: unknown[] = []): Promise<unknown> {
    if (!this.tab.attached) throw new Error("not attached");
    this.tab.assertNoDialog();
    return this.tab.pagelibValue(this.tab.mainKey(), name, args);
  }

  /** Full-site replay: images and fonts by recorded URL, from the browser's cache through CDP. Never attaches. */
  async motionAssets(urls: string[]): Promise<{ url: string; mime: string; data: string }[]> {
    if (!this.tab.attached) throw new Error("not attached");
    const tab = this.tab;
    return cdpAssets({ mainFrameId: tab.mainFrameId, send: (method, params) => tab.send(method, params ?? {}) }, urls);
  }

  /** R3 amended: text of the main frame's (cross-origin) stylesheets by URL, through CDP. Never attaches. */
  async motionSheets(urls: string[]): Promise<Record<string, string>> {
    if (!this.tab.attached) throw new Error("not attached");
    const tab = this.tab;
    return cdpSheetTexts(
      {
        mainFrameId: tab.mainFrameId,
        send: (method, params) => tab.send(method, params ?? {}),
        listen: (fn) => {
          // A waiter that never matches: it only watches the main target's events.
          const w = { pred: (m: string, p: unknown, sid?: string) => (sid ? false : (fn(m, p), false)), resolve: () => {} };
          tab.waiters.add(w);
          return () => void tab.waiters.delete(w);
        },
      },
      urls,
    );
  }

  /** #207: how long captureViewport waits before it nudges the tab and asks again (tests shorten it). */
  captureNudgeMs = CAPTURE_NUDGE_MS;

  /**
   * #171: a PNG of the viewport for the recorder. It is masked in the worker before it goes anywhere.
   *
   * #207: on a loaded Linux box a capture of a tab that is not on screen now and then never answers. Past
   * captureNudgeMs the tab is nudged with focus emulation (switched on, or off and on again when the tab is
   * already woken): a visibility change Chrome answers with a new frame, without bringing the tab or its
   * window forward (D10). Then it asks again, and the first answer wins. A capture that answers in time
   * changes nothing the page can see.
   */
  async captureViewport(): Promise<string> {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    const r = await captureWithNudge(
      () => this.tab.guard(this.tab.send<{ data: string }>("Page.captureScreenshot", { format: "png", fromSurface: true })),
      () => this.nudgeFrame(),
      (ms) => sleep(ms) as Promise<void>,
      this.captureNudgeMs,
    );
    return r.data;
  }

  evaluator(): (expression: string) => Promise<unknown> {
    let ctx: number | undefined;
    const worldName = `tabagent-wait-${++waitWorldSeq}`;
    return async (expression: string) => {
      await this.tab.ensure();
      this.tab.assertNoDialog();
      if (ctx == null) {
        const w = await this.tab.send<{ executionContextId: number }>("Page.createIsolatedWorld", { frameId: this.tab.mainFrameId, worldName, grantUniveralAccess: false });
        ctx = w.executionContextId;
      }
      let r: any;
      try {
        r = await this.tab.send<any>("Runtime.evaluate", { expression, contextId: ctx, awaitPromise: true, returnByValue: true, replMode: true });
      } catch (e) {
        ctx = undefined; // the document went away with its world
        throw e;
      }
      if (r.exceptionDetails) throw taErr("BAD_REQUEST", `Evaluation failed: ${r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text}`, undefined, { pageText: true });
      return r.result?.value;
    };
  }
}
