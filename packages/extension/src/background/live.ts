import { isErrorCode, LiveControlSchema, TOOL_MAP, type LiveConfig, type LiveEvent, type LiveFormat } from "@tabagent/protocol";
import { isBlank, isGmailHost, originOf } from "./policy";
import { RECORD_CAPTURE_MS } from "./recorder";
import { notRecordedReason } from "../pure/recording";
import type { captureLiveFrame } from "./recordCapture";

type Status = Extract<LiveEvent, { type: "live.status" }>;
interface Subscription {
  fps: number;
  formats: LiveFormat[];
  seq: number;
  last: Map<LiveFormat, string>;
  revision: number;
  timer?: ReturnType<typeof setTimeout>;
}

interface Completed {
  sessionId: string;
  tool: string;
  tabId?: number;
  outcome: "ok" | "error" | "denied";
  errorCode?: string;
}

export function liveCaption(url: string, title: string) {
  const origin = originOf(url) ?? "";
  let path = "";
  try {
    path = new URL(url).pathname.split("/").map((part) => {
      // Short mixed tokens and escaped identifiers can carry credentials too.
      const token = /^[\w%+=-]{12,}$/.test(part)
        && new Set(part).size >= Math.max(10, part.length * 0.65)
        && (/\d/.test(part) || (/[a-z]/.test(part) && /[A-Z]/.test(part)));
      return part.length > 24 || token ? "…" : part;
    }).join("/").slice(0, 80);
  } catch { /* no URL caption */ }
  return { origin, path, title: title.slice(0, 80) };
}

export function createLiveCapture(deps: {
  send(event: LiveEvent): boolean;
  target(id: string): number | undefined;
  busy(id: string, tab: number): boolean;
  tab(tab: number): Promise<{ url: string; title: string }>;
  policy(): Promise<{ denylist: string[]; allowGmail: boolean; paused?: boolean }>;
  lite(url: string): Promise<boolean>;
  capture: typeof captureLiveFrame;
  changed(): void;
  now(): number;
}) {
  let config: LiveConfig = { type: "live.config", enabled: false, fps: 2, allowGmail: false };
  const subs = new Map<string, Subscription>();
  const viewers = new Map<string, number>();
  const running = new Set<string>();
  let captures = 0;

  const status = (sessionId: string, state: Status["state"], more: Partial<Status> = {}) => {
    deps.send({ type: "live.status", sessionId, state, ...more });
  };
  function forget(id: string) {
    clearTimeout(subs.get(id)?.timer);
    subs.delete(id);
    if (viewers.delete(id)) deps.changed();
  }
  function reset() {
    config = { ...config, enabled: false };
    for (const id of new Set([...subs.keys(), ...viewers.keys()])) forget(id);
  }
  function schedule(id: string, s: Subscription, delay: number) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => void tick(id, s), delay);
  }
  async function tick(id: string, s: Subscription) {
    if (subs.get(id) !== s) return;
    const started = deps.now();
    if (running.has(id)) {
      schedule(id, s, 1000 / s.fps);
      return;
    }
    running.add(id);
    const revision = s.revision;
    let expired = false;
    const current = () => config.enabled && subs.get(id) === s && revision === s.revision;
    const active = () => !expired && current();
    const timer = setTimeout(() => {
      expired = true;
      if (current()) {
        s.last.clear();
        status(id, "capture-failed");
      }
    }, RECORD_CAPTURE_MS);
    try {
      const tab = deps.target(id);
      if (tab == null) {
        s.last.clear();
        status(id, "no-tab");
        return;
      }
      const eligible = () => active() && deps.target(id) === tab && !deps.busy(id, tab);
      if (!eligible()) return;
      const blocked = (url: string, p: Awaited<ReturnType<typeof deps.policy>>): Status["reason"] => {
        const reason = notRecordedReason(url, p.denylist, { allowGmail: config.allowGmail && p.allowGmail });
        return reason === "vault" && isGmailHost(url) ? "gmail" : reason ?? undefined;
      };
      const placeholder = (url: string, reason: NonNullable<Status["reason"]>) => {
        s.last.clear();
        status(id, "placeholder", { reason, origin: originOf(url) ?? "" });
      };
      const { url } = await deps.tab(tab);
      const before = await deps.policy();
      const reason = blocked(url, before) ?? (!originOf(url) && !isBlank(url) ? "hard-denied" : undefined);
      if (!eligible() || before.paused) return;
      if (reason) return placeholder(url, reason);
      const lite = await deps.lite(url);
      if (!eligible()) return;
      if (lite) return placeholder(url, "lite");
      captures++;
      const frame = await deps.capture(tab, url, s.formats, eligible, (frameUrl) => !!blocked(frameUrl, before));
      if (!eligible()) return;
      const policy = await deps.policy();
      const after = await deps.tab(tab);
      if (!eligible() || policy.paused) return;
      const late = blocked(after.url, policy);
      if (late) return placeholder(after.url, late);
      if ("notRecorded" in frame) return placeholder(after.url, "mask-failed");
      if (before.allowGmail !== policy.allowGmail || JSON.stringify(before.denylist) !== JSON.stringify(policy.denylist)) {
        s.last.clear();
        return status(id, "capture-failed");
      }
      const shown = blocked(frame.url, policy);
      if (shown) return placeholder(frame.url, shown);
      if (frame.url !== after.url || url !== after.url) {
        s.last.clear();
        return status(id, "capture-failed");
      }
      const caption = liveCaption(after.url, after.title);
      for (const { hash, ...image } of frame.images) {
        const signature = JSON.stringify([tab, caption, hash]);
        if (s.last.get(image.format) === signature) {
          status(id, "live", { unchanged: true, format: image.format });
        } else if (deps.send({ type: "live.frame", sessionId: id, seq: ++s.seq, ts: deps.now(), tabId: tab, ...caption, ...image })) {
          s.last.set(image.format, signature);
        }
      }
    } catch {
      const tab = deps.target(id);
      if (active() && tab != null && !deps.busy(id, tab)) {
        s.last.clear();
        status(id, "capture-failed");
      }
    } finally {
      clearTimeout(timer);
      running.delete(id);
      if (subs.get(id) === s) schedule(id, s, Math.max(0, 1000 / s.fps - (deps.now() - started)));
    }
  }

  return {
    reset, forget,
    enabled: () => config.enabled,
    viewers: (id: string) => viewers.get(id) ?? 0,
    captureCount: () => captures,
    invalidate(id: string) {
      const s = subs.get(id);
      if (s) s.revision++;
    },
    complete(c: Completed) {
      const s = subs.get(c.sessionId);
      if (!s || !config.enabled || !TOOL_MAP.has(c.tool)) return;
      deps.send({
        type: "live.step", sessionId: c.sessionId, seq: ++s.seq, ts: deps.now(), tool: c.tool,
        ...(c.tool.startsWith("act.") ? { action: c.tool.slice(4) } : {}),
        outcome: c.outcome, ...(isErrorCode(c.errorCode) ? { errorCode: c.errorCode } : {}),
      });
    },
    receive(raw: unknown) {
      const result = LiveControlSchema.safeParse(raw);
      if (!result.success) return;
      const m = result.data;
      switch (m.type) {
        case "live.config":
          if (!m.enabled) reset();
          if (m.allowGmail !== config.allowGmail) {
            for (const s of subs.values()) { s.revision++; s.last.clear(); }
          }
          config = m;
          deps.changed();
          break;
        case "live.subscribe": {
          if (!config.enabled) return;
          const existing = subs.get(m.sessionId);
          const s: Subscription = existing ?? { fps: m.fps, formats: m.formats, seq: 0, last: new Map(), revision: 0 };
          s.fps = Math.min(config.fps, m.fps);
          s.formats = m.formats;
          s.last.clear();
          s.revision++;
          subs.set(m.sessionId, s);
          if (!existing || !running.has(m.sessionId)) schedule(m.sessionId, s, 0);
          break;
        }
        case "live.unsubscribe":
          forget(m.sessionId);
          break;
        case "live.viewers":
          if (!config.enabled) return;
          if (m.viewers) viewers.set(m.sessionId, m.viewers);
          else viewers.delete(m.sessionId);
          // A new viewer needs a frame even when the page has not changed.
          subs.get(m.sessionId)?.last.clear();
          deps.changed();
          break;
      }
    },
  };
}
