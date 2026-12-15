// #69 run manifest: ask the bridge for the SHA-256 of a completed workflow download
// (workflow.hash -> workflow.hashed). Resolves null when the bridge is offline, too old to
// advertise the feature, slow, or cannot hash the file; the caller decides what that means.
import { WORKFLOW_HASH_FEATURE } from "@tabagent/protocol";

type Sender = (msg: unknown) => boolean;
let sender: Sender | null = null;
let features: () => readonly string[] = () => [];
const waiting = new Map<string, { resolve: (sha256: string | null) => void; timer: ReturnType<typeof setTimeout> }>();

/** index.ts wires the bridge socket and its advertised features here. */
export function setWorkflowHashSender(fn: Sender, bridgeFeatures: () => readonly string[]) {
  sender = fn;
  features = bridgeFeatures;
}

export function hashWorkflowDownload(filename: string, bytes?: number, timeoutMs = 15_000): Promise<string | null> {
  if (!sender || !features().includes(WORKFLOW_HASH_FEATURE)) return Promise.resolve(null);
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    if (!sender!({ type: "workflow.hash", id, filename, ...(typeof bytes === "number" ? { bytes } : {}) })) return resolve(null);
    const timer = setTimeout(() => {
      waiting.delete(id);
      resolve(null);
    }, timeoutMs);
    waiting.set(id, { resolve, timer });
  });
}

/** Called by index.ts for every {type:"workflow.hashed"} message. */
export function onWorkflowHashed(msg: { id: string; sha256?: string }) {
  const w = waiting.get(msg.id);
  if (!w) return;
  waiting.delete(msg.id);
  clearTimeout(w.timer);
  w.resolve(msg.sha256 ?? null);
}
