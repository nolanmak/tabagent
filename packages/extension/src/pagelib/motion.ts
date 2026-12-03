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
//
// External stylesheets (R3 amended): a stylesheet <link>'s text is captured here, so replays are styled with no
// network. A same-origin sheet is read through the CSSOM (same-origin @imports inlined); a cross-origin one
// can't be, so its URL is reported by need() and the worker reads its text through CDP and hands it to the
// next drain(texts). Either way the text goes through captureSheet (url()s absolute against the sheet's URL,
// cleanCss) and is sent once per hash as a "c" event; the link node carries the hash (ss).
import { captureSheet, CHILDLESS_TAGS, cleanAttrs, cleanCss, cleanText, isSheetLink, MOTION_LIMITS, MOTION_MASK, motionPageUrl, PLACEHOLDER_TAGS, resourceUrl, type MotionEvent, type MotionRef, type MotionStopReason, type SNode } from "../../../protocol/src/motion";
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
  /** Sheet hashes (and skipped sheet URLs) already emitted since the last snapshot. */
  let sentSheets = new Set<string>();
  /** "c" events waiting for the next start/drain. */
  let sheetOut: MotionEvent[] = [];
  /** Stylesheet links whose text isn't known yet: not loaded, or cross-origin (cors: waiting for CDP). */
  const pending = new Map<Element, { tries: number; url: string; cors: boolean }>();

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
    pending.clear();
    sheetOut = [];
  }

  type SheetRead = { state: "ok"; text: string; url: string } | { state: "cors"; url: string } | { state: "wait" };

  /** A stylesheet link's text from the CSSOM: same-origin only (a cross-origin sheet's rules throw). */
  function readLink(el: Element): SheetRead {
    const sheet = (el as HTMLLinkElement).sheet as CSSStyleSheet | null | undefined;
    if (!sheet) return { state: "wait" };
    const url = String(sheet.href || (el as HTMLLinkElement).href || "");
    try {
      return { state: "ok", text: rulesText(sheet, 0), url };
    } catch {
      return { state: "cors", url };
    }
  }

  /** The text of a sheet's rules, same-origin @imports inlined (made absolute against their own URL). Throws when unreadable. */
  function rulesText(sheet: CSSStyleSheet, depth: number): string {
    let out = "";
    for (const r of Array.from(sheet.cssRules)) {
      const imp = r as CSSImportRule;
      if (depth < 4 && "styleSheet" in imp && imp.href) {
        try {
          const child = imp.styleSheet;
          if (!child) throw new Error("not loaded");
          const text = cleanCss(rulesText(child, depth + 1), child.href || imp.href, L.maxSheetBytes);
          const media = imp.media?.mediaText?.trim();
          out += media ? `@media ${media} {\n${text}\n}\n` : `${text}\n`;
        } catch {
          out += r.cssText + "\n"; // cross-origin or not loaded: the @import stays (per cleanCss/offlineCss)
        }
      } else out += r.cssText + "\n";
      if (out.length > L.maxSheetBytes) break; // over the cap: captureSheet skips it
    }
    return out;
  }

  /** Record a link's text: its hash (the "c" event queued once), or null when it was skipped for size. */
  function attachText(text: string, url: string): string | null {
    const r = captureSheet(text, url, L.maxSheetBytes);
    const clean = resourceUrl(url) ?? undefined;
    if ("skip" in r) {
      const key = `skip:${clean ?? ""}`;
      if (!sentSheets.has(key)) {
        sentSheets.add(key);
        sheetOut.push({ ts: now(), k: "c", skip: r.skip, ...(clean ? { url: clean } : {}) });
      }
      return null;
    }
    if (!sentSheets.has(r.hash)) {
      sentSheets.add(r.hash);
      sheetOut.push({ ts: now(), k: "c", hash: r.hash, css: r.css, ...(clean ? { url: clean } : {}) });
    }
    return r.hash;
  }

  /** A stylesheet link being serialized: its hash now, or pending until its sheet can be read. */
  function linkHash(el: Element): string | null {
    const st = readLink(el);
    if (st.state === "ok") {
      pending.delete(el);
      return attachText(st.text, st.url);
    }
    pending.set(el, { tries: 0, url: st.state === "cors" ? st.url : "", cors: st.state === "cors" });
    return null;
  }

  /** Retry pending links (loaded since, or text from CDP in `texts`): their late hashes, for m.ss. */
  function settlePending(texts: Record<string, string> | undefined): { id: number; hash: string }[] {
    const out: { id: number; hash: string }[] = [];
    for (const [el, p] of pending) {
      const id = ids.get(el);
      if (id == null || !el.isConnected || !isSheetLink(el.getAttribute("rel"))) {
        pending.delete(el);
        continue;
      }
      if (fresh.has(el)) continue;
      const st = readLink(el);
      let hash: string | null | undefined;
      if (st.state === "ok") hash = attachText(st.text, st.url);
      else if (st.state === "cors" && typeof texts?.[st.url] === "string") hash = attachText(texts[st.url], st.url);
      if (hash !== undefined) {
        pending.delete(el);
        if (hash) out.push({ id, hash });
        continue;
      }
      if (st.state === "cors") {
        p.cors = true;
        p.url = st.url;
      }
      if (++p.tries > L.sheetRetries) pending.delete(el);
    }
    return out;
  }

  function takeSheets(): MotionEvent[] {
    const out = sheetOut;
    sheetOut = [];
    return out;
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
        if (lower === "link" && !s.ns && isSheetLink(el.getAttribute("rel"))) {
          const h = linkHash(el);
          if (h) s.ss = h;
        }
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
    // A new snapshot stands alone: its sheets are sent again (the worker drops ones the recording already has).
    sentSheets = new Set();
    sheetOut = [];
    pending.clear();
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
        return [snap, ...takeSheets()];
      } catch (e) {
        stop(e instanceof TooBig ? "size" : "error");
        return stopEvent();
      }
    },

    /**
     * Everything that changed since the last drain, already masked. `texts`: stylesheet text by URL for the
     * cross-origin links need() asked for (read through CDP by the worker).
     */
    drain(texts?: Record<string, string>): MotionEvent[] {
      if (stopped) return stopEvent();
      if (!started) return [];
      try {
        const out = collect();
        const late = settlePending(texts && typeof texts === "object" ? texts : undefined);
        if (late.length) {
          const m = out.find((e): e is Extract<MotionEvent, { k: "m" }> => e.k === "m");
          if (m) m.ss = late;
          else out.unshift({ ts: now(), k: "m", ss: late });
        }
        return [...takeSheets(), ...out];
      } catch (e) {
        stop(e instanceof TooBig ? "size" : "error");
        return stopEvent();
      }
    },

    /** Cross-origin stylesheet URLs whose text the page can't read: the worker reads them through CDP. */
    need(): string[] {
      const urls = new Set<string>();
      for (const p of pending.values()) if (p.cors && p.url) urls.add(p.url);
      return [...urls];
    },

    /** Stylesheet links still waiting for their text (tests). */
    pendingSheets(): number {
      return pending.size;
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
      // A stylesheet link whose href/rel changed is sent again whole, with its new sheet's text.
      const relink = el.localName === "link" && (isSheetLink(el.getAttribute("rel")) || pending.has(el));
      if ((!was && sticky.has(el)) || relink) {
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
