// Shared plumbing for tab-scoped tool handlers: tab resolution + per-tab lock,
// DIALOG_OPEN (D28), lite UNSUPPORTED (#21), and the post-action report that
// becomes the D14 side-effect fields via `__side` (contract §3, D24).
import { levelFor, type Level, type SessionMeta, type ToolDef } from "@tabagent/protocol";
import type { DenylistReview } from "../pure/denylistChange";
import { peekCdpTab } from "./cdp";
import { CdpDriver, driverFor, type DialogInfo, type Driver } from "./driver";
import { downloadsSince, noteAction } from "./downloads";
import { taErr } from "@nolmak/tabagent-core/taErr";
import { requireSensitive, requireSite } from "./permissions";
import { baselines } from "./refstore";
import { resolveTab, type Session } from "./sessions";
import { tabLocks, type LockOpts } from "./tabLocks";

export interface Ctx {
  s: Session;
  meta: SessionMeta;
  p: any;
  tool: ToolDef;
  taskId?: string;
  denylistReview?: DenylistReview;
  assertActive?: () => void;
  /** The router's per-command signal: aborted when the bridge stops waiting (command.cancel) or on kill. */
  signal?: AbortSignal;
  /** The tab the router resolved for this command, when it has one. */
  tabId?: number;
}

export interface TabCtx {
  tabId: number;
  url: string;
  drv: Driver;
}

export interface Side {
  snapshotDiff?: string;
  navigation?: { url: string; title: string; kind: string };
  dialogs?: DialogInfo[];
  downloads?: { id: number; filename: string; state: string }[];
}

export async function tabUrl(tabId: number) {
  const t = await chrome.tabs.get(tabId);
  return t.pendingUrl || t.url || "";
}

export async function titleOf(tabId: number) {
  return (await chrome.tabs.get(tabId)).title ?? "";
}

/**
 * Serialise commands per tab, in arrival order (D9). Pass the command's signal so a command the bridge
 * gave up on frees the tab, and its session so calls queued behind an approval prompt fail fast.
 */
export function withTabLock<T>(tabId: number, fn: () => Promise<T>, opts?: LockOpts): Promise<T> {
  return tabLocks.run(tabId, fn, opts);
}

/** Lock options for a command context. */
export function lockOpts(c: Pick<Ctx, "signal" | "meta" | "tool">): LockOpts {
  return { signal: c.signal, sessionId: c.meta?.id, tool: c.tool?.name };
}

export function summaryFor(c: Ctx): string {
  const p = c.p ?? {};
  switch (c.tool.name) {
    case "nav.goto":
      return `open ${p.url}`;
    case "act.click":
      return `click ${p.ref}`;
    case "act.type":
      return `type into ${p.ref ?? "focused element"}`;
    case "form.fill":
      return `fill ${Object.keys(p.fields ?? {}).join(", ")}`;
    default:
      return c.tool.name;
  }
}

/** Level the site policy must allow for this call (registry, D16). */
export function levelOf(c: Ctx, fallback: Level): Level {
  try {
    const l = levelFor(c.tool, c.p ?? {}) as string;
    return l === "none" ? fallback : (l as Level);
  } catch {
    return fallback;
  }
}

/** Tools that need the CDP driver (console/network) reject lite tabs. */
export function cdp(drv: Driver): CdpDriver {
  if (drv instanceof CdpDriver) return drv;
  throw taErr("UNSUPPORTED", "This tool needs full (debugger) mode; the site is in lite mode", "Turn lite mode off for this site in the TabAgent side panel.");
}

/** D28: while a dialog is open, everything on the tab except dialog.handle gets DIALOG_OPEN. */
export function assertNoDialog(tabId: number, tool: string) {
  if (tool === "dialog.handle") return;
  const d = peekCdpTab(tabId)?.dialog;
  if (d) throw taErr("DIALOG_OPEN", `A ${d.type} dialog is open on this tab: "${String(d.message).slice(0, 200)}"`, "Call dialog.handle with accept=true|false first.", { pageText: true });
}

/** #21: tools the lite driver can't do return UNSUPPORTED without touching the page. */
export function assertLiteSupport(drv: Driver, tool: ToolDef) {
  const lite = (tool as unknown as { lite?: string }).lite;
  if (drv.kind === "lite" && lite === "unsupported") {
    throw taErr("UNSUPPORTED", `${tool.name} is not available in lite mode`, "Lite mode avoids chrome.debugger. Turn lite mode off for this site in the TabAgent side panel.");
  }
}

/**
 * The driver as one command sees it: once that command is cancelled (its tab lock already released),
 * every further call throws, so an abandoned handler cannot act on the page next to the next command.
 */
export function guardDriver<D extends object>(drv: D, signal?: AbortSignal): D {
  if (!signal) return drv;
  return new Proxy(drv, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      return (...args: unknown[]) => {
        if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : taErr("TIMEOUT", "The command was cancelled");
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

export async function onTab<T>(c: Ctx, level: Level | null, fn: (t: TabCtx) => Promise<T>, opts: { create?: boolean; lock?: boolean } = {}): Promise<T> {
  const tabId = await resolveTab(c.s, c.p.tabId, opts.create);
  const run = async () => {
    assertNoDialog(tabId, c.tool.name);
    const url = await tabUrl(tabId);
    if (level) await requireSite(c.meta, url, level, c.tool.name, summaryFor(c), { tabId, signal: c.signal });
    const drv = await driverFor(tabId, url);
    assertLiteSupport(drv, c.tool);
    return fn({ tabId, url, drv: guardDriver(drv, c.signal) });
  };
  // Waiting tools must not hold the tab lock, or the action they wait on could never run.
  return opts.lock === false ? run() : withTabLock(tabId, run, lockOpts(c));
}

/** D18 dynamic gate (agent B's permission engine). */
export async function sensitiveGate(c: Ctx, url: string, category: "a" | "b" | "c" | "d" | "e" | "f", summary: string, reasons: string[]) {
  return requireSensitive(c.meta, url, category as never, c.tool.name, summary, reasons, { tabId: c.tabId, signal: c.signal });
}

function stripHash(u: string) {
  return u.split("#")[0];
}

/** Snapshot the tab and diff it against this session's baseline (advancing it). */
export async function diffSince(c: Ctx, t: TabCtx): Promise<string | undefined> {
  if (!baselines.get(c.meta.id, t.tabId)) return undefined;
  await t.drv.quiet();
  const r = await t.drv.snapshot({});
  const d = baselines.deliver(c.meta.id, t.tabId, r.lines, { maxChars: 6000 * 4 });
  return d && (d.added || d.removed || d.changed) ? d.text : undefined;
}

/** Shared post-action report (D14/D24/D28): dialogs, navigation, downloads, snapshot diff. */
export async function afterAction(c: Ctx, t: TabCtx, beforeEpoch: number, started: number, early: { dialog?: DialogInfo } = {}, extra: Record<string, unknown> = {}) {
  const side: Side = {};
  const out: Record<string, unknown> = { ok: true, ...extra };
  const dlg = early.dialog ?? t.drv.dialog();
  if (dlg) {
    // D28: return at once, no diff.
    side.dialogs = [dlg];
    return { ...out, __side: side };
  }
  await t.drv.settle(beforeEpoch);
  const d2 = t.drv.dialog();
  if (d2) {
    side.dialogs = [d2];
    return { ...out, __side: side };
  }
  const url = await t.drv.currentUrl();
  const crossDoc = t.drv.navEpoch() !== beforeEpoch;
  if (crossDoc || stripHash(url) !== stripHash(t.url)) {
    baselines.clearTab(t.tabId);
    side.navigation = { url, title: await titleOf(t.tabId), kind: crossDoc ? "navigate" : "same-document" };
  } else {
    try {
      const diff = await diffSince(c, t);
      if (diff) side.snapshotDiff = diff;
    } catch {
      /* page busy */
    }
  }
  const dls = downloadsSince(c.meta.id, started);
  if (dls.length) side.downloads = dls.map((d) => ({ id: d.id, filename: d.filename, state: d.state }));
  return Object.keys(side).length ? { ...out, __side: side } : out;
}

export async function act<T>(c: Ctx, level: Level, fn: (t: TabCtx) => Promise<{ dialog?: DialogInfo } | void | T>, extra?: (r: any) => Record<string, unknown>) {
  noteAction(c.meta.id);
  return onTab(c, level, async (t) => {
    const before = t.drv.navEpoch();
    const started = Date.now();
    const r = (await fn(t)) as any;
    return afterAction(c, t, before, started, r && typeof r === "object" && "dialog" in r ? r : {}, extra ? extra(r) : {});
  });
}
