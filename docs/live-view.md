# Live view outside the browser

Watch what an agent does in its Chrome tab from outside the side panel: a terminal, a dashboard, a bot. The
bridge serves masked frames, steps and status as server-sent events on `GET /v1/live`. Design and decisions:
[specs/live-view.md](specs/live-view.md). Security: [SECURITY.md](SECURITY.md#live-view-outside-the-browser-opt-in-218).

In a terminal, `tabagent watch` is the client: it uses your CLI token and picks kitty graphics (Ghostty, kitty,
WezTerm), iTerm2 inline images or a text view. See the [README](../README.md#watch-an-agent-live-in-your-terminal).

## Turn it on

Off by default. Only you can turn it on; agents can't (`settings.change` refuses every live key).

```bash
tabagent config live.enabled on        # or Settings → "Allow live view outside the browser" in the side panel
tabagent config live.fps 2             # 1-5 frames per second, default 2 ("default" resets it)
tabagent config live.allowGmail on     # Gmail live too; needs "Allow agents in Gmail" as well (default off)
```

## Who may watch what

- A client may watch **its own** sessions with its usual token.
- Watching **other** clients' sessions, or `follow=active` across them, needs a viewer-capable token: your own
  CLI credential (the bridge secret), or a token made with

  ```bash
  tabagent token create <name> --viewer      # prints the token once
  ```

  `tabagent token list` marks it `viewer`. Agent tokens are never viewer-capable unless created this way.
- Tokens go in `Authorization: Bearer <token>` only; a token in the query string is ignored. The routes sit
  behind the same Host and Origin checks as the rest of `/v1` and send no CORS headers.

## `GET /v1/live/sessions`

The sessions you may watch, most recently active first:

```json
{ "ok": true, "sessions": [
  { "sessionId": "mcp:local:4242-1a2b3c", "label": "claude-code", "rename": "Invoice run",
    "runId": "web:8812", "runLabel": "Pay the invoices", "lastActedAt": 1796151606243, "viewers": 1 } ] }
```

`rename`, `runId` and `runLabel` appear only when set. `lastActedAt` is `null` before the session's first command.

## `GET /v1/live`

Exactly one target:

| Query | Watches |
|---|---|
| `session=<sessionId>` | that session (from `/v1/live/sessions`) |
| `run=<runId>` | the newest session tagged with that run (`x-tabagent-run`, `TABAGENT_RUN_ID`). With none yet it waits (`status waiting`) and attaches when one appears; after 10 minutes without one it sends `end timeout`. |
| `follow=active` | the session that sent a command last, among those you may watch; switches at most every 2 s |

Optional: `fps=1..5` (asks for fewer frames; never more than `live.fps`) and `format=jpeg|png` (default jpeg; png
suits the kitty graphics protocol).

Errors are JSON `{ok: false, error: {code, message, hint?}}`:

| Status | Code | When |
|---|---|---|
| 400 | `BAD_REQUEST` | no target or more than one, a bad run id, fps or format |
| 401 | `UNAUTHORIZED` | no or unknown bearer token |
| 403 | `PERMISSION_DENIED` | live view is off (the hint names `tabagent config live.enabled on`), or the session belongs to another client and the token is not a viewer token |
| 404 | `NOT_FOUND` | no session with that id |
| 429 | `RATE_LIMITED` | more than 4 viewers of one session, or 8 in total |
| 501 | `UNSUPPORTED` | the extension driving the session is too old for live view |

### Events

`seq` counts every event of one stream. A `: ping` comment comes every 15 s, and `: unchanged` means the page
looks the same as the last frame (keep showing it).

| Event | Data |
|---|---|
| `frame` | `{seq, ts, tabId, origin, path, title, w, h, format, data}`. `data` is base64 JPEG or PNG, at most 1280 px wide and 1.5 MB, masked. |
| `step` | `{seq, ts, tool, action?, outcome, errorCode?}`, e.g. `{"tool":"act.click","action":"click","outcome":"ok"}`. Never params, refs, typed text or labels. |
| `status` | `{seq, state, reason?}`; `state` is `live`, `waiting`, `idle`, `no-tab`, `placeholder`, `capture-failed` or `offline`. `reason`: `switched` (now showing another session), `denylisted` / `vault` / `hard-denied` (a placeholder page), `mask-failed` (no image this time), `lite` (no debugger on that tab), `unsupported`. |
| `end` | `{seq, reason}`: `session-ended`, `timeout` or `disabled`; the stream then closes. |

Captions: `path` has no query or fragment, every segment longer than 24 characters or that looks like an id or
token is `…`, and it is cut to 80 characters; `title` is cut to 80. Placeholder pages (denylisted, password and
account pages, Gmail unless allowed, browser pages) send a grey placeholder with the origin only: `path` and
`title` are empty.

When the extension disconnects the stream stays open with `status offline` and resumes on its own. When the
bridge restarts, the stream closes; reconnect with backoff.

```bash
curl -N -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:47615/v1/live?follow=active&fps=1"
```

## Bridge ↔ extension messages (feature `live`)

For extension and bridge builders; both sides advertise `live` in hello and welcome.

- Bridge → extension: `live.config {enabled, fps, allowGmail}` (after welcome and on change),
  `live.subscribe {sessionId, fps, formats, viewers}` (first viewer, and when the fps, formats or viewer count
  change; again after a reconnect), `live.unsubscribe {sessionId}` (last viewer left).
- Extension → bridge: `live.frame {sessionId, seq, ts, tabId, origin, path, title, w, h, format, data}`,
  `live.step {sessionId, seq, ts, tool, action?, outcome, errorCode?}`, `live.status {sessionId, state, reason?,
  unchanged?}`, and `live.set {enabled}` (the panel toggle, saved as `live.enabled`).

Frames, steps and status count only from the browser the session is bound to. Audit events:
`live.view.started` / `live.view.stopped` `{viewer, client, sessionId, runId?}` and `live.toggled`; frames are never
audited, logged or stored.
