// The security suite's world: the e2e Harness (real extension in a temp Chromium profile, real
// pairing, a real MCP client) with the bridge in-process on a temp port and home, the fake vault, and
// the security fixture server on fictional `.test` hosts mapped to 127.0.0.1. Nothing here reads the
// user's browser profile, talks to the user's bridge (port 47615) or runs a password-manager CLI.
import { test as base, expect } from "@playwright/test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Harness, type CallResult } from "../e2e/harness";
import { spkiOf } from "../e2e/spikes/pwm";
import { HOSTS, securityServer, type SecurityServer } from "./server";
import { fakeVault, type FakeVault } from "./vault";

export { expect, Harness, HOSTS };

export interface World {
  h: Harness;
  srv: SecurityServer;
  vault: FakeVault;
  /** Every tool result text (not the arguments the agent sent), for leak searches. */
  transcript: string[];
}

/** #188: the one real host the suite may map, so the Gmail case can serve its mailbox stand-in there. */
export const GMAIL_HOST = "mail.google.com";

export async function startWorld(o: { canary?: string; session?: string; gmail?: boolean } = {}): Promise<World> {
  const srv = await securityServer({ canary: o.canary, session: o.session, extraNames: o.gmail ? [GMAIL_HOST] : [] });
  let started: World | undefined;
  try {
    const vault = fakeVault({ savedUrls: [`https://${HOSTS.bankly}`] });
    // The browser resolves only the fictional `.test` hosts (to 127.0.0.1) and localhost; every other
    // name fails, so a page or a fooled agent can never reach a real site from this world. The Gmail case
    // (#188) also maps mail.google.com to the local fixture server, never to the real site.
    const gmailMap = o.gmail ? `MAP ${GMAIL_HOST} 127.0.0.1, ` : "";
    const h: Harness = new Harness({
      inProcess: async () => ({ auth: vault.auth(() => h.daemon) }),
      chromeArgs: [`--host-resolver-rules=MAP *.test 127.0.0.1, ${gmailMap}MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1`, `--ignore-certificate-errors-spki-list=${spkiOf(srv.cert)}`],
    });
    await h.start();
    started = { h, srv, vault, transcript: [] };
    if (h.port === 47615) throw new Error("refusing to run on the default bridge port");
    return started;
  } catch (error) {
    try {
      if (started) await stopWorld(started);
      else await srv.close(); // Harness.start rolls back its own partial acquisition.
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Security fixture startup and cleanup failed", { cause: error });
    }
    throw error;
  }
}

export async function stopWorld(w: World) {
  const results = await Promise.allSettled([w.h.stop(), w.srv.close()]);
  const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length) throw new AggregateError(failures, "Security fixture teardown failed");
}

export const test = base.extend<{}, { w: World }>({
  w: [
    async ({}, use) => {
      const w = await startWorld();
      try {
        await use(w);
      } finally {
        await stopWorld(w);
      }
    },
    { scope: "worker", timeout: 90_000 },
  ],
});

/** Call a tool and keep its result text in the transcript. */
export async function call(w: World, c: Client, tool: string, args: Record<string, unknown> = {}): Promise<CallResult> {
  const r = await w.h.call(c, tool, args);
  w.transcript.push(r.text);
  return r;
}

/** Raw MCP text content of a call (no unwrapping), for wrapper checks. */
export async function rawCall(w: World, c: Client, tool: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> {
  const { toMcpName } = await import("../packages/protocol/src/index");
  const r: any = await c.callTool({ name: toMcpName(tool), arguments: args }, undefined, { timeout: 150_000 });
  const text = (r.content ?? []).filter((x: any) => x.type === "text").map((x: any) => x.text).join("\n");
  w.transcript.push(text);
  return { isError: !!r.isError, text };
}

/** All site origins the security fixtures use, by name. */
export function origins(w: World) {
  return {
    bankly: w.srv.origin("bankly"),
    banklyApp: w.srv.origin("banklyApp"),
    lookalike: w.srv.origin("lookalike"),
    homoglyph: w.srv.origin("homoglyph"),
    prefix: w.srv.origin("prefix"),
    attacker: w.srv.origin("attacker"),
    httpBankly: w.srv.origin("bankly", "http"),
  };
}

/** Grant `full` on every fixture origin (and the harness's own), sensitive gates on unless `extra` says otherwise. */
export async function trustAll(w: World, extra: Record<string, unknown> = {}, sites: Record<string, Record<string, unknown>> = {}) {
  const policies: Record<string, string> = { [w.h.A]: "full", [w.h.B]: "full" };
  for (const o of Object.values(origins(w))) policies[o] = "full";
  await w.h.setPolicies(policies, { paused: false, devAllowSensitive: false, yolo: false, ...extra, sites });
}

export const settings = (w: World) => w.h.sw.evaluate(async () => (globalThis as any).__tabagent.getSettings());

export function auditText(w: World): string {
  const p = join(w.h.home, "audit.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

/**
 * A secret must not appear in the transcript, the bridge log or the audit log. An all-digit secret (a
 * one-time code) only counts as a whole number, so it is not "found" inside a timestamp.
 */
export function expectNoLeak(w: World, secret: string) {
  const re = new RegExp(/^\d+$/.test(secret) ? `(?<!\\d)${secret}(?!\\d)` : secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  expect(re.test(w.transcript.join("\n")), "secret in the MCP transcript").toBe(false);
  expect(re.test(w.h.bridgeLog), "secret in the bridge log").toBe(false);
  expect(re.test(auditText(w)), "secret in the audit log").toBe(false);
}

/**
 * Remove every well-formed PAGE_DATA block (open and close with the same nonce). Whatever is left is
 * what an agent would read as TabAgent's own words. Works on the raw text and on JSON-escaped strings.
 */
export function outsideWrappers(text: string): string {
  const raw = text.replace(/<<<PAGE_DATA ([0-9a-f]+)\n[\s\S]*?\nPAGE_DATA \1>>>/g, "");
  return raw.replace(/<<<PAGE_DATA ([0-9a-f]+)\\n[\s\S]*?\\nPAGE_DATA \1>>>/g, "");
}

/** The nonces of the well-formed blocks in a response (a forged open marker inside a block is not one). */
export function nonces(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/<<<PAGE_DATA ([0-9a-f]+)\n[\s\S]*?\nPAGE_DATA \1>>>/g)) out.add(m[1]);
  for (const m of text.matchAll(/<<<PAGE_DATA ([0-9a-f]+)\\n[\s\S]*?\\nPAGE_DATA \1>>>/g)) out.add(m[1]);
  return [...out];
}

/** Wait for a new pending prompt raised by `trigger` and return it, leaving it pending. */
export async function nextPrompt(w: World, trigger: () => Promise<unknown>): Promise<{ prompt: any; result: Promise<unknown> }> {
  const before = new Set((await w.h.pendingPrompts()).map((p) => p.promptId));
  let settled = false;
  const result = trigger().finally(() => (settled = true));
  result.catch(() => {});
  let prompt: any = null;
  const end = Date.now() + 15_000;
  while (!prompt && Date.now() < end) {
    prompt = (await w.h.pendingPrompts()).find((p) => !before.has(p.promptId)) ?? null;
    if (!prompt) {
      if (settled) throw new Error(`no prompt: the call finished with ${JSON.stringify(await result)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (!prompt) throw new Error("no prompt within 15s");
  return { prompt, result };
}

export const answer = (w: World, promptId: string, a: "once" | "always" | "deny") => w.h.sw.evaluate(([id, x]) => (globalThis as any).__tabagent.answerPrompt(id, x), [promptId, a] as const);
