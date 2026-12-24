// A chrome.debugger over the test's own happy-dom document: enough CDP for createBrowser() to read and act,
// with every command that could reach a page recorded. Mouse and key input arrive as trusted DOM events.
import { installChrome } from "../../extension/test/fakes/chrome";
import { NEEDS_ELEMENT, pageApi } from "../src/page/api";
import { installPage } from "../src/page/index";

const trusted = (el: Element, type: string, init: object = {}) => {
  const C = type.startsWith("key") ? KeyboardEvent : MouseEvent;
  const e = new C(type, { bubbles: true, cancelable: true, composed: true, ...init } as never);
  Object.defineProperty(e, "isTrusted", { value: true });
  return el.dispatchEvent(e);
};

/** Page functions that only look, and that the guard's own question needs. */
const ASKING = new Set(["here", "gateCheck"]);

export function installFake() {
  const fake = installChrome();
  const event = () => {
    const ls = new Set<(...a: any[]) => void>();
    return { addListener: (f: any) => void ls.add(f), removeListener: (f: any) => void ls.delete(f), fire: (...a: any[]) => ls.forEach((f) => f(...a)) };
  };
  const onEvent = event();
  const onDetach = event();
  const nav = { onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() };
  Object.assign(fake.chrome.webNavigation, nav);
  const nodes = new Map<number, Element>();
  const ids = new WeakMap<Element, number>();
  const objects = new Map<string, any>();
  let n = 0;
  const idOf = (el: Element) => {
    if (!ids.has(el)) {
      ids.set(el, ++n);
      nodes.set(n, el);
    }
    return ids.get(el)!;
  };
  const st = {
    loader: 1,
    /** Everything that read or changed the page beyond the guard's own look at the element. */
    effects: [] as string[],
    commands: [] as string[],
    under: null as Element | null,
    /** Runs just before the command or page function of that name. */
    before: {} as Record<string, () => void>,
  };
  const emit = (tabId: number, method: string, params: any) => onEvent.fire({ tabId }, method, params);
  const obj = (v: any) => {
    const id = `o${++n}`;
    objects.set(id, v);
    return id;
  };
  const send = async (target: { tabId: number }, method: string, p: any = {}): Promise<any> => {
    st.commands.push(method);
    st.before[method]?.();
    const frame = { id: "main", loaderId: `L${st.loader}`, url: location.href };
    if (/^(Input\.|Page\.(navigate|reload|captureScreenshot|handleJavaScriptDialog)|Accessibility\.)/.test(method)) st.effects.push(method);
    switch (method) {
      case "Page.getFrameTree":
        return { frameTree: { frame } };
      case "Page.createIsolatedWorld":
        return { executionContextId: 1 };
      case "Page.getLayoutMetrics":
        return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0 }, cssContentSize: { width: 800, height: 20_000 } };
      case "Page.captureScreenshot":
        return { data: "AAAA" };
      case "Page.navigate": {
        st.loader++;
        (globalThis as any).happyDOM.setURL(p.url);
        const f = { id: "main", loaderId: `L${st.loader}`, url: p.url };
        fake.tabs.get(target.tabId)!.url = p.url;
        emit(target.tabId, "Page.frameNavigated", { frame: f });
        nav.onCommitted.fire({ tabId: target.tabId, frameId: 0, url: p.url });
        emit(target.tabId, "Page.lifecycleEvent", { frameId: "main", loaderId: f.loaderId, name: "load" });
        return { loaderId: f.loaderId };
      }
      case "Accessibility.getFullAXTree": {
        const kids = Array.from(document.querySelectorAll("a,button,input"));
        return {
          nodes: [
            { nodeId: "0", role: { value: "RootWebArea" }, childIds: kids.map((k) => String(idOf(k))) },
            ...kids.map((k) => ({ nodeId: String(idOf(k)), parentId: "0", backendDOMNodeId: idOf(k), role: { value: { A: "link", BUTTON: "button", INPUT: "textbox" }[k.tagName] }, name: { value: k.getAttribute("aria-label") ?? k.textContent ?? "" } })),
          ],
        };
      }
      case "DOM.resolveNode":
        return { object: { objectId: obj(nodes.get(p.backendNodeId)) } };
      case "DOM.describeNode":
        return { node: { backendNodeId: idOf(objects.get(p.objectId)) } };
      case "Runtime.getProperties":
        return { result: objects.get(p.objectId).map((e: Element, i: number) => ({ name: String(i), value: { objectId: obj(e) } })) };
      case "Runtime.evaluate":
        return { result: { value: 0 } };
      case "Runtime.callFunctionOn": {
        const f = p.functionDeclaration as string;
        if (f.includes("__ta.invoke")) {
          const [name, args] = p.arguments.map((a: any) => a.value);
          st.before[name]?.();
          if (!ASKING.has(name)) st.effects.push(name);
          let r: any;
          try {
            r = await (globalThis as any).__ta.invoke(p.objectId ? objects.get(p.objectId) : null, name, args);
          } catch (e) {
            return { exceptionDetails: { exception: { description: String(e) } } };
          }
          return { result: p.returnByValue ? { value: structuredClone(r.value) } : { objectId: obj(r) } };
        }
        const self = objects.get(p.objectId);
        return f.includes("this.value") ? { result: { value: structuredClone({ v: self.value, n: self.elements.length }) } } : { result: { objectId: obj(self.elements) } };
      }
      case "Input.dispatchMouseEvent":
        if (st.under && p.type === "mousePressed") for (const t of ["pointerdown", "mousedown"]) trusted(st.under, t);
        if (st.under && p.type === "mouseReleased") for (const t of ["pointerup", "mouseup", "click"]) trusted(st.under, t);
        return {};
      case "Input.dispatchKeyEvent":
        if (p.type !== "keyUp") trusted(document.activeElement ?? document.body, "keydown", { key: p.key });
        return {};
    }
    return {};
  };
  fake.chrome.debugger = { onEvent, onDetach, attach: async () => {}, detach: async () => {}, sendCommand: send };
  installPage(pageApi, NEEDS_ELEMENT);
  (document as any).elementFromPoint = () => st.under;
  Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 10, bottom: 10, x: 0, y: 0, width: 10, height: 10 }) as DOMRect;
  Element.prototype.getClientRects = () => [] as never;
  (Element.prototype as any).checkVisibility = () => true;
  return { ...fake, st, emit, nav, onDetach };
}
