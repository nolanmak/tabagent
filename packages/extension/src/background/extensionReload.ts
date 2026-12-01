// #224 `tabagent extension reload`: the bridge asks on the paired socket; the worker acks, then reloads itself
// (chrome.runtime.reload() picks up an unpacked build's new files). Chrome-free: everything injected.
import { ExtensionReloadSchema } from "@tabagent/protocol";

/** Long enough for the ack to leave the socket before the worker goes away. */
export const RELOAD_DELAY_MS = 150;

export interface ExtensionReloadDeps {
  /** The bridge socket; false when it is not open (the reload still happens). */
  send(m: unknown): boolean;
  reload(): void;
  setTimeout(fn: () => void, ms: number): unknown;
}

/** Returns the bridge-message handler: true when the message was an extension.reload (valid or not). */
export function createExtensionReload(d: ExtensionReloadDeps) {
  let pending = false;
  return (msg: unknown): boolean => {
    if (!msg || typeof msg !== "object" || (msg as { type?: unknown }).type !== "extension.reload") return false;
    const r = ExtensionReloadSchema.safeParse(msg);
    if (!r.success) return true;
    d.send({ type: "extension.reloading", id: r.data.id, ok: true });
    if (pending) return true;
    pending = true;
    d.setTimeout(() => d.reload(), RELOAD_DELAY_MS);
    return true;
  };
}
