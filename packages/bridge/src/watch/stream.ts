import { setTimeout as sleep } from "node:timers/promises";
import type { RestOpts } from "../client";
import { createSseParser, nextBackoff, type SseEvent } from "../inbox-client";
import { terminalText } from "./terminal";

export function liveRequest(opts: RestOpts, path: string, signal: AbortSignal, accept = "application/json"): Promise<Response> {
  return fetch(`http://127.0.0.1:${opts.port}${path}`, {
    headers: { authorization: `Bearer ${opts.token}`, "x-tabagent-client": "tabagent watch", accept },
    redirect: "error",
    signal,
  });
}

export async function liveError(response: Response): Promise<Error> {
  const body = await response.json().catch(() => null);
  const detail = [body?.error?.code, body?.error?.message, body?.error?.hint].map(terminalText).filter(Boolean);
  return new Error(detail.length ? detail.join(" · ") : `Live view returned HTTP ${response.status}`);
}

export interface LiveSession {
  sessionId: string;
  label: string;
  rename?: string;
  runId?: string;
  runLabel?: string;
  lastActedAt?: number;
  viewers?: number;
}

export async function liveSessions(opts: RestOpts, signal: AbortSignal): Promise<LiveSession[]> {
  const response = await liveRequest(opts, "/v1/live/sessions", signal);
  if (!response.ok) throw await liveError(response);
  const body = await response.json();
  const rows = Array.isArray(body) ? body : body.sessions ?? body.result?.sessions ?? body.result;
  if (!Array.isArray(rows)) throw new Error("Invalid live session list");
  return rows.filter((row) => typeof row?.sessionId === "string");
}

export async function watchStream(
  opts: RestOpts,
  query: URLSearchParams,
  signal: AbortSignal,
  onEvent: (event: SseEvent) => boolean,
  onDisconnect: () => void,
): Promise<void> {
  let delay: number | undefined;
  while (!signal.aborted) {
    const started = Date.now();
    const response = await liveRequest(opts, `/v1/live?${query}`, signal, "text/event-stream").catch(() => undefined);
    if (response && !response.ok && response.status < 500 && response.status !== 429) throw await liveError(response);
    if (response?.status === 501) throw await liveError(response);
    if (response?.ok && !response.headers.get("content-type")?.startsWith("text/event-stream")) {
      await response.body?.cancel();
      throw new Error("The bridge did not return a live event stream");
    }
    if (response?.ok && response.body) {
      let finished = false;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const feed = createSseParser((event) => {
        if (!finished) finished = onEvent(event);
      });
      try {
        while (!finished && !signal.aborted) {
          const chunk = await reader.read().catch(() => undefined);
          if (!chunk || chunk.done) break;
          feed(decoder.decode(chunk.value, { stream: true }));
        }
        if (finished) return;
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    } else {
      await response?.body?.cancel().catch(() => {});
    }
    if (signal.aborted) return;
    onDisconnect();
    delay = nextBackoff(Date.now() - started >= 30_000 ? undefined : delay);
    await sleep(delay, undefined, { signal }).catch(() => {});
  }
}
