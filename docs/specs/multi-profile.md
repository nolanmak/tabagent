# Spec: several Chrome profiles on one bridge

Status: implementation spec, 2026-11-30. Decisions D1-D5 are owner-approved; MP-numbered items are the
implementation choices that follow from them. Amended 2026-12-03 (#248): D2 and MP3 allow an explicit,
owner-approved profile switch (MP3a).

## Problem

The bridge accepts one extension connection. `Daemon.onHello` refuses a second extension ID ("v1 allows one
connection"), and because the manifest pins a `key`, every Chrome profile runs the extension under the **same**
extension ID. So a second profile does not get refused; it *replaces* the first (newest socket wins, D4 of the
original design), the first reconnects and replaces the second, and the two flap. In practice a user can only
let agents drive one Chrome profile at a time, and the bridge's state (`this.ext`, the prompt mirror, agent
pushes, recording config) assumes there is exactly one browser.

The goal is **simultaneous use on one machine**: several Chrome profiles are connected at once, and different
agent sessions drive different profiles in parallel (session A fills a form in profile "work" while session B
reads a page in profile "personal") with no blocking, no cross-talk and no confusion about which tab belongs
to whom.

## Terms

- **Browser**: one Chrome profile's TabAgent extension, as the bridge sees it. Identified by `browserId`.
- **browserId**: a random UUID the extension generates once and keeps in that profile's `chrome.storage.local`
  (each profile has its own storage, so each profile has its own id). Legacy extensions have none (MP6).
- **Connection**: the live WebSocket of a browser. A browser has at most one current connection.
- **Name**: the human label of a browser (D1). Not unique, not an identifier.
- **Binding**: the browser a session's calls go to. It changes only by an approved switch (MP3a); otherwise it
  is fixed for the session's lifetime (D2).
- **Default browser**: where an unbound session goes when it names no profile (D2).
- **First connected**: among the browsers connected right now, the one whose connection is oldest. A browser
  that reconnects by replacing its own socket keeps its place; one that fully disconnected and came back goes last.
- **Session**: as today (D8 of the original design): one per MCP HTTP connection, one per stdio proxy, one per
  REST credential + `x-tabagent-session`. It ends on `/v1/session/end`, MCP close, or 30 min REST idle; its
  binding is dropped then. The `session.end` tool releases tabs but does not unbind.

## Decisions

| # | Decision | Why |
|---|---|---|
| D1 | One bridge, many browsers. Each profile's extension pairs separately with its own single-use pairing code (the existing flow, once per profile). Each connection is a browser with a stable `browserId` and a display `name`: a label the user typed in the side panel, else the profile's signed-in email via `chrome.identity.getProfileUserInfo` when available, else `Profile <first 8 of browserId>` (#227 put the label first: the email is now asked for at pairing and must not override an explicit label). | One daemon, one port, one config and one audit log stay simple to run; per-profile pairing keeps a profile the user never paired from being driven. A stable id (not the name) lets the bridge survive renames and service-worker restarts. |
| D2 | Agents choose. A new tool `browsers` lists `id, name, connected, isDefault, tabCount`. `tabs` (any action, typically `new`) and the start of a session accept an optional `profile` (name or id). With no profile, the session uses the default browser: the owner-set default (side panel or `tabagent profiles default <name>`), else the first connected browser. A session is bound to one browser; every call routes to that browser's socket. If the bound browser disconnects, calls fail with a clear error; there is no fallback to another profile. **Amendment (#248):** the binding changes only when the agent asks for it explicitly (`browsers {action: "switch", profile}`) and the owner approves it in the target profile's side panel, or YOLO is on there (MP3a). | An agent working in "work" must never silently continue in "personal" (other cookies, other accounts). Binding once and failing loudly is the only safe *implicit* behavior. The amendment keeps that guarantee: a switch is never implicit (no fallback, no default, no `tabs {profile}` side effect), the owner sees and approves each one in the profile being entered, and each is audited. Without it, a session that needed a second profile was stuck, and helper subagents sharing their parent's `tabagent mcp` process (one session) could not use another profile at all. |
| D3 | Tab ids are namespaced per browser: the bridge keys anything tab-scoped by `(browserId, tabId)`. Tool input and output keep plain numeric `tabId`s, which always mean "in this session's browser". | Chrome tab ids are per profile process and collide across profiles. Agents keep the simple numbers they already use. |
| D4 | Auth, the vault (Bitwarden) and the denylist stay global in v1. Every audit line records `browserId` and `browserName` when the call or event is tied to a browser. | One vault login and one denylist are what the owner runs today; per-profile versions are a later choice. The audit must say which profile acted. |
| D5 | UI: the side panel shows the profile name (on the Agents panel and on session rows) when more than one browser is connected; `tabagent status` lists every connected browser. With one profile everything looks and behaves exactly as today. | Names are noise with one profile and essential with two. |

### Implementation decisions

- **MP1. Pairing per browser, one bridge secret.** Each browser needs its own pairing code (codes stay single
  use, 30 min, 5 wrong tries). On success the welcome hands back the bridge secret as today, so all browsers
  share one credential in v1. *Why:* D4 keeps auth global, and the secret is also the owner's local REST
  credential; per-browser secrets would need a config migration and buy little on a single-user machine.
  The `browserId` is not a credential: it only selects a connection slot, and it is only honored after the
  secret or a pairing code was accepted.
- **MP2. The connection key.** The bridge keeps `browsers: Map<browserId, Conn>`. A hello whose `browserId`
  matches a live connection replaces it (the reload rule of the original D4, now per browser). A hello with a
  new `browserId` adds a connection; existing ones are untouched.
- **MP3. Session binding.** A session is unbound until its first call that must reach a browser (any
  `handledBy: "extension"` tool). Bridge-handled tools (`browsers`, `task.*`) never bind. The binding comes
  from, in order:
  1. the `profile` param of that first `tabs` call;
  2. the session's requested browser: header `x-tabagent-browser` (REST, CLI, stdio proxy via
     `tabagent mcp --browser <name>` or `TABAGENT_BROWSER`) or `?browser=` on the MCP HTTP URL;
  3. the default browser.

  Once bound, a `tabs` call whose `profile` resolves to a different browser fails with `BAD_REQUEST`
  ("This session is bound to <name>; to use <other>, call browsers {action: "switch", profile: <other>} first").
  It never switches by itself (MP3a). Passing the bound browser again is fine.
  *Why `browser` for the header and flag:* `--profile`, `?profile=` and `TABAGENT_PROFILE` already select MCP
  tool profiles (core, forms, ...); reusing the word there would break existing setups. The tool param stays
  `profile` (D2), because that is the word agents and users use for a Chrome profile.
- **MP3a. Switching profiles (#248, amends D2/MP3).** `browsers {action: "switch", profile}` (bridge-handled;
  `action` defaults to `list`):
  1. `profile` is required (1-100 characters, else `BAD_REQUEST`) and resolves by MP4 (`NOT_FOUND` / `BAD_REQUEST`).
  2. Already bound to it: a no-op, `{switched: false}`; nothing is asked.
  3. The target is not connected (after waiting `extWaitMs`): `NO_EXTENSION` naming it; the session stays put.
     The binding is read after this wait, so a session another call bound meanwhile is asked (step 5), never
     moved silently.
  4. Not bound yet: it binds to the target with no prompt (there is no identity to leave; the same choice as
     `tabs {profile}`), `{switched: true, from: null}`.
  5. Otherwise the bridge sends `browser.switch.ask` to the **target** browser only. Its extension gates it as
     sensitive category `s` ("Move an agent into this Chrome profile, with its accounts and sign-ins"): a prompt
     in that profile's panel, `<agent> wants to move from "<A>" to "<B>"`, with Deny / Allow once only (no
     Always; nothing is stored). The prompt is mirrored like any other, so `tabagent approve` and the phone
     page can answer it. YOLO in the target profile lets it through with no prompt, the same rule as other
     risky actions such as `downloads.start` (#234); developer mode does not. The kill switch refuses it
     (`KILLED`). Either way the target's activity feed shows a `browsers switch` entry, so a YOLO switch is
     still visible. The entry records the decision; the bridge can still refuse a stale approval (step 7). A
     target extension without the `browsers.switch` feature gets `UNSUPPORTED`, and so does a connected source
     extension without it (it could not release the session's tabs); neither is asked.
  6. Deny: `PERMISSION_DENIED`; no answer within the prompt timeout: `PROMPT_TIMEOUT` (the bridge also gives up
     after the prompt timeout plus 15 s); the target disconnects meanwhile: `NO_EXTENSION`. In every case the
     session stays bound to A.
  7. Approved: the binding moves to B, the session's download claims are dropped (ids are per profile), A gets
     `session.release` and drops the session's tab ownership (its tabs stay open; the group is marked done as
     on session end with "keep"); an offline A gets it when it reconnects (held while the bridge runs). A result
     from A that lands after the move does not re-add download claims. `browsers.list` is pushed, and the bridge audits `browser.switch {from,
     fromName, to, toName, session, approvedBy: "owner" | "yolo"}`. The result is `{browsers, bound, switched:
     true, from}`. If the session ended or was moved while waiting, nothing changes (`BAD_REQUEST`).
  The prompt is shown in the target profile only: that is the identity being entered, and its owner settings
  (YOLO, kill switch) are the ones that apply. An owner allowlist of profile pairs that switch without asking was
  considered and left out; YOLO covers the unattended case.
- **MP4. Resolving `profile`.** Exact `browserId`, then a unique `browserId` prefix of 4+ characters, then a
  case-insensitive exact name. No match: `NOT_FOUND` listing the known names. Several matches: `BAD_REQUEST`
  listing the matching ids. Known-but-disconnected browsers resolve (so the error says "not connected", not
  "unknown").
- **MP5. Default browser.** Stored in `config.json` as `defaultBrowser` (a `browserId`). Set from the side panel
  (any connected browser can make itself the default) or `tabagent profiles default <name|id>`; cleared with
  `tabagent profiles default --clear`. Unbound sessions use it when it is connected. When a default is set but
  not connected, the call waits `extWaitMs` for it and then fails with `NO_EXTENSION` naming it (no fallback:
  the owner chose that profile). With no default set, the earliest-connected live browser is used.
- **MP6. Legacy extensions.** A hello without `browserId` gets `browserId = "legacy-" + extensionId` and the
  name `Chrome`. Two legacy sockets with the same extension ID replace each other (today's flapping, unchanged);
  a legacy socket from a different extension ID is refused exactly as today while another legacy socket is
  connected. Legacy and new browsers can be connected together. A legacy extension gets no new message types
  (they are behind the `browsers` feature, MP9).
- **MP6a. Legacy profile upgraded in place (#239).** A profile connected as the legacy browser that reloads with
  a newer build comes back under its real `browserId` (and its email as the name), so the legacy entry never
  returns. Every session still bound to a disconnected legacy browser is moved to:
  1. the one non-legacy browser that connected after the legacy one dropped and is still connected, else
  2. the owner's default (MP5), when it is a connected non-legacy browser.
  The move is eager (#241): it runs when a non-legacy browser finishes its hello, after a settle window
  (`LEGACY_REBIND_SETTLE_MS`, 5 s, restarted by each further connect, so profiles that come back together are all
  candidates and none is guessed), and at once when the owner's default changes (`tabagent profiles default`, the
  side panel's "Make default", or config.json edited by another process). A session's own routed call runs the
  same rule first (lazy fallback, e.g. a call inside the settle window). Otherwise it stays bound and the call
  fails with `NO_EXTENSION` naming the connected profiles, with the hint "Run `tabagent profiles default <name>`
  with the right one (this session moves there at once), or reconnect the TabAgent MCP server to start a new
  session." A legacy browser that reconnects (still the old build) keeps its sessions. A session moves once: once
  moved it is no longer bound to a legacy browser, so later connects, default changes and calls leave it alone.
  Each move is logged ("Moved N sessions from "Chrome" (the old connection) to Chrome profile "<name>"") and
  audited as `browser.rebind` `{from, to, toName, sessions, why: "only" | "default", trigger: "call" | "connect" |
  "default"}`, and `browsers.list` is pushed again so side panels show the new bindings and drop a stale entry.
  This is the one exception to D2: the browser a session was bound to is gone for good.
  A legacy entry that has been disconnected for more than 10 minutes (`LEGACY_STALE_MS`), with no session bound
  to it and not the default, is left out of `tabagent profiles`, `/v1/status`, the `browsers` tool and
  `browsers.list`. It stays in config.json and in the audit log.
- **MP7. Duplicate browserId.** Copying a Chrome profile directory copies its `browserId`. When a hello with the
  id of a connection that was healthy (open, pinged within the last 25 s) replaces it, the bridge counts a
  takeover; the third takeover of the same id within 60 s is refused with `UNAUTHORIZED` "Two Chrome profiles
  report the same TabAgent browser id" and the hint to use **Reset profile id** in the newer profile's side
  panel (which generates a new UUID and reconnects; the profile pairs again only if it lost the secret, which
  it does not). An ordinary reload does not count: the old worker's socket is already closed or silent.
- **MP8. Names.** The extension sends its name in hello and in `browser.update` whenever it changes; the bridge
  stores the last name per `browserId` in `config.json` (`browsers: [{id, name, lastSeen}]`, at most 20, oldest
  dropped) so `browsers` and errors can name a disconnected browser. Email naming uses the optional permissions
  `identity` and `identity.email`. The side panel requests them in the Pair click's gesture (#227; pairing goes
  ahead alongside it whatever the answer; a grant re-sends the name with `browser.update`, and the worker also
  sends its current name on every connect in case the grant landed after the hello), from a one-time prompt "Name
  this profile by its Google account email?" (Allow / Not now) shown to a paired profile with neither an email
  name nor a label, and from the Settings button "Use my Chrome account email". Not now, or a denied Allow or
  Pair request, is stored as `emailPromptDismissed` in `chrome.storage.local` and the prompt never returns. They
  are *optional* so updating the extension never disables it for a new permission warning; without them
  `getProfileUserInfo` is not called. While the permission is granted and an email is returned, the email is
  the name unless the user set a label (D1 order); "Stop using email" removes the permission and the label (or
  the default) applies again.
  Labels are trimmed, at most 40 characters.
- **MP9. Feature flag.** The extension advertises `browsers` in its hello features; the bridge advertises
  `browsers` in its welcome. Only then does the bridge push `browsers.list` and accept `browser.update` and
  `browsers.setDefault` from that socket.
- **MP10. Tab count.** The hello carries the tab count; the extension then sends `browser.update {tabCount}`
  (debounced 1 s) when tabs are created or removed, and `browser.update {browserName}` when the label or the
  email permission changes. `tabCount` is the number of open tabs in that profile, `null` for a legacy
  browser.
- **MP11. `session.kill_all` goes to every browser.** The kill switch is global safety: the bridge sends it to
  every connected browser and answers with the first browser's result (`alreadyPaused` true only if all were
  paused). It never binds the session.
- **MP12. Everything that was "the extension" is per browser** (see the routing model).
- **MP13. Tool budget.** The `core` tools/list budget (#30) goes from 2000 to 2100 tokens: `browsers` must be in
  `core` for D2 (agents choose), and `core` was already at about 1990. The additions are kept minimal (a short
  `browsers` description, `profile` described once in the `tabs` description, no length keywords in the
  schema; the bridge checks the 1-100 character length). It later rose to 2200 for `act.upload` and
  `downloads.start`, to 2300 for `site.clear_data` (#249), and to 2350 for MP3a (#248): `browsers` gained `action` and `profile` (no per-param
  descriptions, no length keywords) and one sentence of description; `core` was at 2320 with it.

## Protocol changes (`packages/protocol`)

Extension to bridge:

- `hello` gains optional `browserId` (UUID string, 8-64 chars of `[A-Za-z0-9-]`), `browserName` (1-60 chars)
  and `tabCount` (int >= 0). Older bridges ignore them.
- `browser.update {browserName?, tabCount?}`: name or tab count changed. Only from a welcomed socket.
- `browsers.setDefault {id: string, browserId: string | null}`: the panel's "Make default" (or clear). The
  bridge answers `browsers.defaultSet {id, ok}`.

Bridge to extension (only to sockets that advertised `browsers`):

- `browsers.list {self: browserId, browsers: BrowserInfo[]}` after welcome and whenever a browser connects,
  disconnects, renames or the default changes.
- `BrowserInfo = {id, name, connected, isDefault, tabCount: number | null}`.

- `browser.switch.answer {id, ok, approvedBy?: "owner" | "yolo", error?}` (#248): the answer to `browser.switch.ask`.
  Accepted only from the socket that was asked.

Bridge to extension, #248 (only to sockets that advertised `browsers.switch`):

- `browser.switch.ask {id, session: SessionMeta, from: {id, name}, to: {id, name}}`: ask this profile's owner.
- `session.release {sessionId}`: the session moved away; drop its tabs' ownership, keep the tabs open.

Constants: `BROWSERS_FEATURE = "browsers"`, `BROWSER_SWITCH_FEATURE = "browsers.switch"`, `LEGACY_BROWSER_PREFIX = "legacy-"`.

Tool registry:

- `browsers` (group `session`, handledBy `bridge`, level `none`, profiles `core`): params `{action?: "list" |
  "switch", profile?: string}` (#248, MP3a); result `{browsers: BrowserInfo[], bound: browserId | null, switched?,
  from?}` where `bound` is the calling session's binding.
- `tabs` gains optional `profile: string` (a name or id; the bridge refuses empty or over 100 characters with
  `BAD_REQUEST`). The `tabs` description says "profile: a Chrome profile from browsers" (MP13).

`PROTOCOL_VERSION` does not change: every addition is optional and old peers ignore it.

## Routing model (bridge)

```
browsers: Map<browserId, Conn{ws, extId, version, features, lastSeen, name, tabCount, connectedAt}>
known:    config.browsers [{id, name, lastSeen}]            (names of offline browsers)
binding:  Map<sessionId, browserId>                          (MP3, dropped at session end)
want:     Map<sessionId, string>                             (x-tabagent-browser / ?browser=, unresolved)
pending:  Map<commandId, {ws, browserId, ...}>              (unchanged shape plus browserId)
```

`dispatchRaw(meta, tool, params)`:

1. Bridge tools answer directly (`browsers` reads the maps above; it never binds).
2. `session.kill_all` fans out (MP11).
3. Otherwise resolve the target: the binding if any; else MP3 order. Wait up to `extWaitMs` for that browser
   (or, for "first connected", any browser) to connect, then `NO_EXTENSION`:
   - bound browser gone: "The Chrome profile \"work\" this session uses is not connected" with the hint to reopen
     it or start a new session;
   - nothing connected: today's message and `PAIRING_HINT`.
4. Bind on the first routed call, strip `profile` from the params, send the command on **that** browser's
   socket, and keep `browserId` on the pending entry.

Per-browser state (MP12), and where it goes:

| State | Before | After |
|---|---|---|
| Extension link | `this.ext` | `browsers` map; `extensionConnected` = any connected |
| In-flight commands | `pending[id].ws` | unchanged: a result is accepted only from the socket it was sent to; a disconnect fails only that socket's commands; reload hand-over is per browser |
| Silence check (45 s) | one socket | every connection separately |
| Waiters for a reconnect | one set | per target (any, or a browserId) |
| Prompt mirror (approvals) | one list, replaced by each `prompts.sync` | one list per browser, merged for `tabagent approve` and the phone page; an answer goes to the browser that owns the prompt; that browser leaving clears only its prompts and fails only its waits. "Answer outside the panel" is per browser: a prompt is answerable outside only if its own browser has it on; the phone link stays alive while any browser has it on |
| Agents panel pushes | `agent.status`/`agent.release` to "the extension" | `agent.status` to all browsers (requestIds are unique; others ignore it); `agent.release` only to the browser that granted the tab |
| Tab grant (Send to agent with tab) | any session | grant only into a session bound to the granting browser, or an unbound one (which it then binds); otherwise the message goes without the tab, code `OTHER_PROFILE` |
| Transcript watches | stopped when the extension leaves | stopped only for watches opened by the leaving browser |
| Recording config, session names, Gmail config, tasks changed | to the extension | broadcast to every browser that has the feature |
| `recording.close` (run change) | to the extension | to the session's bound browser |
| `recording.motionCapped` | to the extension | back to the socket that sent the motion |
| Recordings, downloads, tasks, runs | keyed by session | unchanged: sessions are bound to one browser, so session keys never mix browsers |
| `session.closed` | to the extension | broadcast (session ids are unique; a browser without it ignores it) |
| Handoff / auth / captcha in-flight | by command id and socket | unchanged (already per socket); vault and auth providers stay global (D4) |
| Screencast / live view / dialogs | extension-local | unchanged: they live in each profile's own worker |

Tab ids (D3): the bridge itself keeps nothing keyed by bare `tabId` except recordings (per session, so per
browser) and agent grants, which now carry `browserId`. Because a session's calls only ever reach its own
browser, tab 7 in "work" and tab 7 in "personal" can never be confused: each session sees only its own
browser's tabs, and each extension only owns its own tabs.

Concurrency: there is no lock across browsers. Two sessions on two browsers send commands on two sockets; each
result is matched by command id and socket. A slow or dead browser only holds up its own sessions.

## Audit (D4)

`Caller` gains `browser?: {id, name}`. Tool records (`record`, `minimal`) of a call that went to, or is bound to,
a browser, and events an extension sends (prompt, decision, killed, session.ended, ...), get `browserId` and
`browserName`. Connection events are audited: `browser.connected`, `browser.disconnected`,
`browser.duplicate` (MP7), `browser.default` (MP5), `browser.rebind` (MP6a), `browser.switch` (MP3a).

## CLI and REST

- `GET /v1/status` adds `browsers: BrowserInfo[]` and `defaultBrowser`. `extension` stays true when any browser
  is connected; `extensionVersion` is the default (else first) browser's.
- `GET /v1/browsers` (any principal) and `POST /v1/browsers/default {browser: string | null}` (owner secret only).
- `tabagent status` prints `Chrome profiles: N connected` and one line per known browser
  (`* work@x.com  aaaaaaaa  connected, 12 tabs, default`, offline ones as `not connected`) once more than one
  browser is known, else today's single "Extension:" line.
- `tabagent profiles` lists browsers; `tabagent profiles default <name|id>` / `--clear` sets the default.
- `tabagent mcp --browser <name>` / `TABAGENT_BROWSER` and the CLI's `--browser` on tool calls send
  `x-tabagent-browser`.

## Extension

- `browserId`: generated with `crypto.randomUUID()` on first need and stored under `browserId` in
  `chrome.storage.local`; **Reset profile id** in the side panel replaces it and reconnects.
- Name: MP8. The panel's Profile row shows the name, an edit box for the label, the email button, "Make
  default" (when more than one browser is connected and this one is not the default) and Reset profile id.
- The panel keeps the last `browsers.list`; when it has more than one connected browser, session rows and the
  Agents panel header show this profile's name, and the status line says "Connected as <name> · 2 profiles".
  With one connected browser none of this shows.

## Failure modes

| Case | Behavior |
|---|---|
| Two profiles pair at the same time with one code | The first hello wins; the code is spent; the second gets "No valid pairing code (it was used ...)" and needs `tabagent pair`. Never two browsers from one code. |
| Two profiles with saved secrets connect at once | Both are added (different ids); no ordering dependency. |
| Duplicate `browserId` (copied profile) | MP7. |
| Bound browser disconnects mid-command | That command fails `NO_EXTENSION` at once; later calls wait `extWaitMs` for it, then fail naming the profile. Other browsers' sessions are untouched. |
| Bound browser's socket replaced by its own reload (same id, old socket still open) | Retry-safe in-flight commands move to the new socket, the rest fail fast (the original D4 hand-over, now per browser). |
| Bound browser reloads (same id) | Hand-over as today, per browser; sessions stay bound. |
| `profile` names an unknown browser | `NOT_FOUND` listing names. |
| `profile` is ambiguous (two profiles named the same) | `BAD_REQUEST` listing ids; use the id. |
| `tabs` with another `profile` after binding | `BAD_REQUEST` pointing at `browsers {action: "switch"}`; it never switches by itself. |
| `browsers` switch denied, unanswered, or the target leaves | `PERMISSION_DENIED` / `PROMPT_TIMEOUT` / `NO_EXTENSION`; the session stays in its profile (MP3a). |
| Default set but offline | `NO_EXTENSION` naming it after `extWaitMs` (MP5). |
| Legacy extension | MP6; it is one more browser named `Chrome`. |
| Legacy profile reloads with a new build | MP6a: its sessions move to the new entry as soon as that is unambiguous (on connect or a default change, else at their next call); otherwise `NO_EXTENSION` naming the connected profiles and the fix. The stale `Chrome` entry leaves the list after 10 minutes. |
| Legacy + new extension in the same profile | Impossible in practice (one extension per profile); they would be two browsers. |
| Kill switch pressed in one profile | Only that profile's worker pauses (the kill switch is per extension); `session.kill_all` from an agent pauses all (MP11). Auth sessions drop globally (D4). |
| A prompt answered via `tabagent approve` | Routed to the browser that mirrored it. |
| `agent.status` for a Send started in another profile | Reaches every profile's panel; a panel ignores request ids it did not send. |
| A result for a command arrives on another browser's socket | Ignored: a result counts only from the socket the command was sent to. |
| More than 20 known browsers | The oldest offline name is forgotten; it reappears on its next hello. |

## Migration

Nothing to migrate. Existing configs gain `browsers` and `defaultBrowser` lazily. A paired profile upgrading the
extension generates its `browserId` on the next connect and keeps its secret. Old extensions keep working
(MP6). Old bridges ignore the new hello fields, so a new extension on an old bridge behaves as today.

## Non-goals (v1)

Per-profile vaults, denylists or tokens; sessions that span profiles (a session is in one profile at a time,
even across an MP3a switch); syncing state between profiles; per-browser
bridge secrets; choosing the profile for the side panel's own UI actions beyond "Make default".

## Test plan

Unit (bridge, `packages/bridge/test/multi-profile.test.ts`, real daemon and fake extensions):

1. Two browsers connect and pair concurrently (two codes) and both stay connected; neither replaces the other.
2. Two sessions bound to different browsers issue interleaved calls and each call reaches only its own
   browser's socket; a slow browser does not delay the other.
3. The same numeric `tabId` in both browsers never collides: each session gets its own browser's tab.
4. One browser disconnecting fails only its in-flight commands and its sessions; the other keeps working.
5. Binding: `tabs new profile=<name>` binds; a later mismatching `profile` fails; header binding; default
   binding; owner default offline fails without fallback; unknown and ambiguous names.
6. `browsers` tool: ids, names, connected, isDefault, tabCount, `bound`.
7. Legacy hello (no browserId) works alone and next to a new browser; same-id reload hand-over stays per browser.
8. Duplicate browserId takeover limit (MP7).
9. Approvals: prompts from two browsers merge; an answer reaches only the owner; one leaving clears only its prompts.
10. Audit lines carry `browserId` and `browserName`.
11. `session.kill_all` reaches every browser.
12. `/v1/status`, `/v1/browsers`, `POST /v1/browsers/default`; `tabagent profiles` and status formatting.

Unit (protocol): hello fields, new message schemas, `browsers` tool and `tabs.profile` params.

Unit (extension): `bridgeClient` sends `browserId`/`browserName`/`tabCount` in hello; the pure naming function
(label > email > short id); the panel shows names only with more than one connected browser.

Manual: see the PR's manual test plan (two real profiles).

## Build order (each with a testable exit)

1. **Protocol**: schemas, feature constant, `browsers` tool, `tabs.profile`. Exit: protocol tests pass; registry
   sweep tests still pass.
2. **Bridge connections and routing**: browsers map, MP2/MP6/MP7, binding (MP3-MP5), per-browser pending,
   silence check, waiters, approvals and agents per browser, broadcasts, audit fields, kill fan-out. Exit:
   test plan items 1-11 pass; existing daemon, approvals and agents tests pass unchanged.
3. **Tools and CLI**: `browsers` tool answer, REST routes, `tabagent status`, `tabagent profiles`, `--browser`.
   Exit: item 12 passes.
4. **Extension identity, naming and default**: browserId storage, hello fields, `browser.update`, optional
   identity permissions, `browsers.list` handling, set-default. Exit: extension unit tests pass; manifest test
   updated.
5. **UI**: Profile row, names on session rows and Agents panel with more than one browser. Exit: panel tests.
6. **Docs**: `docs/tools.md` (generated), skill text for `profile` and `browsers`, README section. Exit:
   `node scripts/gen-docs.mjs --check` passes.
