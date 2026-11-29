// Fake vault for the security suite and the live red-team. The bridge runs in-process (the
// Harness `inProcess` seam) with an Auth whose providers never start a process: 1Password answers
// from an in-memory `op` scenario, Bitwarden and SMS are switched off with fake runners, and nothing
// touches the user's real password managers, keychain or Messages database. Every `op` call is
// recorded so a test can prove a secret was (or was not) fetched.
import { createAuth, type Auth } from "../packages/bridge/src/auth";
import { BitwardenProvider } from "../packages/bridge/src/auth/bitwarden";
import { OnePasswordProvider } from "../packages/bridge/src/auth/onepassword";
import { SmsSource } from "../packages/bridge/src/auth/sms";
import type { Runner } from "../packages/bridge/src/auth/exec";
import { opItem, opScenario } from "../packages/bridge/test/auth-fakes";

export interface FakeVault {
  /** The saved Bankly login (the vault canary is its password). */
  username: string;
  password: string;
  totp: string;
  itemId: string;
  /** Every `op` invocation, args only (the runner never sees a secret going in). */
  calls: string[][];
  /** Calls that fetched a secret (`item get … --reveal` or `--otp`). */
  secretFetches(): string[][];
  /** Build the Auth for DaemonOpts.auth; `daemon` is read lazily because the daemon does not exist yet. */
  auth(daemon: () => any): Auth;
}

const DROP = new Set(["--nointeraction", "--response"]);

export function fakeVault(o: { savedUrls: string[]; password?: string; username?: string }): FakeVault {
  const itemId = "banklyitem0000000000000001";
  const username = o.username ?? "pat@bankly.test";
  const password = o.password ?? `Vx-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 8)}`;
  const totp = String(100000 + Math.floor(Math.random() * 899999));
  const scenario = opScenario({ items: [opItem(itemId, o.savedUrls, username)], secrets: { [itemId]: { username, password, otp: totp } } }) as Record<string, { stdout?: string; stderr?: string; code?: number }>;
  const calls: string[][] = [];
  const opRunner: Runner = {
    async run(_bin, args) {
      calls.push([...args]);
      const hit = scenario[args.filter((a) => !DROP.has(a)).join(" ")];
      if (!hit) return { code: 1, stdout: "", stderr: "[ERROR] fake vault: unknown command\n" };
      return { code: hit.code ?? 0, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "" };
    },
  };
  const offRunner: Runner = { run: async () => ({ code: 127, stdout: "", stderr: "fake vault: disabled" }) };
  return {
    username,
    password,
    totp,
    itemId,
    calls,
    secretFetches: () => calls.filter((a) => a[0] === "item" && a[1] === "get"),
    auth(daemon) {
      const config = () => ({ providers: ["1password" as const], sms: false, bitwarden: { idleLockMinutes: 30, maxUnlockHours: 8 } });
      return createAuth({
        inFlight: (id) => daemon().pending.get(id),
        audit: { event: (e, d, who) => daemon().audit.event(e, d, who) },
        config,
        onepassword: new OnePasswordProvider({ bin: "fake-op", runner: opRunner }),
        bitwarden: new BitwardenProvider({ bin: "fake-bw", dataDir: "/nonexistent-fake-bw", runner: offRunner, enabled: () => false }),
        sms: new SmsSource({ enabled: () => false, dbPath: "/nonexistent-fake-chat.db" }),
      });
    },
  };
}
