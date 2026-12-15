// Stage 0a (D9): the approvals page listener. A second HTTP server on 127.0.0.1:47617 (loopback only),
// published over HTTPS on this machine's tailnet name by `tailscale serve --bg --https=443
// http://127.0.0.1:47617`. It is bound only while a phone is paired or a pairing URL is live.
//
//   GET  /approve                     the approvals page
//   POST /approve/login/options       a login nonce            POST /approve/login        assertion -> 5-min session cookie
//   GET  /approve/prompts             (session) pending prompts
//   POST /approve/challenge           (session) {promptId, answer} -> single-use nonce bound to both
//   POST /approve/answer              {promptId, answer, credentialId, assertion} -> submit() on channel "passkey"
//   POST /approve/stop/challenge      (session) a stop nonce   POST /approve/stop         {credentialId, assertion} -> kill switch
//   GET  /pair/<ticket>               the pairing page         POST /pair/<ticket>/options | /finish
//
// Everything else is 404: no /v1, no /mcp, no /ext socket, no phone-link routes, no bearer tokens. Every
// request needs Host: <approvals.publicName>; API routes also need `x-tabagent-approve: 1`, and POSTs need
// Origin: https://<approvals.publicName> (a cross-site page can do neither without a preflight we never answer).
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { toTabAgentError } from "@tabagent/protocol";
import { pairEndedText, sessionEndedText, type ApprovalsBridge } from "./index";
import { TICKET_RE } from "./paired";
import { phoneApprovalsPage, phoneGonePage, phonePairPage } from "./phone-page";
import { APPROVALS_PORT } from "./phones";

export const SESSION_COOKIE = "tabagent_phone";
const MAX_BODY = 16_384;
const PAIR_ROUTE = /^\/pair\/([A-Za-z0-9_-]{43})(?:\/(options|finish|status))?$/;

export interface PublicListener {
  port: number;
  close(): Promise<void>;
}

function cookieOf(req: IncomingMessage, name: string): string {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "null");
  } catch {
    return null;
  }
}

export function createPublicApprovalsHandler(o: { bridge: ApprovalsBridge; log?: (m: string) => void }): RequestListener {
  const b = o.bridge;

  function send(res: ServerResponse, status: number, body: string = "", headers: Record<string, string> = {}) {
    if (res.headersSent) return;
    res.writeHead(status, {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "strict-transport-security": "max-age=31536000",
      ...(!headers["content-type"] ? { "content-type": "text/plain; charset=utf-8" } : {}),
      ...headers,
    });
    res.end(body);
  }
  function html(res: ServerResponse, status: number, render: (nonce: string) => string) {
    const nonce = randomBytes(16).toString("base64");
    send(res, status, render(nonce), {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    });
  }
  const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => send(res, status, JSON.stringify(body), { "content-type": "application/json", ...headers });
  const notFound = (res: ServerResponse) => send(res, 404, "Not found");

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const name = b.paired.config().publicName;
    const host = String(req.headers.host ?? "");
    // tailscale serve keeps the Host the phone sent: the bare name (or name:443).
    if (!name || (host !== name && host !== `${name}:443`)) return send(res, 403, "Forbidden");
    const url = new URL(req.url ?? "/", `https://${name}`);
    const path = url.pathname;

    const pm = PAIR_ROUTE.exec(path);
    if (path === "/approve" || (pm && !pm[2])) {
      if (req.method !== "GET") return notFound(res);
      if (pm) {
        if (b.paired.ticketValid(pm[1])) return html(res, 200, phonePairPage);
        const info = b.paired.ticketInfo(pm[1]);
        return html(res, info ? 410 : 404, (n) => phoneGonePage(n, pairEndedText(info?.state, info?.name)));
      }
      return html(res, 200, phoneApprovalsPage);
    }
    if (!pm && !path.startsWith("/approve/")) return notFound(res);
    if (req.headers["x-tabagent-approve"] !== "1") return send(res, 403, "Forbidden");
    if (req.method === "POST" && req.headers.origin !== `https://${name}`) return send(res, 403, "Forbidden");

    if (pm) {
      const [, ticket, action] = pm;
      if (!TICKET_RE.test(ticket)) return notFound(res);
      if (action === "status") {
        if (req.method !== "GET") return notFound(res);
        // The phone that finished polls this while the owner confirms the code at the machine.
        const info = b.paired.ticketInfo(ticket);
        return json(res, info ? 200 : 404, { state: info?.state ?? "unknown", message: info?.state === "finished" ? "Waiting for confirmation at the machine." : pairEndedText(info?.state, info?.name) });
      }
      if (req.method !== "POST") return notFound(res);
      if (action === "options") {
        const r = b.paired.registrationOptions(ticket);
        if (r.ok) return json(res, 200, r.options);
        return json(res, r.state ? 409 : 404, { ok: false, state: r.state ?? "unknown", error: { code: r.state ? "BAD_REQUEST" : "NOT_FOUND", message: pairEndedText(r.state) } });
      }
      const body = await readJson(req);
      const r = b.finishPairing(ticket, body);
      return r.ok
        ? json(res, 202, { ok: true, state: "finished", code: r.code })
        : json(res, r.status, { ok: false, error: { code: r.status === 404 ? "NOT_FOUND" : "PERMISSION_DENIED", message: r.message } });
    }

    const sess = () => b.paired.session(cookieOf(req, SESSION_COOKIE));
    const session = () => {
      const x = sess();
      return "phone" in x ? x : null;
    };
    const unauth = () => {
      const x = sess();
      const reason = "ended" in x ? x.ended : "none";
      return json(res, 401, { ok: false, reason, error: { code: "UNAUTHORIZED", message: sessionEndedText(reason) } });
    };

    if (path === "/approve/login/options" && req.method === "POST") {
      const n = b.paired.issue("login", "login");
      return n ? json(res, 200, n) : notFound(res);
    }
    if (path === "/approve/login" && req.method === "POST") {
      const r = b.login(await readJson(req));
      if (!r.ok) return json(res, 403, { ok: false, error: { code: "PERMISSION_DENIED", message: r.message } });
      return send(res, 204, "", { "set-cookie": `${SESSION_COOKIE}=${r.cookie}; Path=/approve; HttpOnly; Secure; SameSite=Strict; Max-Age=${r.maxAgeSec}` });
    }
    if (path === "/approve/prompts" && req.method === "GET") {
      if (!session()) return unauth();
      return json(res, 200, { prompts: b.remoteList(), now: Date.now() });
    }
    if (path === "/approve/challenge" && req.method === "POST") {
      if (!session()) return unauth();
      const body = (await readJson(req)) as { promptId?: unknown; answer?: unknown } | null;
      const r = b.passkeyChallenge(body?.promptId, body?.answer);
      return "publicKey" in r ? json(res, 200, { publicKey: r.publicKey, expiresAt: r.expiresAt }) : json(res, b.status(r), r);
    }
    if (path === "/approve/answer" && req.method === "POST") {
      const body = (await readJson(req)) as { promptId?: unknown; answer?: unknown; credentialId?: unknown; assertion?: unknown } | null;
      const r = await b.passkeyAnswer(body?.promptId, body?.answer, body?.credentialId, body?.assertion);
      return json(res, b.status(r), r);
    }
    if (path === "/approve/stop/challenge" && req.method === "POST") {
      if (!session()) return unauth();
      const n = b.paired.issue("stop", "stop");
      return n ? json(res, 200, n) : notFound(res);
    }
    if (path === "/approve/stop" && req.method === "POST") {
      const body = (await readJson(req)) as { credentialId?: unknown; assertion?: unknown } | null;
      const r = await b.passkeyStop(body?.credentialId, body?.assertion);
      return json(res, r.ok ? 200 : r.status, r.ok ? { ok: true, alreadyPaused: r.alreadyPaused } : { ok: false, error: r.error });
    }
    return notFound(res);
  }

  return (req, res) => {
    handle(req, res).catch((err) => {
      o.log?.(`approvals: page request failed (${toTabAgentError(err).code})`);
      send(res, (err as Error)?.message === "too large" ? 413 : 500, "Error");
    });
  };
}

/** Bind on 127.0.0.1 only: `tailscale serve` is what puts it on the tailnet, over HTTPS. */
export async function startPublicListener(handler: RequestListener, port = APPROVALS_PORT): Promise<PublicListener> {
  const server = createServer(handler);
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.on("upgrade", (_req, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return {
    port: (server.address() as { port: number }).port,
    close: () =>
      new Promise<void>((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      }),
  };
}
