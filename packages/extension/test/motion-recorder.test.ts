// @vitest-environment happy-dom
// #173 The page-side motion recorder (pagelib/motion.ts): what a full snapshot and each drain contain, the
// RD3 masking rules applied at capture time, script stripping, placeholders, OT3 caps, and a round trip
// through the shared player (protocol/motion-replay.ts) into a second document.
import { afterEach, describe, expect, it } from "vitest";
import { MOTION_MASK, MotionTimeline, PLACEHOLDER_ATTR, type MotionEvent, type MotionLine, type SNode } from "@tabagent/protocol";
import { createMotionRecorder } from "../src/pagelib/motion";

const tick = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  document.body.innerHTML = "";
  document.head.innerHTML = "";
});

function setup(html: string, o: Parameters<typeof createMotionRecorder>[0] extends infer T ? Partial<T> : never = {}) {
  document.body.innerHTML = html;
  let t = 1000;
  const rec = createMotionRecorder({ doc: document, now: () => (t += 10), ...o });
  const lines: MotionLine[] = [];
  const push = (evs: MotionEvent[]) => {
    for (const e of evs) lines.push({ ...e, tab: 7 } as MotionLine);
    return evs;
  };
  return { rec, lines, start: () => push(rec.start()), drain: async () => (await tick(), push(rec.drain())) };
}

/** Every SNode in a tree. */
function* walk(n: SNode | undefined): Generator<SNode> {
  if (!n) return;
  yield n;
  for (const c of n.c ?? []) yield* walk(c);
  if (n.sh) yield* walk(n.sh);
}
const snapOf = (evs: MotionEvent[]) => (evs[0] as Extract<MotionEvent, { k: "f" }>).doc;
const find = (root: SNode, pred: (n: SNode) => boolean) => [...walk(root)].find(pred);
const byId = (root: SNode, id: string) => find(root, (n) => n.a?.id === id);
const textOf = (n: SNode | undefined): string => [...walk(n)].filter((x) => x.t === 3).map((x) => x.x).join("");

/** Replay the lines into a fresh document and return it. */
function replay(lines: MotionLine[], ts = Number.POSITIVE_INFINITY): Document {
  const doc = document.implementation.createHTMLDocument("replay");
  const tl = new MotionTimeline(lines);
  const v = tl.seek(doc, 7, ts);
  expect(v.kind).toBe("dom");
  return doc;
}

describe("full snapshot: masking at capture time (RD3)", () => {
  it("password, card, one-time-code, secret-named and TabAgent-filled field values are never recorded", () => {
    const { start } = setup(`
      <input id="pw" type="password" value="hunter2-attr">
      <input id="card" autocomplete="cc-number" value="4242424242424242">
      <input id="otp" autocomplete="one-time-code" value="123456">
      <input id="sec" name="api_password" value="sk-live-1">
      <input id="user" name="username" value="filled-by-tabagent">
      <input id="note" name="note" value="plain">
      <textarea id="ta" name="passphrase">long secret text</textarea>
      <select id="cvv" name="cvv"><option>111</option><option selected>222</option></select>`);
    const user = document.getElementById("user")!;
    (document.getElementById("pw") as HTMLInputElement).value = "hunter2-typed";
    const { rec } = { rec: createMotionRecorder({ doc: document, filled: (el) => el === user }) };
    const evs = rec.start();
    const json = JSON.stringify(evs);
    for (const secret of ["hunter2", "4242424242424242", "123456", "sk-live-1", "filled-by-tabagent", "long secret text", "111", "222"]) expect(json, secret).not.toContain(secret);
    const doc = snapOf(evs);
    expect(byId(doc, "pw")!.v).toBe(MOTION_MASK);
    expect(byId(doc, "card")!.v).toBe(MOTION_MASK);
    expect(byId(doc, "user")!.v).toBe(MOTION_MASK);
    expect(byId(doc, "note")!.v).toBe("plain");
    expect(byId(doc, "cvv")!.si).toBeUndefined();
    void start;
  });

  it("an empty masked field records an empty value; hidden and file inputs record none", () => {
    const { start } = setup(`<input id="pw" type="password"><input id="h" type="hidden" name="csrf" value="CSRF-TOKEN"><input id="f" type="file">`);
    const doc = snapOf(start());
    expect(byId(doc, "pw")!.v).toBe("");
    expect(byId(doc, "h")!.v).toBeUndefined();
    expect(byId(doc, "h")!.a).toEqual({ id: "h", type: "hidden", name: "csrf" });
    expect(JSON.stringify(doc)).not.toContain("CSRF-TOKEN");
    expect(byId(doc, "f")!.v).toBeUndefined();
  });

  it("text and attributes inside data-tabagent-mask become MOTION_MASK / layout only", () => {
    const { start } = setup(`<div id="acct" data-tabagent-mask class="box" title="acct 9876"><span aria-label="9876">Balance: 9876</span> <b>more</b></div>`);
    const doc = snapOf(start());
    const json = JSON.stringify(doc);
    expect(json).not.toContain("9876");
    const acct = byId(doc, "acct")!;
    expect(acct.a).toEqual({ id: "acct", class: "box" });
    expect(textOf(acct)).toBe(`${MOTION_MASK} ${MOTION_MASK}`);
  });

  it("scripts, inline handlers and script URLs are dropped; noscript and template content too", () => {
    const { start } = setup(`<script>window.__ran = "SCRIPT-BODY"</script><button id="b" onclick="steal()">Go</button><a id="a" href="javascript:steal()">x</a><noscript>NOSCRIPT-BODY</noscript><svg><script>SVG-SCRIPT</script><a id="sa" xlink:href="javascript:x()"></a></svg>`);
    const doc = snapOf(start());
    const json = JSON.stringify(doc);
    for (const s of ["SCRIPT-BODY", "steal", "NOSCRIPT-BODY", "SVG-SCRIPT", "javascript"]) expect(json, s).not.toContain(s);
    const scripts = [...walk(doc)].filter((n) => n.n === "script");
    expect(scripts.length).toBe(2);
    for (const s of scripts) expect(s.c ?? []).toEqual([]);
    expect(byId(doc, "b")!.a).toEqual({ id: "b" });
  });

  it("iframes, canvas and video are placeholders with no content; resource URLs lose their query", () => {
    const { start } = setup(`<iframe id="fr" src="https://other.example/x?t=1" width="300"></iframe><canvas id="cv"></canvas><video id="vd" src="v.mp4"><source src="s.mp4"></video><img id="im" src="https://cdn.example/a.png?X-Amz-Signature=SIG" srcset="https://cdn.example/b.png?sig=2 2x"><div id="st" style="background:url(https://cdn.example/c.png?sig=3)"></div>`);
    const doc = snapOf(start());
    expect(byId(doc, "fr")).toMatchObject({ p: "iframe", a: { id: "fr", width: "300" } });
    expect(byId(doc, "cv")!.p).toBe("canvas");
    expect(byId(doc, "vd")!.c).toBeUndefined();
    expect(byId(doc, "im")!.a).toEqual({ id: "im", src: "https://cdn.example/a.png", srcset: "https://cdn.example/b.png 2x" });
    expect(JSON.stringify(doc)).not.toMatch(/sig|Signature/i);
  });

  it("records the page URL without query, the viewport and the window scroll", () => {
    const { start } = setup("<p>hi</p>");
    const f = start()[0] as Extract<MotionEvent, { k: "f" }>;
    expect(f.k).toBe("f");
    expect(f.url).not.toContain("?");
    expect(typeof f.w).toBe("number");
    expect(f.doc.t).toBe(9);
  });
});

describe("drains: mutations, inputs, scroll, viewport", () => {
  it("nothing changed: nothing sent", async () => {
    const { start, drain } = setup("<p>hi</p>");
    start();
    expect(await drain()).toEqual([]);
  });

  it("added, removed and moved nodes, attribute and text changes round-trip into the player", async () => {
    const { start, drain, lines } = setup(`<ul id="list"><li id="a">A</li><li id="b">B</li></ul><p id="p" class="x">text</p><div id="dst"></div>`);
    start();
    const list = document.getElementById("list")!;
    const li = document.createElement("li");
    li.id = "c";
    li.innerHTML = "<em>C</em>";
    list.appendChild(li);
    document.getElementById("a")!.remove();
    document.getElementById("dst")!.appendChild(document.getElementById("b")!);
    document.getElementById("p")!.className = "y";
    document.getElementById("p")!.setAttribute("onclick", "x()");
    (document.getElementById("p")!.firstChild as Text).data = "new text";
    const evs = await drain();
    expect(evs.map((e) => e.k)).toEqual(["m"]);
    const out = replay(lines);
    expect(out.getElementById("list")!.innerHTML).toBe('<li id="c"><em>C</em></li>');
    expect(out.getElementById("dst")!.innerHTML).toBe('<li id="b">B</li>');
    expect(out.getElementById("p")!.className).toBe("y");
    expect(out.getElementById("p")!.hasAttribute("onclick")).toBe(false);
    expect(out.getElementById("p")!.textContent).toBe("new text");
  });

  it("a removed node that comes back is serialized again (it may have changed while detached)", async () => {
    const { start, drain, lines } = setup(`<div id="box"><span id="s">one</span></div>`);
    start();
    const s = document.getElementById("s")!;
    s.remove();
    await drain();
    s.textContent = "two";
    document.getElementById("box")!.appendChild(s);
    await drain();
    expect(replay(lines).getElementById("s")!.textContent).toBe("two");
  });

  it("input values are read at drain time (programmatic changes too) and masked", async () => {
    const { start, drain, lines } = setup(`<input id="note"><input id="pw" type="password"><input id="cb" type="checkbox"><select id="sel"><option>a</option><option>b</option></select>`);
    start();
    (document.getElementById("note") as HTMLInputElement).value = "hello motion";
    (document.getElementById("pw") as HTMLInputElement).value = "hunter2-typed";
    (document.getElementById("cb") as HTMLInputElement).checked = true;
    (document.getElementById("sel") as HTMLSelectElement).selectedIndex = 1;
    const evs = await drain();
    expect(JSON.stringify(evs)).not.toContain("hunter2");
    expect(evs.filter((e) => e.k === "i")).toHaveLength(4);
    expect(await drain()).toEqual([]);
    const out = replay(lines);
    expect((out.getElementById("note") as HTMLInputElement).value).toBe("hello motion");
    expect((out.getElementById("pw") as HTMLInputElement).value).toBe(MOTION_MASK);
    expect((out.getElementById("cb") as HTMLInputElement).checked).toBe(true);
    expect((out.getElementById("sel") as HTMLSelectElement).selectedIndex).toBe(1);
  });

  it("a field masked once stays masked: a show-password toggle never reveals the value", async () => {
    const { start, drain } = setup(`<input id="pw" type="password">`);
    start();
    const pw = document.getElementById("pw") as HTMLInputElement;
    pw.value = "hunter2-shown";
    pw.type = "text";
    const evs = await drain();
    expect(JSON.stringify(evs)).not.toContain("hunter2");
    pw.value = "hunter2-again";
    expect(JSON.stringify(await drain())).not.toContain("hunter2");
  });

  it("an element that becomes masked later is re-sent masked", async () => {
    const { start, drain, lines } = setup(`<div id="acct">Balance 1</div>`);
    start();
    document.getElementById("acct")!.setAttribute("data-tabagent-mask", "");
    document.getElementById("acct")!.textContent = "Balance 2222";
    const evs = await drain();
    expect(JSON.stringify(evs)).not.toContain("2222");
    expect(replay(lines).getElementById("acct")!.textContent).toBe(MOTION_MASK);
  });

  it("text added inside a masked element and new script content are not recorded", async () => {
    const { start, drain } = setup(`<div id="m" data-tabagent-mask></div><div id="host"></div>`);
    start();
    document.getElementById("m")!.textContent = "secret 5555";
    const sc = document.createElement("script");
    sc.textContent = "ADDED-SCRIPT";
    document.getElementById("host")!.appendChild(sc);
    const json = JSON.stringify(await drain());
    expect(json).not.toContain("5555");
    expect(json).not.toContain("ADDED-SCRIPT");
  });

  it("scroll and viewport changes", async () => {
    const { start, drain } = setup(`<div id="sc" style="overflow:auto;height:10px"><div style="height:100px">x</div></div>`);
    start();
    const sc = document.getElementById("sc")!;
    sc.scrollTop = 40;
    sc.dispatchEvent(new Event("scroll"));
    document.dispatchEvent(new Event("scroll"));
    Object.defineProperty(window, "innerWidth", { value: 777, configurable: true });
    const evs = await drain();
    expect(evs.some((e) => e.k === "s")).toBe(true);
    expect(evs.find((e) => e.k === "v")).toMatchObject({ w: 777 });
  });

  it("style text loses query strings in url()", async () => {
    const { start, drain } = setup(`<style id="s">a{color:red}</style>`);
    start();
    document.getElementById("s")!.textContent = "a{background:url(https://cdn.example/i.png?sig=SECRET)}";
    expect(JSON.stringify(await drain())).not.toContain("SECRET");
  });
});

describe("OT3 caps", () => {
  it("too many mutation records waiting stops motion with one rate event", async () => {
    const { start, drain } = setup(`<div id="busy"></div>`, { limits: { maxPending: 50 } });
    start();
    const busy = document.getElementById("busy")!;
    for (let i = 0; i < 80; i++) busy.appendChild(document.createElement("i"));
    await tick();
    const evs = await drain();
    expect(evs).toEqual([expect.objectContaining({ k: "x", reason: "rate" })]);
    expect(await drain()).toEqual([]);
  });

  it("a page changing faster than maxRecordsPerSecond for rateSeconds stops with a rate event, even though drains keep up", async () => {
    let t = 0;
    const { start, drain } = setup(`<div id="busy"></div>`, { now: () => t, limits: { maxRecordsPerSecond: 20, rateSeconds: 3 } });
    start();
    const busy = document.getElementById("busy")!;
    const second = async () => {
      for (let k = 0; k < 4; k++) {
        t += 250;
        for (let i = 0; i < 10; i++) busy.appendChild(document.createElement("i"));
        busy.textContent = "";
        await tick();
      }
      return drain();
    };
    for (let s = 0; s < 2; s++) expect((await second()).some((e) => e.k === "x")).toBe(false);
    expect(await second()).toEqual([expect.objectContaining({ k: "x", reason: "rate" })]);
  });

  it("a page bigger than maxNodes stops with a size event instead of a snapshot", () => {
    const { start } = setup(`<ul>${"<li>x</li>".repeat(50)}</ul>`, { limits: { maxNodes: 20 } });
    expect(start()).toEqual([expect.objectContaining({ k: "x", reason: "size" })]);
  });

  it("stop() ends recording: one stop event, then nothing", async () => {
    const { rec, start, drain } = setup("<p>x</p>");
    start();
    rec.stop("rate");
    expect(rec.stopped).toBe("rate");
    expect(await drain()).toEqual([expect.objectContaining({ k: "x", reason: "rate" })]);
    expect(await drain()).toEqual([]);
    expect(rec.start()).toEqual([]);
  });

  it("drain before start sends nothing", async () => {
    const { drain } = setup("<p>x</p>");
    expect(await drain()).toEqual([]);
  });
});

describe("player round trip", () => {
  it("placeholders are grey boxes and recorded scripts are inert in the rebuilt page", () => {
    const { start, lines } = setup(`<iframe id="fr" src="https://x.example/"></iframe><script id="s">window.top.__ran = 1</script><p id="p">hi</p>`);
    start();
    const out = replay(lines);
    expect(out.getElementById("fr")!.getAttribute(PLACEHOLDER_ATTR)).toBe("iframe");
    expect(out.getElementById("fr")!.getAttribute("src")).toBeNull();
    const s = out.querySelector("script")!;
    expect(s.getAttribute("type")).toBe("text/x-tabagent-inert");
    expect(s.textContent).toBe("");
    expect(out.getElementById("p")!.textContent).toBe("hi");
  });

  it("seeks to a chosen moment: earlier states and later ones", async () => {
    const { start, drain, lines } = setup(`<p id="p">one</p>`);
    start();
    const p = document.getElementById("p")!;
    p.textContent = "two";
    const [m1] = await drain();
    p.textContent = "three";
    await drain();
    expect(replay(lines, m1.ts).getElementById("p")!.textContent).toBe("two");
    expect(replay(lines).getElementById("p")!.textContent).toBe("three");
  });
});
