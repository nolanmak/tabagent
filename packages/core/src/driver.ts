// The CDP driver: reads and drives one tab. Nothing outside cdp.ts / driver.ts calls
// chrome.debugger. Decisions live in the pure modules (snapshot, refs, autowait, frames,
// screenshotPlan, wait); this file wires them to CDP.
//
// This is the engine, and it is internal: it does what it is told. The package's public API
// (browser.ts) is the only thing it exports, and there every action asks the host's guard first.
import { TabAgentError } from "./errors";
import { autoWait, type Observation } from "./autowait";
import { captureWithNudge } from "./captureNudge";
import { CdpTab, sleep, type FrameInfo } from "./cdp";
import { REF_HINT, staleRef, taErr } from "./taErr";
import { ancestry, contentOffset, translate, translateBox, type Offset, type OwnerMetrics } from "./frames";
import { editCommand, keyDef, MOD_BITS, parseChord } from "./keys";
import type { RefTable, RefTarget } from "./refs";
import { marksInView, planCapture, type Metrics, type Target } from "./screenshotPlan";
import { render, type FrameTree, type RefSource, type RenderResult, type AXNode } from "./snapshot";
import { capMatches, FIND_LIMIT, toMatches, type FindMatch, type FindSpec } from "./wait";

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
  /** Tallest picture, in CSS px (default 16,000). */
  maxHeight?: number;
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

export function refSource(table: RefTable, tabId: number, loaderOf: (frameKey: string) => string): RefSource {
  return {
    peek: (frameKey, backendNodeId) => table.peek({ tabId, frameKey, backendNodeId, loaderId: loaderOf(frameKey) }),
    mint: (frameKey, backendNodeId) => table.mint({ tabId, frameKey, backendNodeId, loaderId: loaderOf(frameKey) }),
    nextNumber: () => table.peekNext(),
  };
}

/** What the driver asks of the extension it runs in. */
export interface DriverHost {
  /** The origin to name in a placeholder when a child frame must not be touched (D16), else null. */
  deniedFrame(frame: FrameInfo, frames: FrameInfo[]): Promise<string | null>;
  /** Whether to outline the element being acted on (D40). */
  showOverlay(): Promise<boolean>;
  /** Nodes whose value must render as •••• beyond password and card inputs. */
  masked?(tabId: number, backendNodeId: number, frameKey: string): boolean;
  /** Ask Chrome again when it leaves a capture unanswered, as it can for a tab that is not on screen (#207). */
  nudgeCaptures?: boolean;
  /** The tab is leaving, or has left, its document. */
  leftPage?(tabId: number): void;
}

// ===========================================================================
// CDP driver
// ===========================================================================
/** Resolves after the next animation frame plus a task (so rAF-queued DOM work has run), or after 500ms. */
const NEXT_FRAME = "new Promise((r) => { const t = setTimeout(r, 500); requestAnimationFrame(() => setTimeout(() => { clearTimeout(t); r(0); }, 0)); })";
export class CdpDriver {
  kind = "cdp" as const;
  tabId: number;
  private frameCache: { at: number; frames: FrameInfo[]; allowed: FrameInfo[] } | null = null;
  private offs: (() => void)[] = [];

  constructor(
    public tab: CdpTab,
    protected refs: RefTable,
    protected host: DriverHost,
    protected clock: { now(): number; sleep(ms: number): Promise<void> } = { now: () => Date.now(), sleep: (ms) => sleep(ms) as Promise<void> },
  ) {
    this.tabId = tab.tabId;
    // D24: a navigation clears every session's baseline for this tab.
    this.offs.push(tab.onNavigated?.(() => this.host.leftPage?.(this.tabId)) ?? (() => {}));
  }

  dispose() {
    this.offs.forEach((f) => f());
    this.offs = [];
  }

  private loaderOf = (frameKey: string) => this.tab.loaders.get(frameKey) ?? "";

  protected async frames(fresh = false): Promise<{ frames: FrameInfo[]; allowed: FrameInfo[] }> {
    if (!fresh && this.frameCache && this.clock.now() - this.frameCache.at < 300) return this.frameCache;
    const frames = await this.tab.frames();
    // main frame first
    const mk = this.tab.mainKey();
    frames.sort((a, b) => (a.key === mk ? -1 : b.key === mk ? 1 : 0));
    const denied = new Map<string, string>();
    for (const f of frames) {
      if (!f.parentKey) continue;
      const d = await this.host.deniedFrame(f, frames);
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
        if (this.host.masked) for (const n of r.nodes) if (n.backendDOMNodeId != null && this.host.masked(this.tabId, n.backendDOMNodeId, f.key)) sensitive.push(n.backendDOMNodeId);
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

  protected toRefs(frameKey: string, value: unknown, nodes: number[]) {
    const loaderId = this.loaderOf(frameKey);
    const refs = nodes.map((n) => (n > 0 ? this.refs.mint({ tabId: this.tabId, frameKey, backendNodeId: n, loaderId }) : null));
    return mapEls(value, refs);
  }

  async find(spec: FindSpec) {
    await this.tab.ensure();
    this.tab.assertNoDialog();
    await this.wake();
    const limit = spec.limit ?? FIND_LIMIT;
    const per: FindMatch[][] = [];
    const run = async (frameKey: string, self?: number) => {
      const r = await this.tab.pagelib(frameKey, "findNodes", [{ by: spec.by, value: spec.value, name: spec.name, limit }], self);
      const v = this.toRefs(frameKey, r.value, r.nodes) as { matches: Parameters<typeof toMatches>[0] };
      per.push(toMatches(v.matches));
    };
    if (spec.root !== undefined) {
      const t = await this.resolveRef(spec.root);
      await run(t.frameKey, t.backendNodeId);
    } else {
      const { allowed } = await this.frames(true);
      for (const f of allowed) {
        if (per.flat().length > limit) break;
        try {
          await run(f.key);
        } catch (e) {
          if (!f.parentKey) throw e instanceof TabAgentError ? e : taErr("BAD_REQUEST", `page.find failed: ${(e as Error).message}`);
        }
      }
    }
    return capMatches(per, limit);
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

  /** Every frame of the tab, and those the host lets it touch, as of now. */
  async listFrames() {
    await this.tab.ensure();
    const { frames, allowed } = await this.frames(true);
    return { frames, allowed };
  }

  /** The frames the last read covered. */
  framesRead(): FrameInfo[] {
    return this.frameCache?.allowed ?? [];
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
    return { ...translate(local, chain), local, target: t };
  }

  /** The last input sent. It is still running when a dialog made raceDialog return early. */
  inputDone: Promise<unknown> = Promise.resolve();

  /** Run input, but return early if it opens a JS dialog (which blocks the renderer, D28). */
  protected async raceDialog(p: Promise<unknown>): Promise<{ dialog?: DialogInfo }> {
    this.inputDone = p;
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
    return this.clickPoint(x, y, o);
  }

  /** Trusted mouse events at a point of the top-level viewport. */
  clickPoint(x: number, y: number, o: Pick<ClickOpts, "button" | "clickCount" | "modifiers"> = {}) {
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
  protected wokeSeq: number | null = null;
  async wake() {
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

  private async metrics(): Promise<Metrics> {
    const m = await this.tab.send<any>("Page.getLayoutMetrics", {});
    const vv = m.cssVisualViewport;
    const cs = m.cssContentSize ?? m.contentSize;
    return { viewport: { w: vv.clientWidth, h: vv.clientHeight, pageX: vv.pageX, pageY: vv.pageY }, content: { w: cs.width, h: cs.height } };
  }

  protected async boxOf(t: RefTarget, chain?: Offset[]) {
    const r = (await this.tab.pagelib(t.frameKey, "rectOf", [], t.backendNodeId)).value as { x: number; y: number; w: number; h: number };
    return translateBox(r, chain ?? (await this.offsetChain(t.frameKey)));
  }

  /** #207: make Chrome draw a new frame for a hidden tab. The tab stays woken afterwards (see wake). */
  protected async nudgeFrame() {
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
    const plan = planCapture(target, m, box, o.maxHeight);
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
      const shot = () => this.tab.guard(this.tab.send<{ data: string }>("Page.captureScreenshot", params));
      const r = this.host.nudgeCaptures ? await captureWithNudge(shot, () => this.nudgeFrame(), (ms) => sleep(ms) as Promise<void>) : await shot();
      return { mime: `image/${format}`, dataBase64: r.data, width: plan.width, height: plan.height, ...(plan.note ? { note: plan.note } : {}) };
    } finally {
      for (const f of allowed) await this.tab.pagelib(f.key, "hideOverlay", [false]).catch(() => {});
      if (marked) await this.tab.pagelib(this.tab.mainKey(), "clearOverlay", []).catch(() => {});
    }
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
    this.host.leftPage?.(this.tabId);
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
    this.host.leftPage?.(this.tabId);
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
    if (!(await this.host.showOverlay())) return;
    await this.call("showActivity", [""], { ref }).catch(() => {});
  }
}
