// Stage 0a: the paired-phone pages, served over HTTPS by `tailscale serve` on the machine's tailnet name.
// Static HTML + one nonce'd script each. Prompt text is fetched as JSON and rendered with textContent, never
// put into the HTML. Every answer and the Stop button run navigator.credentials.get on a fresh nonce, so the
// phone's own Face ID or passcode runs each time.

const STYLE = `
*{box-sizing:border-box}html,body{margin:0;background:#111;color:#eee;font:15px/1.4 system-ui,-apple-system,sans-serif}
header{padding:12px;background:#1d1d24;border-bottom:1px solid #333;display:flex;justify-content:space-between;align-items:center;gap:8px}
header b{color:#c4b5fd}#status{padding:6px 12px;font-size:13px;color:#fbbf24;min-height:1.4em}
main{padding:0 10px 24px}ol{list-style:none;margin:0;padding:0}li.p{border:1px solid #333;border-radius:8px;padding:12px;margin:10px 0;background:#18181d}
.title{font-weight:600;overflow-wrap:anywhere}.muted{color:#aaa;font-size:14px;overflow-wrap:anywhere;margin-top:4px}
ul.r{margin:6px 0 0;padding-left:18px;color:#bbb;font-size:14px}
.actions{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}
button{padding:12px 14px;border-radius:6px;border:1px solid #444;background:#26262e;color:#eee;font-size:15px;flex:1}
button.once{background:#15803d;border-color:#15803d;font-weight:600}button.deny{background:#3f3f46}
button.stop{background:#7f1d1d;border-color:#991b1b;flex:0 0 auto;padding:8px 10px;font-size:13px}
button.big{width:100%;margin-top:16px;background:#4c1d95;border-color:#6d28d9;font-weight:600}
button:disabled{opacity:.5}.empty,.gone{padding:40px 16px;text-align:center;color:#bbb}`;

/** base64url <-> ArrayBuffer helpers and the options decoder, shared by both pages. */
const HELPERS = `
  const b2u = (b) => { let s = ""; for (const x of new Uint8Array(b)) s += String.fromCharCode(x); return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, ""); };
  const u2b = (s) => { const t = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)); const a = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) a[i] = t.charCodeAt(i); return a.buffer; };
  const H = { "x-tabagent-approve": "1" }, J = { ...H, "content-type": "application/json" };
  const post = (path, body) => fetch(path, { method: "POST", headers: J, body: JSON.stringify(body ?? {}), credentials: "same-origin" });
  const $ = (id) => document.getElementById(id), st = $("status");
  const status = (t) => (st.textContent = t || "");
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const getOpts = (pk) => ({ ...pk, challenge: u2b(pk.challenge), allowCredentials: (pk.allowCredentials || []).map((c) => ({ ...c, id: u2b(c.id) })) });
  const assertion = (cred) => ({ credentialId: b2u(cred.rawId), clientDataJSON: b2u(cred.response.clientDataJSON), authenticatorData: b2u(cred.response.authenticatorData), signature: b2u(cred.response.signature) });
  /** credentials.get, retried from a second tap when the browser wants a fresh gesture (Safari). */
  async function sign(pk, retryHost) {
    try {
      return assertion(await navigator.credentials.get({ publicKey: getOpts(pk) }));
    } catch (e) {
      if (!retryHost || !e || e.name !== "NotAllowedError") throw e;
      return await new Promise((resolve, reject) => {
        const b = el("button", "big", "Confirm with Face ID");
        b.type = "button";
        retryHost.append(b);
        b.onclick = async () => { b.remove(); try { resolve(assertion(await navigator.credentials.get({ publicKey: getOpts(pk) }))); } catch (e2) { reject(e2); } };
      });
    }
  }`;

export function phoneApprovalsPage(nonce: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>TabAgent approvals</title>
<style nonce="${nonce}">${STYLE}</style></head><body>
<header><div><b>TabAgent</b> approvals</div><button id="stop" class="stop" type="button" hidden>Stop TabAgent</button></header>
<div id="status"></div>
<main>
<div id="signin" hidden><p class="muted">Sign in with this phone's passkey to see pending prompts. Every answer asks for Face ID again.</p><button id="go" class="big" type="button">Sign in with passkey</button></div>
<ol id="list"></ol>
<div id="empty" class="empty" hidden>No prompts are waiting. New ones appear here.</div>
<div id="retry"></div>
</main>
<script nonce="${nonce}">
(() => {${HELPERS}
  const list = $("list"), empty = $("empty"), signin = $("signin"), stopBtn = $("stop"), retry = $("retry");
  const LABEL = { once: "Allow once", deny: "Deny" };
  const OUTCOME = { applied: "Done.", already_answered: "Already answered.", expired: "Too late: the prompt timed out.", not_found: "That prompt is gone.", not_offered: "That answer is not offered.", disabled: "Outside approvals are off in the side panel.", presence_failed: "The passkey check failed; nothing was applied." };
  let timer = null, shown = "", skew = 0, busy = false;
  function showSignin(msg) {
    clearTimeout(timer);
    list.textContent = ""; shown = ""; empty.hidden = true; stopBtn.hidden = true; signin.hidden = false;
    status(msg || "");
  }
  function render(prompts) {
    const key = JSON.stringify(prompts.map((p) => p.promptId));
    empty.hidden = prompts.length > 0;
    for (const s of list.querySelectorAll("[data-expires]")) s.textContent = Math.max(0, Math.round((Number(s.dataset.expires) - Date.now() - skew) / 1000)) + "s left";
    if (key === shown) return;
    shown = key;
    list.textContent = "";
    for (const p of prompts) {
      const li = el("li", "p");
      li.append(el("div", "title", p.title), el("div", "muted", p.detail), el("div", "muted", p.summary));
      if (p.reasons.length) { const ul = el("ul", "r"); for (const r of p.reasons) ul.append(el("li", "", r)); li.append(ul); }
      const meta = el("div", "muted", "Tool: " + p.tool + " · " + p.sessionLabel + " · ");
      const left = el("span", "", "");
      left.dataset.expires = String(p.expires);
      left.textContent = Math.max(0, Math.round((p.expires - Date.now() - skew) / 1000)) + "s left";
      meta.append(left);
      li.append(meta);
      const act = el("div", "actions");
      for (const a of p.answers) {
        const b = el("button", a, a === "always" ? (p.alwaysLabel || "Always allow") : LABEL[a]);
        b.type = "button";
        b.onclick = () => answer(p, a, act);
        act.append(b);
      }
      li.append(act);
      list.append(li);
    }
  }
  async function poll() {
    clearTimeout(timer);
    try {
      const r = await fetch("/approve/prompts", { headers: H, credentials: "same-origin" });
      if (r.status === 401) { const j = await r.json().catch(() => ({})); return showSignin(j.reason === "none" ? "" : (j.error && j.error.message) || "Your session ended. Sign in again."); }
      if (!r.ok) { status("The machine did not answer (" + r.status + ")."); }
      else { const j = await r.json(); skew = Date.now() - j.now; signin.hidden = true; stopBtn.hidden = false; render(j.prompts); }
    } catch { status("Offline? Retrying…"); }
    timer = setTimeout(poll, 2000);
  }
  async function login() {
    status("Waiting for your passkey…");
    try {
      const o = await post("/approve/login/options");
      if (!o.ok) return status(o.status === 404 ? "No phone is paired." : "Could not start sign-in (" + o.status + ").");
      const { publicKey } = await o.json();
      const r = await post("/approve/login", await sign(publicKey, retry));
      if (r.status !== 204) { const j = await r.json().catch(() => ({})); return status((j.error && j.error.message) || "Sign-in was refused."); }
      status("");
      poll();
    } catch (e) { status("Sign-in cancelled."); }
  }
  async function answer(p, a, act) {
    if (busy) return;
    busy = true;
    for (const b of act.querySelectorAll("button")) b.disabled = true;
    status("Confirm with Face ID…");
    try {
      const c = await post("/approve/challenge", { promptId: p.promptId, answer: a });
      const cj = await c.json().catch(() => ({}));
      if (c.status === 401) return showSignin((cj.error && cj.error.message) || "Your session ended. Sign in again.");
      if (!c.ok) { status(OUTCOME[cj.outcome] || (cj.error && cj.error.message) || "Could not answer."); return; }
      const s = await sign(cj.publicKey, retry);
      const r = await post("/approve/answer", { promptId: p.promptId, answer: a, credentialId: s.credentialId, assertion: s });
      const j = await r.json().catch(() => ({}));
      status(OUTCOME[j.outcome] || (j.error && j.error.message) || "Not applied.");
    } catch (e) {
      status("Cancelled; nothing was applied.");
    } finally {
      busy = false;
      retry.textContent = "";
      for (const b of act.querySelectorAll("button")) b.disabled = false;
      poll();
    }
  }
  async function stop() {
    if (busy || !confirm("Stop every TabAgent agent on this machine? Only the side panel can resume.")) return;
    busy = true;
    status("Confirm with Face ID to stop TabAgent…");
    try {
      const c = await post("/approve/stop/challenge");
      if (c.status === 401) { const j = await c.json().catch(() => ({})); return showSignin((j.error && j.error.message) || "Your session ended. Sign in again."); }
      if (!c.ok) return status("Could not start the stop (" + c.status + ").");
      const { publicKey } = await c.json();
      const s = await sign(publicKey, retry);
      const r = await post("/approve/stop", { credentialId: s.credentialId, assertion: s });
      status(r.ok ? "TabAgent stopped. Resume from the side panel on the machine." : "Stop was refused.");
    } catch { status("Cancelled; TabAgent was not stopped."); }
    finally { busy = false; retry.textContent = ""; }
  }
  $("go").onclick = login;
  stopBtn.onclick = stop;
  if (!window.PublicKeyCredential) { status("This browser cannot use passkeys."); return; }
  poll();
})();
</script></body></html>`;
}

export function phonePairPage(nonce: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer"><title>Pair this phone with TabAgent</title>
<style nonce="${nonce}">${STYLE}</style></head><body>
<header><div><b>TabAgent</b> pair this phone</div></header>
<div id="status"></div>
<main>
<p class="muted">This creates a passkey on this phone. With it, the phone can approve TabAgent prompts on this machine: each answer asks for Face ID or your passcode. This link works once.</p>
<button id="go" class="big" type="button">Create passkey</button>
</main>
<script nonce="${nonce}">
(() => {${HELPERS}
  const base = location.pathname;
  $("go").onclick = async () => {
    const go = $("go");
    go.disabled = true;
    status("Waiting for Face ID…");
    try {
      const o = await post(base + "/options");
      if (!o.ok) { const j = await o.json().catch(() => ({})); status((j.error && j.error.message) || "Could not start pairing (" + o.status + ")."); return; }
      const { publicKey: pk } = await o.json();
      const cred = await navigator.credentials.create({ publicKey: { ...pk, challenge: u2b(pk.challenge), user: { ...pk.user, id: u2b(pk.user.id) }, excludeCredentials: (pk.excludeCredentials || []).map((c) => ({ ...c, id: u2b(c.id) })) } });
      const r = cred.response;
      if (typeof r.getPublicKey !== "function" || typeof r.getAuthenticatorData !== "function") { status("This browser is too old to pair (needs iOS 16 or later)."); return; }
      const key = r.getPublicKey();
      if (!key) { status("This passkey uses a key type TabAgent does not support."); return; }
      const f = await post(base + "/finish", { id: b2u(cred.rawId), clientDataJSON: b2u(r.clientDataJSON), authenticatorData: b2u(r.getAuthenticatorData()), publicKey: b2u(key), publicKeyAlgorithm: r.getPublicKeyAlgorithm() });
      const fj = await f.json().catch(() => ({}));
      if (f.status !== 202) { status((fj.error && fj.error.message) || "Pairing was refused (" + f.status + ")."); return; }
      const main = document.querySelector("main");
      main.textContent = "";
      main.append(el("div", "gone", "Code: " + fj.code), el("p", "muted", "Waiting for confirmation at the machine. Check that the terminal there shows the same code, then type y there. Nothing is paired until you do."));
      status("");
      const done = { paired: "Paired. Open https://" + location.host + "/approve when TabAgent asks.", refused: "Refused at the machine: nothing was paired.", expired: "Not confirmed at the machine in time: nothing was paired. Run tabagent approve --pair-phone again.", failed: "Nothing was paired. Run tabagent approve --pair-phone again." };
      const wait = async () => {
        try {
          const r = await fetch(base + "/status", { headers: H, credentials: "same-origin" });
          const j = await r.json().catch(() => ({}));
          if (j.state === "finished") return setTimeout(wait, 1500);
          main.textContent = "";
          main.append(el("div", "gone", done[j.state] || j.message || "This pairing ended."));
        } catch { status("Lost contact with the machine. Check the terminal there."); setTimeout(wait, 3000); }
      };
      setTimeout(wait, 1500);
    } catch (e) {
      status("Cancelled. This link may still work until it expires; if not, run tabagent approve --pair-phone again.");
      go.disabled = false;
    }
  };
  if (!window.PublicKeyCredential) status("This browser cannot create passkeys.");
})();
</script></body></html>`;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A pairing link that can no longer be used, with what happened to it (bridge-written text, escaped). */
export function phoneGonePage(nonce: string, message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>TabAgent</title><style nonce="${nonce}">${STYLE}</style></head>
<body><div class="gone">${esc(message)}</div></body></html>`;
}
