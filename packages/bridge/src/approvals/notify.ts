// Stage 0a: the prompt notification (D10). One best-effort Discord post per new prompt. It carries no
// capability: the URL is the same for every prompt and approves nothing by itself, so the post never holds
// a token, cookie, nonce, pairing URL or one-time link. Mentions are switched off.
import type { MirroredPrompt } from "@tabagent/protocol";

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** `TabAgent on <label>: <tool> on <origin>. <N>s left. https://<name>/approve` */
export function notifyText(p: Pick<MirroredPrompt, "tool" | "origin" | "expires">, o: { machineLabel: string; publicName: string; now: number }): string {
  const left = Math.max(0, Math.round((p.expires - o.now) / 1000));
  return `TabAgent on ${clip(o.machineLabel, 60)}: ${clip(p.tool, 80)} on ${clip(p.origin || "(no site)", 200)}. ${left}s left. https://${o.publicName}/approve`;
}

/** Discord webhook body: content only, and no @everyone/@here/role/user pings whatever the text says. */
export function notifyPayload(text: string): { content: string; allowed_mentions: { parse: never[] } } {
  return { content: text, allowed_mentions: { parse: [] } };
}

export async function postNotify(url: string, body: unknown): Promise<void> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000), redirect: "error" });
  if (!r.ok) throw new Error(`webhook answered ${r.status}`);
}
