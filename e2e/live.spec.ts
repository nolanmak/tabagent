import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test as base, expect } from "@playwright/test";
import { MASK_RGB } from "../packages/extension/src/pure/recording";
import { Harness } from "./harness";
import { imageProbe, near } from "./pixels";

const test = base.extend<{}, { h: Harness }>({
  h: [
    async ({}, use) => {
      const h = new Harness({ inProcess: async () => ({}) });
      await h.start();
      try { await use(h); }
      finally { await h.stop(); }
    },
    { scope: "worker", timeout: 60_000 },
  ],
});

function cli(h: Harness, ...args: string[]) {
  return execFileSync(process.execPath, [join(process.cwd(), "packages/bridge/dist/cli.js"), ...args], {
    env: { ...process.env, TABAGENT_HOME: h.home },
  }).toString().trim();
}

function request(h: Harness, path: string, token: string, init: RequestInit = {}) {
  return fetch(`http://127.0.0.1:${h.port}/v1/${path}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...init.headers },
    signal: init.signal ?? AbortSignal.timeout(10_000),
  });
}

function watch(h: Harness, query: URLSearchParams, token: string) {
  const controller = new AbortController();
  const response = request(h, `live?${query}`, token, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
  });
  const stream = (async function* () {
    const r = await response;
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    const reader = r.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) return;
        buffer += decoder.decode(chunk.value, { stream: true });
        let split: number;
        while ((split = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const lines = block.split("\n");
          if (lines[0].startsWith("event: ") && lines[1]?.startsWith("data: ")) {
            yield { event: lines[0].slice(7), data: JSON.parse(lines[1].slice(6)) };
          }
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  })();
  return {
    close: async () => { controller.abort(); await stream.return(undefined).catch(() => {}); },
    async next(event: string, matches: (data: any) => boolean = () => true) {
      for (;;) {
        const next = await stream.next();
        if (next.done) throw new Error(`Live stream ended while waiting for ${event}`);
        if (next.value.event === event && matches(next.value.data)) return next.value.data;
      }
    },
  };
}

test("L1 streams masked hidden-tab pixels and fixed steps only while watched, with recording off", async ({ h }) => {
  await h.trustFixtures();
  await h.sw.evaluate(() => (globalThis as any).__tabagent.updateSettings({ recordSessions: false }));
  const viewer = cli(h, "token", "create", "live-viewer", "--viewer");
  const agent = cli(h, "token", "create", "live-agent");
  const session = "rest:local:live-pixels";
  const call = (tool: string, params: unknown = {}) => request(h, tool, h.daemon.cfg.secret, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tabagent-session": "live-pixels" },
    body: JSON.stringify(params),
  }).then((res) => res.json());
  const direct = new URLSearchParams({ session, format: "png" });
  const count = () => h.sw.evaluate(() => Number((globalThis as any).__tabagent.liveCaptureCount()));
  const cover = await h.ctx.newPage();
  let stream: ReturnType<typeof watch> | undefined;
  try {
    const disabled = await request(h, `live?${direct}`, viewer);
    expect(disabled.status).toBe(403);
    expect(await disabled.json()).toMatchObject({ error: { code: "PERMISSION_DENIED", hint: expect.stringContaining("tabagent config live.enabled") } });
    for (const key of ["live.enabled", "live.fps", "live.allowGmail", "liveEnabled"]) {
      expect(await call("settings.change", { changes: { [key]: true } })).toMatchObject({ error: { code: "PERMISSION_DENIED" } });
    }

    cli(h, "config", "live.enabled", "on");
    expect(await call("nav.goto", { url: `${h.A}/recording.html?private=fixture#fragment` })).toMatchObject({ ok: true });
    const page = h.ctx.pages().find((p) => p.url().includes("private=fixture"))!;
    await cover.bringToFront();
    const { visibility, vw, x, y } = await page.evaluate(() => {
      const rect = document.getElementById("pw")!.getBoundingClientRect();
      return { visibility: document.visibilityState, vw: innerWidth, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    });
    expect(visibility).toBe("hidden");
    expect(await count()).toBe(0);
    const foreign = await request(h, `live?${direct}`, agent);
    expect(foreign.status).toBe(403);
    expect(await (await request(h, "live/sessions", agent)).json()).not.toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: session })]));

    stream = watch(h, direct, viewer);
    const frame = await stream.next("frame");
    expect(frame).toMatchObject({ origin: h.A, path: "/recording.html", format: "png" });
    expect(frame.w).toBeLessThanOrEqual(1280);
    const pixel = await imageProbe(cover, `data:image/png;base64,${frame.data}`, [[Math.round(x * frame.w / vw), Math.round(y * frame.w / vw)]]);
    expect(near(pixel.pixels[0], MASK_RGB)).toBe(true);
    expect(await call("page.snapshot")).toMatchObject({ ok: true });
    const step = await stream.next("step");
    expect(step).toEqual({ seq: expect.any(Number), ts: expect.any(Number), tool: "page.snapshot", outcome: "ok" });
    expect(step.seq).toBeGreaterThan(frame.seq);

    const settings = await h.sw.evaluate(async () => {
      const api = (globalThis as any).__tabagent;
      const before = await api.getSettings();
      await api.updateSettings({ denylist: [...before.denylist, "localhost"] });
      return before.denylist as string[];
    });
    try {
      const status = await stream.next("status", (event) => event.state === "placeholder");
      expect(status).toEqual({ state: "placeholder", reason: "denylisted", origin: h.A });
    } finally {
      await h.sw.evaluate((denylist) => (globalThis as any).__tabagent.updateSettings({ denylist }), settings);
    }

    expect(await call("session.end")).toMatchObject({ ok: true });
    expect(await stream.next("end")).toEqual({ reason: "session-ended" });
  } finally {
    await stream?.close();
    await cover.close();
    cli(h, "config", "live.enabled", "off");
  }
});

test("a run waits for its session, reports offline and resumes on the same stream", async ({ h }) => {
  await h.trustFixtures();
  cli(h, "config", "live.enabled", "on");
  const token = h.daemon.cfg.secret as string;
  const run = "web:live-fixture";
  const stream = watch(h, new URLSearchParams({ run }), token);
  try {
    expect(await stream.next("status")).toEqual({ state: "waiting" });
    const response = await request(h, "nav.goto", token, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tabagent-run": run, "x-tabagent-session": "live-run" },
      body: JSON.stringify({ url: `${h.B}/recording.html` }),
    });
    expect(await response.json()).toMatchObject({ ok: true });
    const before = await stream.next("frame");
    expect(before.origin).toBe(h.B);

    for (const socket of h.daemon.wss.clients) socket.terminate();
    expect(await stream.next("status", (event) => event.state === "offline")).toEqual({ state: "offline" });
    const resumed = await stream.next("frame");
    expect(resumed).toMatchObject({ origin: h.B, tabId: before.tabId, format: "jpeg" });
    expect(resumed.seq).toBeGreaterThan(before.seq);

    cli(h, "config", "live.enabled", "off");
    await request(h, "live/sessions", token);
    expect(await stream.next("end")).toEqual({ reason: "disabled" });
  } finally {
    await stream.close();
    cli(h, "config", "live.enabled", "off");
    await request(h, "session/end", token, { method: "POST", headers: { "x-tabagent-session": "live-run" } });
  }
});
