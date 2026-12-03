// D26 Driver interface + the CDP driver. Tool handlers talk only to a Driver;
// nothing outside cdp.ts / driver.ts calls chrome.debugger. Decisions live in
// the pure modules (snapshot, refs, autowait, frames, screenshot-plan, wait);
// this file wires them to CDP.
import { REF_HINT, TabAgentError } from "@tabagent/protocol";
import { autoWait, type Observation } from "./autowait";
import { CdpTab, getCdpTab, sleep, type FrameInfo } from "./cdp";
import { staleRef, taErr } from "./errors";
import { ancestry, contentOffset, translate, translateBox, splitKey, type Offset, type OwnerMetrics } from "./frames";
import { editCommand, keyDef, MOD_BITS, parseChord } from "./keys";
import { LiteDriver } from "./lite-driver";
import { effectivePolicy } from "./permissions";
import { baselines, refTable } from "./refstore";
import type { RefTable, RefTarget } from "./refs";
import { marksInView, planCapture, type Metrics, type Target } from "./screenshot-plan";
import { closedShadowMasks, type CdpNode } from "../pagelib/recordMask";
import { cdpAssets, cdpSheetTexts } from "./motion";
import { CAPTURE_NUDGE_MS, captureWithNudge } from "../pure/recording";
import { getSettings, liteForUrl } from "./settings";
import { render, type FrameTree, type RefSource, type RenderResult, type AXNode } from "./snapshot";
import { capMatches, toMatches, type FindMatch, type FindSpec } from "./wait";

export interface SnapshotOpts {
  mode?: "interactive" | "full";
  root?: string;
  maxTokens?: number;
  collapse?: boolean;
}

export interface ClickOpts {
  button?: "left" | "right" | "middle";
  clickCount?: number;
  modifiers?: string[];
  timeout?: number;
}

export interface ScreenshotOpts {
  target?: Target;
  ref?: string;
  format?: "png" | "jpeg";
  quality?: number;
  marks?: boolean;
}

export interface Screenshot {
  mime: string;
  dataBase64: string;
  width: number;
  height: number;
  note?: string;
}

export interface DialogInfo {
  type: string;
  message: string;
  defaultPrompt?: string;
}

export interface FrameCall {
  frameKey: string;
  url: string;
  isMain: boolean;
  value: any;
}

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
let waitWorldSeq = 0;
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

/** Replace `{el: i}` (and `submit: i`) in pagelib results with refs. */
export function mapEls(v: unknown, refs: (string | null)[]): unknown {
  if (Array.isArray(v)) return v.map((x) => mapEls(x, refs));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (k === "el" && typeof x === "number") o.ref = refs[x] ?? null;
      else if (k === "submit" && typeof x === "number") o.submitRef = refs[x] ?? null;
      else o[k] = mapEls(x, refs);
    }
    return o;
  }
  return v;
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

export function refSource(table: RefTable, tabId: number, loaderOf: (frameKey: string) => string): RefSource {
  return {
    peek: (frameKey, backendNodeId) => table.peek({ tabId, frameKey, backendNodeId, loaderId: loaderOf(frameKey) }),
    mint: (frameKey, backendNodeId) => table.mint({ tabId, frameKey, backendNodeId, loaderId: loaderOf(frameKey) }),
    nextNumber: () => table.peekNext(),
  };
}

// ===========================================================================
// CDP driver
// ===========================================================================
/** Resolves after the next animation frame plus a task (so rAF-queued DOM work has run), or after 500ms. */
const NEXT_FRAME = "new Promise((r) => { const t = setTimeout(r, 500); requestAnimationFrame(() => setTimeout(() => { clearTimeout(t); r(0); }, 0)); })";
export class CdpDriver implements Driver {
  kind = "cdp" as const;
  tabId: number;
  private frameCache: { at: number; frames: FrameInfo[]; allowed: FrameInfo[] } | null = null;
  private offs: (() => void)[] = [];

  constructor(
    public tab: CdpTab,
    private refs: RefTable,
    private clock: { now(): number; sleep(ms: number): Promise<void> } = { now: () => Date.now(), sleep: (ms) => sleep(ms) as Promise<void> },
  ) {
    this.tabId = tab.tabId;
    // D24: a navigation clears every session's baseline for this tab.
    this.offs.push(tab.onNavigated?.(() => baselines.clearTab(this.tabId)) ?? (() => {}));
  }

  dispose() {
    this.offs.forEach((f) => f());
    this.offs = [];
  }

  private loaderOf = (frameKey: string) => this.tab.loaders.get(frameKey) ?? "";

  private async frames(fresh = false): Promise<{ frames: FrameInfo[]; allowed: FrameInfo[] }> {
    if (!fresh && this.frameCache && this.clock.now() - this.frameCache.at < 300) return this.frameCache;
    const frames = await this.tab.frames();
    // main frame first
    const mk = this.tab.mainKey();
    frames.sort((a, b) => (a.key === mk ? -1 : b.key === mk ? 1 : 0));
    const denied = new Map<string, string>();
    for (const f of frames) {
      if (!f.parentKey) continue;
      const d = await deniedOrigin(f.url);
      if (d) denied.set(f.key, d);
    }
    const blocked = (f: FrameInfo): boolean => denied.has(f.key) || (!!f.parentKey && frames.some((p) => p.key === f.parentKey && blocked(p)));
    const allowed = frames.filter((f) => !blocked(f));
    this.frameCache = { at: this.clock.now(), frames, allowed };
    (this.frameCache as unknown as { denied: Map<string, string> }).denied = denied;
    return this.frameCache;
  }

  async resolveRef(ref: string): Promise<RefTarget> {
    await this.tab.ensure();
    try {
      return this.refs.resolve(ref, this.tabId, (fk) => this.tab.loaders.get(fk));
    } catch (e) {
      // The frame may simply not be in our loader map yet (late OOPIF): refresh once.
      const t = this.refs.get(ref);
      if (t && t.tabId === this.tabId && !this.tab.loaders.has(t.frameKey)) {
        await this.frames(true);
        return this.refs.resolve(ref, this.tabId, (fk) => this.tab.loaders.get(fk));
      }
      throw e;
    }
  }

  async snapshot(o: SnapshotOpts): Promise<RenderResult> {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    await this.wake();
    const { frames } = await this.frames(true);
    const denied = (this.frameCache as unknown as { denied: Map<string, string> }).denied;
    const trees: FrameTree[] = [];
    let total = 0;
    for (const f of frames) {
      if (denied.has(f.key)) {
        trees.push({ key: f.key, nodes: [], ownerBackendNodeId: f.ownerBackendNodeId, ownerFrameKey: f.parentKey, denied: denied.get(f.key) });
        continue;
      }
      if (f.parentKey && !this.frameCache!.allowed.includes(f)) continue;
      try {
        const r = await this.tab.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", { frameId: f.frameId }, f.sessionId);
        let sensitive: number[] = [];
        try {
          sensitive = (await this.tab.pagelib(f.key, "sensitiveInputs", [])).nodes.filter((n) => n > 0);
        } catch {
          /* frame busy: values still masked by the bullet heuristic */
        }
        total += r.nodes.length;
        if (maskHooks.length) for (const n of r.nodes) if (n.backendDOMNodeId != null && maskedByHook(this.tabId, n.backendDOMNodeId, f.key)) sensitive.push(n.backendDOMNodeId);
        trees.push({ key: f.key, nodes: r.nodes, ownerBackendNodeId: f.ownerBackendNodeId, ownerFrameKey: f.parentKey, sensitive });
      } catch (e) {
        if (!f.parentKey) throw taErr("INTERNAL", `Could not read the accessibility tree: ${(e as Error).message}`);
      }
    }
    let root: { frameKey: string; backendNodeId: number } | undefined;
    if (o.root !== undefined) {
      const t = await this.resolveRef(o.root);
      root = { frameKey: t.frameKey, backendNodeId: t.backendNodeId };
    }
    await this.refs.reserve(total + 1);
    return render(trees, { mode: o.mode, maxTokens: o.maxTokens, root, collapse: o.collapse, refs: refSource(this.refs, this.tabId, this.loaderOf) });
  }

  private toRefs(frameKey: string, value: unknown, nodes: number[]) {
    const loaderId = this.loaderOf(frameKey);
    const refs = nodes.map((n) => (n > 0 ? this.refs.mint({ tabId: this.tabId, frameKey, backendNodeId: n, loaderId }) : null));
    return mapEls(value, refs);
  }

  async find(spec: FindSpec) {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    await this.wake();
    const per: FindMatch[][] = [];
    const run = async (frameKey: string, self?: number) => {
      const r = await this.tab.pagelib(frameKey, "findNodes", [{ by: spec.by, value: spec.value, name: spec.name, limit: 20 }], self);
      const v = this.toRefs(frameKey, r.value, r.nodes) as { matches: Parameters<typeof toMatches>[0] };
      per.push(toMatches(v.matches));
    };
    if (spec.root !== undefined) {
      const t = await this.resolveRef(spec.root);
      await run(t.frameKey, t.backendNodeId);
    } else {
      const { allowed } = await this.frames(true);
      for (const f of allowed) {
        if (per.flat().length > 20) break;
        try {
          await run(f.key);
        } catch (e) {
          if (!f.parentKey) throw e instanceof TabAgentError ? e : taErr("BAD_REQUEST", `page.find failed: ${(e as Error).message}`);
        }
      }
    }
    return capMatches(per);
  }

  async call(fn: string, args: unknown[], o: { ref?: string; frameKey?: string } = {}) {
    await this.tab.ensure();
    let frameKey = o.frameKey ?? this.tab.mainKey();
    let self: number | undefined;
    if (o.ref !== undefined) {
      const t = await this.resolveRef(o.ref);
      frameKey = t.frameKey;
      self = t.backendNodeId;
    }
    const r = await this.tab.pagelib(frameKey, fn, args, self);
    return this.toRefs(frameKey, r.value, r.nodes);
  }

  async callAllFrames(fn: string, args: unknown[]): Promise<FrameCall[]> {
    await this.tab.ensure();
    const { allowed } = await this.frames();
    const out: FrameCall[] = [];
    for (const f of allowed) {
      try {
        const r = await this.tab.pagelib(f.key, fn, args);
        out.push({ frameKey: f.key, url: f.url, isMain: !f.parentKey, value: this.toRefs(f.key, r.value, r.nodes) });
      } catch (e) {
        if (!f.parentKey) throw e;
      }
    }
    return out;
  }

  /** Offsets from a frame's viewport to the top-level viewport, innermost first (#19). */
  async offsetChain(frameKey: string): Promise<Offset[]> {
    const { frames } = await this.frames();
    const chain: Offset[] = [];
    for (const k of ancestry(frames, frameKey)) {
      const f = frames.find((x) => x.key === k)!;
      if (f.ownerBackendNodeId == null || !f.parentKey) continue;
      const m = (await this.tab.pagelib(f.parentKey, "ownerMetrics", [], f.ownerBackendNodeId)).value as OwnerMetrics;
      chain.push(contentOffset(m));
    }
    return chain;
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

  /** Auto-wait (#7) then return the top-level viewport point to act on. */
  async actionPoint(ref: string, opts: { timeout?: number; needEditable?: boolean } = {}) {
    const t = await this.resolveRef(ref);
    await this.wake();
    const local = await this.tab.guard(
      autoWait(
        ref,
        {
          now: () => this.clock.now(),
          sleep: (ms) => this.clock.sleep(ms),
          check: () => {
            this.tab.assertNoDialog();
            if (this.tab.userDetached) throw this.tab.detachedError();
          },
          observe: async (scroll) => {
            try {
              return (await this.tab.pagelib(t.frameKey, "observe", [{ scroll }], t.backendNodeId)).value as Observation;
            } catch (e) {
              if (e instanceof TabAgentError && (e.code as string) === "REF_STALE") throw staleRef(ref, "the element is no longer in the page");
              throw e;
            }
          },
        },
        { timeout: opts.timeout, needEditable: opts.needEditable },
      ),
    );
    const chain = await this.offsetChain(t.frameKey);
    return { ...translate(local, chain), target: t };
  }

  /** Run input, but return early if it opens a JS dialog (which blocks the renderer, D28). */
  private async raceDialog(p: Promise<unknown>): Promise<{ dialog?: DialogInfo }> {
    const dlg = this.tab.waitEvent((m) => m === "Page.javascriptDialogOpening", 30000);
    const r = await this.tab.guard(Promise.race([p.then(() => "done" as const), dlg.then((d) => (d ? ("dialog" as const) : ("done" as const)))]));
    if (r === "dialog") {
      p.catch(() => {});
      await this.clock.sleep(50);
      return { dialog: this.dialog() ?? undefined };
    }
    const d = this.dialog();
    return d ? { dialog: d } : {};
  }

  private modBits(mods: string[] = []) {
    return mods.reduce((a, m) => a | (MOD_BITS[m] ?? 0), 0);
  }

  async click(ref: string, o: ClickOpts = {}) {
    const { x, y } = await this.actionPoint(ref, { timeout: o.timeout });
    await this.wake();
    await this.overlay(ref);
    const button = o.button ?? "left";
    const clickCount = o.clickCount ?? 1;
    const modifiers = this.modBits(o.modifiers);
    const buttons = button === "left" ? 1 : button === "right" ? 2 : 4;
    const seq = (async () => {
      await this.tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
      for (let i = 1; i <= clickCount; i++) {
        await this.tab.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, clickCount: i, modifiers });
        await this.tab.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: i, modifiers });
      }
    })();
    return this.raceDialog(seq);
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

  async hover(ref: string, timeout?: number) {
    const { x, y } = await this.actionPoint(ref, { timeout });
    await this.wake();
    await this.tab.guard(this.tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }));
  }

  async focus(ref: string, end = true) {
    await this.call("focus", [{ end }], { ref });
  }

  async prepareInput(ref: string, timeout?: number) {
    await this.actionPoint(ref, { timeout, needEditable: true });
  }

  private async keyEvent(def: ReturnType<typeof keyDef>, mods: string[], commands?: string[]) {
    const modifiers = this.modBits(def.shift && !mods.includes("Shift") ? [...mods, "Shift"] : mods);
    const hasText = def.text && !mods.some((m) => m === "Control" || m === "Meta" || m === "Alt");
    const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, nativeVirtualKeyCode: def.keyCode, modifiers, location: def.location ?? 0 };
    await this.tab.send("Input.dispatchKeyEvent", { type: hasText ? "keyDown" : "rawKeyDown", ...base, ...(hasText ? { text: def.text, unmodifiedText: def.text } : {}), ...(commands ? { commands } : {}) });
    await this.tab.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }

  async press(chord: string) {
    let parsed: { mods: string[]; key: string };
    let def: ReturnType<typeof keyDef>;
    try {
      parsed = parseChord(chord);
      def = keyDef(parsed.key);
    } catch (e) {
      throw taErr("BAD_REQUEST", (e as Error).message, "Examples: Enter, Tab, Escape, ArrowDown, Control+a, Meta+Shift+k");
    }
    await this.tab.ensure();
    this.tab.assertNoDialog();
    const seq = (async () => {
      await this.wake();
      const held: string[] = [];
      for (const m of parsed.mods) {
        held.push(m);
        const md = keyDef(m);
        await this.tab.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: md.key, code: md.code, windowsVirtualKeyCode: md.keyCode, modifiers: this.modBits(held), location: 1 });
      }
      await this.keyEvent(def, parsed.mods, editCommand(parsed.mods, parsed.key));
      for (const m of [...parsed.mods].reverse()) {
        held.pop();
        const md = keyDef(m);
        await this.tab.send("Input.dispatchKeyEvent", { type: "keyUp", key: md.key, code: md.code, windowsVirtualKeyCode: md.keyCode, modifiers: this.modBits(held), location: 1 });
      }
    })();
    return this.raceDialog(seq);
  }

  /** #7: act.type inserts text at the focused element with CDP Input.insertText; newlines press Enter. */
  async typeText(text: string) {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    const seq = (async () => {
      await this.wake();
      const parts = text.split("\n");
      for (let i = 0; i < parts.length; i++) {
        if (parts[i]) await this.tab.send("Input.insertText", { text: parts[i] });
        if (i < parts.length - 1) await this.keyEvent(keyDef("Enter"), []);
      }
    })();
    return this.raceDialog(seq);
  }

  /**
   * Background tabs in headless Chromium never produce frames, and input that
   * needs a frame ack (keys, insertText) waits forever. In headful Chrome a
   * background tab is hidden and CDP mouse events sent to it are dropped while
   * dispatchMouseEvent still resolves (nolanmak/Jarvis#2522). Focus emulation
   * makes the page visible and focused without bringing the tab to the front
   * (D10). It belongs to the debugger session, so it is re-sent after a re-attach.
   *
   * Reads wake the tab too (nolanmak/Jarvis#2524): a hidden page runs no
   * requestAnimationFrame callbacks, and React 19's streaming SSR reveals
   * completed Suspense boundaries from one, so a page loaded in the background
   * keeps its real content in <div hidden id="S:0"> until a frame runs. After
   * waking, wait (bounded) for one frame so that pending work lands first.
   */
  private wokeSeq: number | null = null;
  private async wake() {
    const seq = this.tab.attachSeq ?? 0;
    if (this.wokeSeq === seq) return;
    this.wokeSeq = seq;
    await this.tab.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    // Not evalMain: that grants a user gesture, which a read must never hand the page.
    await this.tab.send("Runtime.evaluate", { expression: NEXT_FRAME, awaitPromise: true, returnByValue: true }).catch(() => {});
  }

  /** #7: act.fill clears, then sets through the native value setter and fires input + change. */
  async fill(ref: string, value: string, timeout?: number) {
    await this.actionPoint(ref, { timeout, needEditable: true });
    await this.overlay(ref);
    await this.call("setValue", [value], { ref });
  }

  async scroll(ref: string | undefined, dx: number, dy: number) {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    await this.wake();
    if (ref && !dx && !dy) return this.call("scrollIntoView", [], { ref });
    if (ref) {
      await this.call("scrollBy", [dx, dy], { ref });
    } else {
      await this.tab.evalMain(`window.scrollBy({left: ${Number(dx) || 0}, top: ${Number(dy) || 0}, behavior: "instant"}); 0`);
    }
    return (await this.tab.evalMain("({scrollX, scrollY})")) as unknown;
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

  private async metrics(): Promise<Metrics> {
    const m = await this.tab.send<any>("Page.getLayoutMetrics", {});
    const vv = m.cssVisualViewport;
    const cs = m.cssContentSize ?? m.contentSize;
    return { viewport: { w: vv.clientWidth, h: vv.clientHeight, pageX: vv.pageX, pageY: vv.pageY }, content: { w: cs.width, h: cs.height } };
  }

  private async boxOf(t: RefTarget, chain?: Offset[]) {
    const r = (await this.tab.pagelib(t.frameKey, "rectOf", [], t.backendNodeId)).value as { x: number; y: number; w: number; h: number };
    return translateBox(r, chain ?? (await this.offsetChain(t.frameKey)));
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

  /** #207: make Chrome draw a new frame for a hidden tab. The tab stays woken afterwards (see wake). */
  private async nudgeFrame() {
    const seq = this.tab.attachSeq ?? 0;
    if (this.wokeSeq === seq) await this.tab.send("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
    await this.tab.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    this.wokeSeq = seq;
  }

  /** #8: D30 result; overlay hidden during capture (D40); marks label only refs from the shared table. */
  async screenshot(o: ScreenshotOpts): Promise<Screenshot> {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    const target: Target = o.target ?? (o.ref !== undefined ? "ref" : "viewport");
    const format = o.format ?? "png";
    let box: { x: number; y: number; w: number; h: number } | undefined;
    if (target === "ref") {
      if (o.ref === undefined) throw taErr("BAD_REQUEST", "target=ref needs ref", REF_HINT);
      const t = await this.resolveRef(o.ref);
      await this.call("scrollIntoView", [], { ref: o.ref });
      box = await this.boxOf(t);
    }
    const m = await this.metrics();
    const plan = planCapture(target, m, box);
    const { allowed } = await this.frames();
    let marked = false;
    if (o.marks) {
      const snap = await this.snapshot({ mode: "interactive", maxTokens: 1_000_000, collapse: false });
      const byFrame = new Map<string, { ref: string; backendNodeId: number }[]>();
      for (const s of snap.shown) if (s.interactive) byFrame.set(s.frameKey, [...(byFrame.get(s.frameKey) ?? []), s]);
      const entries: { ref: string; box: { x: number; y: number; w: number; h: number } | null }[] = [];
      for (const [fk, list] of byFrame) {
        try {
          const chain = await this.offsetChain(fk);
          const r = await this.tab.pagelib(fk, "rectsOf", [], undefined, list.map((l) => l.backendNodeId));
          (r.value as ({ x: number; y: number; w: number; h: number } | null)[]).forEach((b, i) => entries.push({ ref: list[i].ref, box: b ? translateBox(b, chain) : null }));
        } catch {
          /* frame went away */
        }
      }
      await this.tab.pagelib(this.tab.mainKey(), "drawMarks", [marksInView(entries, m.viewport)]);
      marked = true;
    }
    for (const f of allowed) await this.tab.pagelib(f.key, "hideOverlay", [true]).catch(() => {});
    try {
      const params: Record<string, unknown> = { format, fromSurface: true, captureBeyondViewport: plan.captureBeyondViewport, ...(format === "jpeg" ? { quality: o.quality ?? 80 } : {}), ...(plan.clip ? { clip: plan.clip } : {}) };
      const r = await this.tab.guard(this.tab.send<{ data: string }>("Page.captureScreenshot", params));
      return { mime: `image/${format}`, dataBase64: r.data, width: plan.width, height: plan.height, ...(plan.note ? { note: plan.note } : {}) };
    } finally {
      for (const f of allowed) await this.tab.pagelib(f.key, "hideOverlay", [false]).catch(() => {});
      if (marked) await this.tab.pagelib(this.tab.mainKey(), "clearOverlay", []).catch(() => {});
    }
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

  navEpoch() {
    return this.tab.navEpoch;
  }

  async currentUrl() {
    if (this.tab.attached && this.tab.url) return this.tab.url;
    return (await chrome.tabs.get(this.tabId)).url ?? "";
  }

  private async waitLifecycle(loaderId: string | undefined, names: string[], timeout: number): Promise<boolean> {
    const mf = this.tab.mainFrameId;
    const match = (e: { frameId: string; loaderId: string; name: string; sessionId?: string }) => !e.sessionId && e.frameId === mf && names.includes(e.name) && (!loaderId || e.loaderId === loaderId);
    if (this.tab.lifecycle.some(match)) return true;
    const ev = await this.tab.waitEvent((m, p, sid) => m === "Page.lifecycleEvent" && match({ ...p, sessionId: sid }), timeout);
    return !!ev;
  }

  async navigate(url: string, waitUntil: string, timeout: number) {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    baselines.clearTab(this.tabId);
    const r = await this.tab.guard(this.tab.send<any>("Page.navigate", { url, transitionType: "typed" }));
    if (r.errorText && r.errorText !== "net::ERR_ABORTED") throw taErr("BAD_REQUEST", `Navigation failed: ${r.errorText}`);
    let warning: string | undefined;
    if (r.loaderId && waitUntil !== "none") {
      const names = waitUntil === "domcontentloaded" ? ["DOMContentLoaded", "load"] : ["load"];
      const ok = await this.tab.guard(this.waitLifecycle(r.loaderId, names, timeout));
      if (!ok) warning = `Timed out after ${timeout}ms waiting for ${waitUntil}; the page may still be loading.`;
      else if (waitUntil === "networkidle") {
        if (!(await this.tab.networkIdle(500, timeout))) warning = "Network did not go idle before timeout.";
      }
    }
    await this.clock.sleep(50);
    return { url: await this.currentUrl(), ...(warning ? { warning } : {}) };
  }

  async history(action: "back" | "forward" | "reload", timeout: number) {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    baselines.clearTab(this.tabId);
    const before = this.tab.navEpoch;
    if (action === "reload") await this.tab.send("Page.reload", {});
    else {
      const h = await this.tab.send<any>("Page.getNavigationHistory", {});
      const idx = h.currentIndex + (action === "back" ? -1 : 1);
      const entry = h.entries[idx];
      if (!entry) throw taErr("BAD_REQUEST", `No ${action} history entry`);
      await this.tab.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    }
    await this.settle(before, timeout);
  }

  async waitLoad(timeout: number) {
    const end = this.clock.now() + timeout;
    while (this.clock.now() < end) {
      try {
        const rs = await this.tab.evalMain("document.readyState");
        if (rs === "complete") return true;
      } catch (e) {
        if (e instanceof TabAgentError && ["DIALOG_OPEN", "DEBUGGER_DETACHED"].includes(e.code as string)) throw e;
      }
      await this.clock.sleep(100);
    }
    return false;
  }

  networkIdle(quiet: number, timeout: number) {
    return this.tab.networkIdle(quiet, timeout);
  }

  async quiet() {
    await this.tab.pagelib(this.tab.mainKey(), "quietDom", [100, 1000]).catch(() => {});
  }

  /** After an action: wait for any navigation it triggered, then a short network quiet period. */
  async settle(beforeEpoch: number, timeout = 5000) {
    await this.clock.sleep(120);
    if (this.tab.dialog) return;
    if (this.tab.navEpoch !== beforeEpoch) {
      const end = this.clock.now() + timeout;
      while (this.clock.now() < end) {
        const mf = this.tab.mainFrameId;
        const lastStart = [...this.tab.lifecycle].reverse().find((e) => !e.sessionId && e.frameId === mf && e.name === "init");
        if (lastStart && this.tab.lifecycle.some((e) => !e.sessionId && e.loaderId === lastStart.loaderId && e.name === "load")) break;
        if (this.tab.dialog) return;
        await this.clock.sleep(50);
      }
    }
    await this.tab.networkIdle(300, 1500);
  }

  dialog(): DialogInfo | null {
    const d = this.tab.dialog;
    return d ? { type: d.type, message: d.message, ...(d.defaultPrompt !== undefined ? { defaultPrompt: d.defaultPrompt } : {}) } : null;
  }

  handleDialog(accept: boolean, promptText?: string) {
    return this.tab.handleDialog(accept, promptText);
  }

  private async overlay(ref: string) {
    const s = await getSettings();
    if (!s.showOverlay) return;
    await this.call("showActivity", [""], { ref }).catch(() => {});
  }
}
