// @nolmak/tabagent-core in a second extension: the built package, bundled into a small extension of its
// own, on real pages. The guard's answers are data the test sets, and everything it was asked is recorded.
import { build } from "esbuild";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, expect, test, type BrowserContext, type Worker } from "@playwright/test";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "../packages/core/dist/index.js");

const PAGES: Record<string, string> = {
  "/": `<title>Home</title><h1>Home</h1><a href="/next">Next page</a> <a href="/next" target="_blank">New tab</a>
    <button onclick="document.title='clicked'">Go</button>
    <form role="search" action="/found"><input type="search" name="q" aria-label="Search"></form>
    <div style="height:3000px"></div><p>the end</p>`,
  "/next": `<title>Next</title><p>next page text</p>`,
  "/found": `<title>Found</title><p>results</p>`,
  "/spa": `<title>App</title><button onclick="history.pushState({},'','/spa/inside');document.title='Inside'">Enter</button>`,
  "/redirecting": `<title>R</title><a id="l" href="/next">Result</a><script>l.addEventListener('mousedown',()=>{l.href='/found?via=redirect'})</script>`,
  // The button is swapped for another one the moment the pointer goes down on it.
  "/swap": `<title>S</title><style>button{position:absolute;left:20px;top:20px;width:120px;height:40px}</style><button id="a">Close</button>
    <script>window.log=[];a.addEventListener('pointerdown',()=>{a.textContent='Send'});a.addEventListener('click',()=>log.push(a.textContent))</script>`,
  // Another button jumps on top as soon as the pointer moves over the first.
  "/cover": `<title>C</title><style>button{position:absolute;left:20px;top:20px;width:120px;height:40px}#b{display:none;z-index:2}</style><button id="a">Close</button><button id="b">Send</button>
    <script>window.log=[];document.addEventListener('mousemove',()=>{b.style.display='block'});for(const x of [a,b])for(const t of ['pointerdown','mousedown','click'])x.addEventListener(t,()=>log.push(x.id+':'+t))</script>`,
  // The same, with a frame that jumps on top.
  "/cover-frame": `<title>CF</title><style>#a,iframe{position:absolute;left:20px;top:20px;width:120px;height:40px;border:0}iframe{visibility:hidden;z-index:2}</style><button id="a">Close</button><iframe src="/send"></iframe>
    <script>document.addEventListener('mousemove',()=>{document.querySelector('iframe').style.visibility='visible'})</script>`,
  "/send": `<body style="margin:0"><button style="width:120px;height:40px" onclick="top.document.title='SENT'">Send</button>`,
  "/frames": `<title>F</title><p>outer</p><iframe src="/field"></iframe><iframe src="/private"></iframe><iframe srcdoc="<button>Blank inner</button>"></iframe>`,
  "/field": `<input aria-label="Inner field"><button>Inner button</button>`,
  "/private": `<button>Private button</button>`,
  "/feed": `<title>Feed</title><div id="f"></div><script>const add=()=>{for(let i=0;i<30;i++){const p=document.createElement('p');p.style.height='60px';p.textContent='post '+f.children.length;f.append(p)}};add();addEventListener('scroll',()=>{if(f.children.length<90&&scrollY+innerHeight>document.documentElement.scrollHeight-200)setTimeout(add,150)})</script>`,
  "/dialog": `<title>D</title><button onclick="document.title=confirm('Sure?')?'yes':'no'">Ask</button>`,
  "/dialog-down": `<title>DD</title><button id="a">Ask</button><script>a.addEventListener('mousedown',()=>{alert('hi');a.textContent='Send'});a.addEventListener('click',()=>{document.title='clicked '+a.textContent})</script>`,
  "/late": `<title>L</title><script>setTimeout(()=>{document.body.append('arrived')},600)</script>`,
  "/captcha": `<title>K</title><div class="g-recaptcha" data-sitekey="k" style="width:300px;height:80px"></div>`,
  "/long": `<title>Long</title><main>${Array.from({ length: 9000 }, (_, i) => `<p>paragraph number ${i} with text</p>`).join("")}</main>`,
  "/table": `<title>T</title><table><tr><th>N</th><th>V</th></tr>${Array.from({ length: 2500 }, (_, i) => `<tr><td>${i}</td><td>value of row ${i}</td></tr>`).join("")}</table>`,
};

let server: Server;
let site: string;
let ctx: BrowserContext;
let sw: Worker;
const dirs: string[] = [];

/** Run one call in the worker; errors come back as { code, message }. */
async function run<T = any>(method: string, arg: object = {}): Promise<T> {
  const r = await sw.evaluate(([m, a]) => (globalThis as any).run(m, a), [method, arg] as const);
  if (r.error) throw Object.assign(new Error(`${r.error.code}: ${r.error.message}`), r.error);
  return r.value;
}
const asked = () => sw.evaluate(() => (globalThis as any).asked.splice(0));
const events = () => sw.evaluate(() => (globalThis as any).events.splice(0));
/** Refuse when any of these strings is in the request. */
const refuse = (...words: string[]) => sw.evaluate((w) => void ((globalThis as any).refuse = w), words);
const restart = (o: object = {}) => sw.evaluate((x) => (globalThis as any).start(x), o);
const inPage = <T>(path: string, fn: () => T) => ctx.pages().find((p) => new URL(p.url()).pathname === path)!.evaluate(fn);
async function open(path: string) {
  const r = await run("open", { url: site + path });
  const { text } = await run("outline", {});
  await asked();
  await events();
  const ref = (name: string) => new RegExp(`"${name}" \\[ref=(e\\d+)\\]`).exec(text)?.[1] as string;
  return { ...r, text, ref };
}

test.beforeAll(async () => {
  if (!existsSync(PKG)) throw new Error("Run `npm run build` first");
  server = createServer((req, res) => {
    const body = PAGES[new URL(req.url!, "http://x").pathname];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" }).end(body ? `<!doctype html>${body}` : "");
  });
  await new Promise<void>((r) => server.listen(0, "localhost", r));
  site = `http://localhost:${(server.address() as { port: number }).port}`;

  const ext = mkdtempSync(join(tmpdir(), "core-ext-"));
  dirs.push(ext);
  writeFileSync(join(ext, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Core test", version: "1", background: { service_worker: "bg.js", type: "module" }, permissions: ["debugger", "tabs", "tabGroups", "storage", "webNavigation"], host_permissions: ["<all_urls>"] }));
  const src = `import { createBrowser } from ${JSON.stringify(PKG)};
    Object.assign(globalThis, { asked: [], events: [], refuse: [] });
    let b;
    globalThis.start = async (o = {}) => { await b?.end({ closeTabs: true }); b = createBrowser({ label: "Core test", ...o,
      guard: (r) => { asked.push(r); const s = JSON.stringify(r); const hit = refuse.find((w) => s.includes(w)); return hit ? { allow: false, reason: hit } : { allow: true }; },
      onEvent: (e) => events.push(e) }); };
    start();
    globalThis.run = async (m, a) => { try { return { value: await b[m](a) }; } catch (e) { return { error: { code: e.code, message: String(e.message) } }; } };`;
  await build({ stdin: { contents: src, resolveDir: ext }, bundle: true, format: "esm", outfile: join(ext, "bg.js") });
  const profile = mkdtempSync(join(tmpdir(), "core-profile-"));
  dirs.push(profile);
  ctx = await chromium.launchPersistentContext(profile, { channel: "chromium", headless: !process.env.HEADED, args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`], viewport: { width: 1000, height: 700 } });
  ctx.on("page", (p) => p.on("dialog", () => {})); // Playwright would dismiss dialogs itself
  sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
});
test.afterAll(async () => {
  await ctx?.close();
  server?.close();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
test.beforeEach(async () => {
  await refuse();
  await restart();
});

test("open, read, click a link and a button, type a search and send it", async () => {
  const p = await open("/");
  expect(p.title).toBe("Home");
  expect((await run("text")).text).toContain("the end");
  expect(await run("click", { ref: p.ref("Go") })).toMatchObject({ navigated: false, title: "clicked", opened: [] });
  const [q] = await asked().then((a: any[]) => a.filter((r) => r.action.kind === "click"));
  expect(q).toMatchObject({ page: { url: `${site}/`, frameUrl: `${site}/` }, element: { role: "button", name: "Go", form: null, link: null } });

  const filled = await run("fill", { fields: [{ ref: p.ref("Search"), value: "abc" }], submit: true });
  expect(filled).toMatchObject({ navigated: true, title: "Found", url: `${site}/found?q=abc` });
  const kinds = (await asked()) as any[];
  expect(new Set(kinds.map((r) => r.action.kind))).toEqual(new Set(["fill", "press"]));
  expect(kinds.at(-1)).toMatchObject({ action: { kind: "press", key: "Enter" }, element: { role: "searchbox", inputType: "search", multiline: false, form: { search: true, action: `${site}/found`, submit: null } } });

  await expect(run("click", { ref: p.ref("Go") })).rejects.toMatchObject({ code: "REF_STALE" });
});

test("a refused click, key and field leave the page alone", async () => {
  const p = await open("/");
  await refuse('"kind":"click"', '"kind":"press"', '"kind":"fill"');
  await expect(run("click", { ref: p.ref("Go") })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(run("press", { key: "End" })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await expect(run("fill", { fields: [{ ref: p.ref("Search"), value: "abc" }] })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect(await inPage("/", () => [document.title, scrollY, document.querySelector("input")!.value])).toEqual(["Home", 0, ""]);
});

test("navigations, in-page address changes and new tabs are reported", async () => {
  const p = await open("/");
  const r = await run("click", { ref: p.ref("New tab") });
  expect(r.opened).toHaveLength(1);
  expect(r.navigated).toBe(false);
  await expect.poll(async () => (await run("tabs")).length).toBe(2);
  expect(((await events()) as any[]).filter((e) => e.type === "tab-opened")).toMatchObject([{ tabId: r.opened[0], openerTabId: p.tabId }]);
  expect((await run("text", { tabId: r.opened[0] })).text).toContain("next page text");

  const spa = await open("/spa");
  expect(await run("click", { ref: spa.ref("Enter") })).toMatchObject({ navigated: true, url: `${site}/spa/inside` });
  expect(await events()).toContainEqual({ type: "navigated", tabId: spa.tabId, url: `${site}/spa/inside`, kind: "in-page" });
  await refuse("/spa/inside");
  await expect(run("text", { tabId: spa.tabId })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
});

test("a link that is rewritten as it is pressed: the guard is asked about the new address", async () => {
  let p = await open("/redirecting");
  expect(await run("click", { ref: p.ref("Result") })).toMatchObject({ url: `${site}/found?via=redirect` });
  expect(((await asked()) as any[]).map((r) => r.element.link)).toEqual([`${site}/next`, `${site}/found?via=redirect`]);
  p = await open("/redirecting");
  await refuse("via=redirect");
  await expect(run("click", { ref: p.ref("Result") })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  expect((await run("tabs")).find((t: any) => t.tabId === p.tabId).url).toBe(`${site}/redirecting`);
});

test("a control swapped or covered under the pointer is not clicked", async () => {
  await refuse('"name":"Send"');
  let p = await open("/swap");
  await expect(run("click", { ref: p.ref("Close") })).rejects.toMatchObject({ code: "NOT_ACTIONABLE" });
  expect(await inPage("/swap", () => (window as any).log)).toEqual([]);
  p = await open("/cover");
  await expect(run("click", { ref: p.ref("Close"), timeout: 500 })).rejects.toMatchObject({ code: "NOT_ACTIONABLE" });
  expect(await inPage("/cover", () => (window as any).log)).toEqual([]);
  p = await open("/cover-frame");
  await expect(run("click", { ref: p.ref("Close"), timeout: 500 })).rejects.toMatchObject({ code: "NOT_ACTIONABLE" });
  expect(await inPage("/cover-frame", () => document.title)).toBe("CF");
});

test("frames: each is asked about by its address, and a refused one is left out", async () => {
  await refuse('"frameUrl":"' + site + '/private"');
  const p = await open("/frames");
  expect(p.text).toContain("Inner button");
  expect(p.text).toContain("Blank inner");
  expect(p.text).not.toContain("Private button");
  expect((await run("find", { role: "button" })).matches.map((m: any) => m.name)).toEqual(["Inner button", "Blank inner"]);
  await asked();
  await run("fill", { fields: [{ ref: p.ref("Inner field"), value: "x" }] });
  await run("press", { key: "End" });
  const a = ((await asked()) as any[]).filter((r) => r.action.kind !== "frame");
  expect(a.map((r) => [r.action.kind, r.page.url, r.page.frameUrl, r.element?.name])).toEqual([["fill", `${site}/frames`, `${site}/field`, "Inner field"], ["press", `${site}/frames`, `${site}/field`, "Inner field"]]);
});

test("scrolling loads more, and says when nothing came", async () => {
  await open("/feed");
  expect(await run("scroll", { to: "bottom" })).toMatchObject({ moved: true, loadedMore: true });
  await open("/");
  expect(await run("scroll", { to: "down" })).toMatchObject({ moved: true, loadedMore: false });
  expect(await run("scroll", { to: "top" })).toMatchObject({ moved: true });
  expect(await run("scroll", { to: "up" })).toMatchObject({ moved: false });
});

test("dialogs: dismissed and reported, or held for an answer the guard sees", async () => {
  let p = await open("/dialog");
  expect(await run("click", { ref: p.ref("Ask") })).toMatchObject({ dialog: { type: "confirm", message: "Sure?" }, title: "no" });
  p = await open("/dialog-down");
  await expect(run("click", { ref: p.ref("Ask") })).rejects.toMatchObject({ code: "NOT_ACTIONABLE" });
  expect((await run("tabs")).find((t: any) => t.tabId === p.tabId).title).toBe("DD");

  await restart({ dialogs: "hold" });
  p = await open("/dialog");
  expect(await run("click", { ref: p.ref("Ask") })).toMatchObject({ dialog: { message: "Sure?" } });
  await expect(run("text")).rejects.toMatchObject({ code: "DIALOG_OPEN" });
  await refuse('"accept":true');
  await expect(run("answerDialog", { accept: true })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  await refuse();
  await run("answerDialog", { accept: true });
  await expect.poll(async () => (await run("tabs"))[0].title).toBe("yes");
  // The rest of an interrupted press is still held to what the guard saw.
  p = await open("/dialog-down");
  await run("click", { ref: p.ref("Ask") });
  await run("answerDialog", { accept: true });
  expect((await run("text")).title).toBe("DD");
});

test("wait, captcha and pictures of a tab that is not on screen", async () => {
  const p = await open("/late");
  await run("wait", { text: "arrived" });
  await expect(run("wait", { text: "never", timeout: 300 })).rejects.toMatchObject({ code: "TIMEOUT" });
  await open("/captcha");
  expect((await run("captcha")).widgets).toEqual([{ vendor: "recaptcha", visible: true, solved: false, challengeVisible: false, passive: false }]);
  const late = await run("screenshot", { tabId: p.tabId });
  expect(late).toMatchObject({ tabId: p.tabId, mime: "image/png", url: `${site}/late` });
  await open("/");
  const full = await run("screenshot", { full: true, maxHeight: 2000, format: "jpeg", quality: 60 });
  expect(full).toMatchObject({ mime: "image/jpeg", height: 2000 });
  expect(full.base64.length).toBeGreaterThan(1000);
});

test("60,000 characters at a time, with cursors that die on navigation", async () => {
  await open("/long");
  let all = "";
  let cursor: string | undefined;
  do {
    const r: any = await run("text", { cursor });
    expect(r.text.length).toBeLessThanOrEqual(60_000);
    all += r.text;
    cursor = r.cursor ?? undefined;
  } while (cursor);
  expect(all.match(/paragraph number \d+/g)).toHaveLength(9000);
  const first = await run("text");
  expect(first.text.length).toBeGreaterThan(50_000);

  const { tabId } = await open("/table");
  const rows: string[][] = [];
  do {
    const r: any = await run("table", { cursor });
    rows.push(...r.rows);
    cursor = r.cursor ?? undefined;
  } while (cursor);
  expect(rows).toHaveLength(2501);
  expect(rows[2500]).toEqual(["2499", "value of row 2499"]);
  const t = await run("table");
  await run("open", { url: `${site}/next`, tabId });
  await expect(run("table", { cursor: t.cursor })).rejects.toMatchObject({ code: "REF_STALE" });
});
