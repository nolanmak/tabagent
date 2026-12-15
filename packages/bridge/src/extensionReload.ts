// #224 `tabagent extension reload`: ask connected extensions to reload themselves and wait for them to come back.
// Only the local owner (the CLI's own secret) reaches this; it is never a tool, so no agent token or MCP client can.
import { randomUUID } from "node:crypto";
import { EXTENSION_RELOAD_FEATURE, EXTENSION_RELOAD_MANUAL_HINT, EXTENSION_RELOAD_WAIT_MS, ExtensionReloadAckSchema, type BridgeToExt } from "@tabagent/protocol";

/** What the reloader needs to know about one browser's current connection. */
export interface ReloadConn {
  browserId: string;
  name: string;
  version: string;
  buildId: string | null;
  features: Set<string>;
  /** Identity of the socket: a reload is done when the browser's current conn has a different one. */
  ws: unknown;
  send: (m: BridgeToExt) => void;
}

export interface Build {
  version: string;
  buildId: string | null;
}

export type ReloadOutcome = "reloaded" | "unsupported" | "timeout" | "failed";

export interface ReloadResult {
  browserId: string;
  name: string;
  outcome: ReloadOutcome;
  from: Build;
  to?: Build;
  message?: string;
  hint?: string;
}

export interface ReloaderDeps {
  /** The browser's current live connection, if any. */
  current(browserId: string): ReloadConn | undefined;
  /** Call `cb` whenever a browser connects; returns an unsubscribe. */
  onConnect(cb: () => void): () => void;
  audit(data: Record<string, unknown>): void;
  waitMs?: number;
}

export class ExtensionReloader {
  private acks = new Map<string, (ok: boolean, error?: string) => void>();
  private inFlight = new Set<string>();

  constructor(private d: ReloaderDeps) {}

  /** A reload is under way for this browser: its new hello is not a duplicate profile (MP7). */
  reloading(browserId: string): boolean {
    return this.inFlight.has(browserId);
  }

  /** An extension.reloading ack from an extension socket; true when consumed. */
  onExtMessage(msg: unknown): boolean {
    if (!msg || typeof msg !== "object" || (msg as { type?: unknown }).type !== "extension.reloading") return false;
    const a = ExtensionReloadAckSchema.safeParse(msg);
    if (a.success) this.acks.get(a.data.id)?.(a.data.ok, a.data.error);
    return true;
  }

  /** Reload each of `conns` at once; results in the same order. */
  reloadAll(conns: ReloadConn[]): Promise<ReloadResult[]> {
    return Promise.all(conns.map((c) => this.reload(c)));
  }

  private async reload(c: ReloadConn): Promise<ReloadResult> {
    const from: Build = { version: c.version, buildId: c.buildId };
    const base = { browserId: c.browserId, name: c.name, from };
    const done = (r: ReloadResult): ReloadResult => {
      this.d.audit({
        browserId: c.browserId,
        browserName: c.name,
        outcome: r.outcome,
        fromVersion: from.version,
        fromBuildId: from.buildId,
        ...(r.to ? { toVersion: r.to.version, toBuildId: r.to.buildId } : {}),
        ...(r.message ? { message: r.message } : {}),
      });
      return r;
    };
    if (!c.features.has(EXTENSION_RELOAD_FEATURE)) {
      return done({ ...base, outcome: "unsupported", message: "This TabAgent build cannot reload itself (it predates `tabagent extension reload`).", hint: EXTENSION_RELOAD_MANUAL_HINT });
    }
    const waitMs = this.d.waitMs ?? EXTENSION_RELOAD_WAIT_MS;
    const id = randomUUID();
    let acked = false;
    this.inFlight.add(c.browserId);
    try {
      const r = await new Promise<{ kind: "back"; conn: ReloadConn } | { kind: "refused"; error: string } | { kind: "timeout" }>((resolve) => {
        const check = () => {
          const n = this.d.current(c.browserId);
          if (n && n.ws !== c.ws) finish({ kind: "back", conn: n });
        };
        const off = this.d.onConnect(check);
        const timer = setTimeout(() => finish({ kind: "timeout" }), waitMs);
        const finish = (v: Parameters<typeof resolve>[0]) => {
          off();
          clearTimeout(timer);
          this.acks.delete(id);
          resolve(v);
        };
        this.acks.set(id, (ok, error) => {
          acked = true;
          if (!ok) finish({ kind: "refused", error: error || "The extension refused to reload." });
        });
        c.send({ type: "extension.reload", id });
      });
      if (r.kind === "back") return done({ ...base, outcome: "reloaded", to: { version: r.conn.version, buildId: r.conn.buildId } });
      if (r.kind === "refused") return done({ ...base, outcome: "failed", message: r.error, hint: EXTENSION_RELOAD_MANUAL_HINT });
      const secs = Math.round(waitMs / 1000);
      const message = acked
        ? `The extension started reloading but did not reconnect within ${secs} s. Check chrome://extensions: a build that fails to load shows its error there, and with Developer mode off Chrome unloads an unpacked extension instead of reloading it.`
        : `The extension did not answer the reload request within ${secs} s.`;
      return done({ ...base, outcome: "timeout", message, hint: EXTENSION_RELOAD_MANUAL_HINT });
    } finally {
      this.inFlight.delete(c.browserId);
    }
  }
}
