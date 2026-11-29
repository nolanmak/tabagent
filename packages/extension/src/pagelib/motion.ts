// #173 Motion recorder (docs/specs/session-replay.md RD3, RD6, OT3), our own code with no third-party
// recorder. It runs in pagelib's isolated world of a tab's top frame, only while that tab belongs to a
// session recording with motion on. The worker calls start() (a full snapshot) and then drain() every
// 250 ms, which returns the batched mutations, input values, scroll and viewport changes since the last
// drain. It only reads the page: a MutationObserver and a passive scroll listener in the isolated world,
// which page scripts can't see.
//
// Masking happens here, before anything leaves the tab (RD3): fields R1 masks in frames (isRecordMasked: password,
// card and one-time-code fields, secret-looking names, data-tabagent-mask, and every field TabAgent filled)
// never have their value recorded (MOTION_MASK instead), a masked element keeps only layout attributes and its
// text becomes MOTION_MASK, and a field that was masked once stays masked (a "show password" toggle can't
// reveal it). Hidden and file inputs never record a value. <script> content and inline handlers are dropped,
// script URLs removed, resource URLs lose their query string, frames/canvas/video become placeholders.
import { CHILDLESS_TAGS, cleanAttrs, cleanCss, cleanText, MOTION_LIMITS, MOTION_MASK, motionPageUrl, PLACEHOLDER_TAGS, type MotionEvent, type MotionRef, type MotionStopReason, type SNode } from "../../../protocol/src/motion";
import { isRecordMasked } from "./recordMask";

const SVG_NS = "http://www.w3.org/2000/svg";
const MATH_NS = "http://www.w3.org/1998/Math/MathML";

export interface MotionRecorderOpts {
  doc: Document;
  /** Fields TabAgent filled with a secret (pagelib/auth.ts isAuthMasked). */
  filled?: (el: Element) => boolean;
  now?: () => number;
  limits?: Partial<Record<keyof typeof MOTION_LIMITS, number>>;
}

class TooBig extends Error {}

export function createMotionRecorder(o: MotionRecorderOpts) {
  const doc = o.doc;
  const win = doc.defaultView;
  const now = o.now ?? (() => Date.now());
  const filled = o.filled ?? (() => false);
  const L = { ...MOTION_LIMITS, ...(o.limits ?? {}) };
  const ids = new WeakMap<Node, number>();
  let nextId = 1;
  /** Elements that were masked once: they stay masked. */
  const sticky = new WeakSet<Element>();
  /** Form controls in the recorded tree, and the state last sent for each. */
  const controls = new Set<Element>();
  const lastState = new WeakMap<Element, string>();
  let records: MutationRecord[] = [];
  const scrolled = new Set<Node>();
  let vw = win?.innerWidth ?? 0;
  let vh = win?.innerHeight ?? 0;
  let stopped: MotionStopReason | null = null;
  let stopSent = false;
  let started = false;
  let bucketAt = now();
  let bucketCount = 0;
  let hotSeconds = 0;
  /** Nodes given ids during the current serialization pass (skipped by the rest of that drain). */
  let fresh = new WeakSet<Node>();
  let nodeBudget = 0;

  const observer = new MutationObserver((rs) => {
    if (stopped) return;
    records.push(...rs);
    const t = now();
    if (t - bucketAt >= 1000) {
      hotSeconds = bucketCount > L.maxRecordsPerSecond ? hotSeconds + 1 : 0;
      bucketAt = t;
      bucketCount = 0;
    }
    bucketCount += rs.length;
    if (hotSeconds >= L.rateSeconds || records.length > L.maxPending) stop("rate");
  });
  const OBSERVE: MutationObserverInit = { childList: true, subtree: true, attributes: true, characterData: true };
  const onScroll = (e: Event) => {
    const t = e.target as Node | null;
    if (!t) return;
    scrolled.add(t === doc || t === doc.documentElement || t === doc.scrollingElement ? doc : t);
  };

  function stop(reason: MotionStopReason) {
    if (stopped) return;
    stopped = reason;
    observer.disconnect();
    doc.removeEventListener("scroll", onScroll, true);
    records = [];
    controls.clear();
    scrolled.clear();
  }

  function idOf(n: Node): number {
    let id = ids.get(n);
    if (id == null) {
      id = nextId++;
      ids.set(n, id);
      fresh.add(n);
    }
    return id;
  }

  function isMasked(el: Element): boolean {
    if (sticky.has(el)) return true;
    let m = false;
    try {
      m = isRecordMasked(el, filled);
    } catch {
      m = false;
    }
    if (m) sticky.add(el);
    return m;
  }

  function parentOf(n: Node): Node | null {
    return n.parentNode ?? ((n as ShadowRoot).host && n.nodeType === 11 ? (n as ShadowRoot).host : null);
  }

  /** Is `n` (or anything above it, through shadow hosts) masked? */
  function inMasked(n: Node | null): boolean {
    for (let c = n; c; c = parentOf(c)) if (c.nodeType === 1 && isMasked(c as Element)) return true;
    return false;
  }

  function controlState(el: Element, masked: boolean): Pick<SNode, "v" | "ch" | "si"> {
    const tag = el.localName;
    if (tag === "select") return masked ? {} : { si: (el as HTMLSelectElement).selectedIndex };
    if (tag === "textarea" || tag === "input") {
      const type = tag === "input" ? ((el as HTMLInputElement).type || "text").toLowerCase() : "textarea";
      if (type === "checkbox" || type === "radio") return { ch: !!(el as HTMLInputElement).checked };
      if (type === "hidden" || type === "file" || type === "image" || type === "submit" || type === "button" || type === "reset") return {};
      const value = String((el as HTMLInputElement).value ?? "");
      if (masked || type === "password") return { v: value ? MOTION_MASK : "" };
      return { v: value.slice(0, L.maxText) };
    }
    return {};
  }

  function serialize(n: Node, masked: boolean): SNode | null {
    if (++nodeBudget > L.maxNodes) throw new TooBig();
    switch (n.nodeType) {
      case 1: {
        const el = n as Element;
        const tag = el.localName;
        const id = idOf(el);
        const m = masked || isMasked(el);
        const s: SNode = { i: id, t: 1, n: tag };
        if (el.namespaceURI === SVG_NS) s.ns = "svg";
        else if (el.namespaceURI === MATH_NS) s.ns = "math";
        const a = cleanAttrs(tag, Array.from(el.attributes, (x) => [x.name, x.value] as [string, string]), doc.baseURI, { masked: m });
        if (Object.keys(a).length) s.a = a;
        const lower = tag.toLowerCase();
        if (PLACEHOLDER_TAGS.has(lower)) s.p = lower;
        if (lower === "input" || lower === "textarea" || lower === "select") {
          controls.add(el);
          const st = controlState(el, m);
          Object.assign(s, st);
          lastState.set(el, JSON.stringify(st));
        }
        if (!CHILDLESS_TAGS.has(lower)) {
          const kids: SNode[] = [];
          for (let c = el.firstChild; c; c = c.nextSibling) {
            const k = serialize(c, m);
            if (k) kids.push(k);
          }
          // CSS-in-JS often inserts rules through the CSSOM, leaving the <style> element empty.
          if (lower === "style" && !kids.length) {
            const css = sheetText(el as HTMLStyleElement);
            if (css) kids.push({ i: nextId++, t: 3, x: cleanCss(css, doc.baseURI) });
          }
          if (kids.length) s.c = kids;
          const sr = (el as HTMLElement).shadowRoot;
          if (sr) {
            const sh: SNode = { i: idOf(sr), t: 11, c: [] };
            for (let c = sr.firstChild; c; c = c.nextSibling) {
              const k = serialize(c, m);
              if (k) sh.c!.push(k);
            }
            s.sh = sh;
            try {
              observer.observe(sr, OBSERVE);
            } catch {
              /* detached */
            }
          }
        }
        if (el.scrollTop || el.scrollLeft) {
          s.sx = Math.round(el.scrollLeft);
          s.sy = Math.round(el.scrollTop);
        }
        return s;
      }
      case 3: {
        const p = n.parentNode as Element | null;
        return { i: idOf(n), t: 3, x: cleanText((n as Text).data, { masked, parentTag: p?.localName?.toLowerCase(), base: doc.baseURI }) };
      }
      case 4:
        return { i: idOf(n), t: 3, x: masked ? MOTION_MASK : "" };
      case 8:
        return { i: idOf(n), t: 8 };
      case 9: {
        const kids: SNode[] = [];
        for (let c = n.firstChild; c; c = c.nextSibling) {
          const k = serialize(c, false);
          if (k) kids.push(k);
        }
        return { i: idOf(n), t: 9, c: kids };
      }
      case 10:
        return { i: idOf(n), t: 10, n: (n as DocumentType).name };
      default:
        return null;
    }
  }

  function sheetText(el: HTMLStyleElement): string {
    try {
      const rules = el.sheet?.cssRules;
      if (!rules?.length) return "";
      let out = "";
      for (const r of Array.from(rules)) {
        out += r.cssText + "\n";
        if (out.length > L.maxText) break;
      }
      return out;
    } catch {
      return "";
    }
  }

  /** Forget a removed subtree's ids: if it comes back, it is serialized again (it may have changed while detached). */
  function forget(n: Node) {
    const stack = [n];
    while (stack.length) {
      const c = stack.pop()!;
      ids.delete(c);
      if (c.nodeType === 1) {
        controls.delete(c as Element);
        const sr = (c as HTMLElement).shadowRoot;
        if (sr) stack.push(sr);
      }
      for (let k = c.firstChild; k; k = k.nextSibling) stack.push(k);
    }
  }

  function depth(n: Node): number {
    let d = 0;
    for (let c: Node | null = n; c; c = parentOf(c)) d++;
    return d;
  }

  function connected(n: Node): boolean {
    return n === doc || n.isConnected;
  }

  function snapshot(): MotionEvent {
    fresh = new WeakSet();
    nodeBudget = 0;
    vw = win?.innerWidth ?? 0;
    vh = win?.innerHeight ?? 0;
    const tree = serialize(doc, false)!;
    return { ts: now(), k: "f", url: motionPageUrl(doc.URL), w: vw, h: vh, sx: Math.round(win?.scrollX ?? 0), sy: Math.round(win?.scrollY ?? 0), doc: tree };
  }

  function stopEvent(): MotionEvent[] {
    if (!stopped || stopSent) return [];
    stopSent = true;
    return [{ ts: now(), k: "x", reason: stopped }];
  }

  return {
    /** Start observing and return the full snapshot (or a stop event when the page is too big). */
    start(): MotionEvent[] {
      if (stopped) return stopEvent();
      try {
        const snap = snapshot();
        if (!started) {
          started = true;
          observer.observe(doc, OBSERVE);
          doc.addEventListener("scroll", onScroll, { capture: true, passive: true });
        }
        records = [];
        return [snap];
      } catch (e) {
        stop(e instanceof TooBig ? "size" : "error");
        return stopEvent();
      }
    },

    /** Everything that changed since the last drain, already masked. */
    drain(): MotionEvent[] {
      if (stopped) return stopEvent();
      if (!started) return [];
      try {
        return collect();
      } catch (e) {
        stop(e instanceof TooBig ? "size" : "error");
        return stopEvent();
      }
    },

    stop(reason: MotionStopReason = "error") {
      stop(reason);
    },

    get stopped() {
      return stopped;
    },
  };

  function collect(): MotionEvent[] {
    fresh = new WeakSet();
    nodeBudget = 0;
    const rs = records.concat(observer.takeRecords());
    records = [];
    const out: MotionEvent[] = [];
    const ts = now();
    const parents = new Set<Node>();
    const attrs = new Set<Element>();
    const texts = new Set<Node>();
    for (const r of rs) {
      if (r.type === "childList") {
        parents.add(r.target);
        r.removedNodes.forEach((n) => forget(n));
      } else if (r.type === "attributes") attrs.add(r.target as Element);
      else if (r.type === "characterData") texts.add(r.target);
    }
    const m: Extract<MotionEvent, { k: "m" }> = { ts, k: "m" };
    // Attributes first: an element that just became masked is re-serialized whole through its parent.
    const attrOut: { id: number; a: Record<string, string> }[] = [];
    for (const el of attrs) {
      const id = ids.get(el);
      if (id == null || !el.isConnected) continue;
      const was = sticky.has(el);
      const masked = inMasked(el);
      if (!was && sticky.has(el)) {
        forget(el);
        const p = parentOf(el);
        if (p) parents.add(p);
        continue;
      }
      attrOut.push({ id, a: cleanAttrs(el.localName, Array.from(el.attributes, (x) => [x.name, x.value] as [string, string]), doc.baseURI, { masked }) });
    }
    const childOut: { p: number; c: MotionRef[] }[] = [];
    const order = [...parents].filter((p) => ids.has(p) && connected(p)).sort((a, b) => depth(a) - depth(b));
    for (const p of order) {
      if (fresh.has(p) || !ids.has(p)) continue;
      if (p.nodeType === 1 && CHILDLESS_TAGS.has((p as Element).localName.toLowerCase())) {
        // <style> text lives in children too, but <script>/<textarea>/<noscript> content is never recorded.
        continue;
      }
      const masked = inMasked(p);
      const refs: MotionRef[] = [];
      for (let c = p.firstChild; c; c = c.nextSibling) {
        const known = ids.get(c);
        if (known != null && !fresh.has(c)) refs.push(known);
        else {
          const s = serialize(c, masked);
          if (s) refs.push(s);
        }
      }
      childOut.push({ p: ids.get(p)!, c: refs });
    }
    const textOut: { id: number; v: string }[] = [];
    for (const t of texts) {
      const id = ids.get(t);
      if (id == null || fresh.has(t) || !t.isConnected) continue;
      const p = t.parentNode as Element | null;
      const ptag = p?.localName?.toLowerCase();
      if (ptag && CHILDLESS_TAGS.has(ptag)) continue;
      textOut.push({ id, v: cleanText((t as CharacterData).data, { masked: inMasked(p), parentTag: ptag, base: doc.baseURI }) });
    }
    // Ids of nodes inside a forgotten (re-serialized) subtree were dropped before these lists were made.
    if (attrOut.length) m.a = attrOut;
    if (childOut.length) m.c = childOut;
    if (textOut.length) m.x = textOut;
    if (m.a || m.c || m.x) out.push(m);
    // Input values: read now, so a programmatic value change is seen too.
    for (const el of controls) {
      if (!el.isConnected) {
        controls.delete(el);
        continue;
      }
      const id = ids.get(el);
      if (id == null || fresh.has(el)) continue;
      const st = controlState(el, inMasked(el));
      const key = JSON.stringify(st);
      if (key === lastState.get(el)) continue;
      lastState.set(el, key);
      out.push({ ts, k: "i", id, ...st });
    }
    for (const n of scrolled) {
      const id = ids.get(n);
      if (id == null || fresh.has(n)) continue;
      if (n === doc) out.push({ ts, k: "s", id, x: Math.round(win?.scrollX ?? 0), y: Math.round(win?.scrollY ?? 0) });
      else if (n.nodeType === 1 && (n as Element).isConnected) out.push({ ts, k: "s", id, x: Math.round((n as Element).scrollLeft), y: Math.round((n as Element).scrollTop) });
    }
    scrolled.clear();
    const w = win?.innerWidth ?? 0;
    const h = win?.innerHeight ?? 0;
    if (w !== vw || h !== vh) {
      vw = w;
      vh = h;
      out.push({ ts, k: "v", w, h });
    }
    return out;
  }
}

export type MotionRecorder = ReturnType<typeof createMotionRecorder>;
