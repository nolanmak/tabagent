# Live view outside the browser: terminal, Jarvis dashboard, Discord

Status: audited (fresh-eyes pass, 2026-12-01), ready to build. Builds on session replay (`docs/specs/session-replay.md`, epic #170).

## Goal

While an agent drives Chrome through TabAgent, the user can watch it live from outside the side panel:

1. **The terminal** (Ghostty first): `tabagent watch` draws the agent's tab as an image in a terminal pane, a few times a second, with the latest step as a caption.
2. **The Jarvis dashboard**: a running turn shows a Live panel. When the turn ends, the panel becomes the turn's replay.
3. **Discord**: a Jarvis turn started from Discord gets one status message, updated every few seconds with the latest frame and step and linking to the dashboard.

## Why not reuse the existing pieces as-is

- **#164 live view.** It streams `Page.startScreencast` frames to the extension's chat page only, unmasked, because they never leave the extension. A screencast also sends **no frames for a hidden tab** (#207), and agent tabs are usually hidden.
- **The replay recorder.** Its *capture primitive* is right: the injected `capture(tabId, url)` dep, which is `Page.captureScreenshot` plus masks painted in the worker plus `captureWithNudge`. It returns fresh frames for hidden, minimized and covered tabs in 30–65 ms on macOS and Linux. But the recorder only calls it from `writeStep`, after a command, and only while recording is wanted. Live view needs its **own on-demand loop** around the same primitive (LV1).

## Decisions

### LV1. Live capture: a separate loop in the extension, sharing the capture primitive

- A new `liveCapture` module in the extension (`packages/extension/src/background/live.ts`) runs one capture loop per subscribed session. It reuses the recorder's injected deps (`capture`, `denylist`, `lite`, `placeholder`, `notRecordedReason`, URL stripping) but **not** `wanted()`, `writeStep`, `capturesFrame` or the recorder's rate limiter. Live view works with recording off, and the two never block each other.
- **Target tab.** The session's last-acted agent tab (D9: only agent-session tabs). With no tab yet, the loop emits `status{state:"no-tab"}`.
- **No unmasked frames, ever (S1).** Mask painting completes before any bytes are published. After capture the loop re-checks the tab's URL against the denylist, vault, browser-page and Gmail rules (as `framePart` does) and replaces the frame with a placeholder if it changed. A mask failure becomes `status{state:"placeholder", reason:"mask-failed"}` with no image. There is no fallback to `Page.startScreencast` or to unmasked capture.
- **Collisions.** If a command is mid-flight on the tab, or a dialog is open, skip that tick and emit nothing; the next tick retries. Lite mode (no debugger) gives `status{state:"placeholder", reason:"lite"}`.
- **Timing.** Each capture is capped at 3 s (`RECORD_CAPTURE_MS`). One capture at a time per session, and a tick is skipped while the previous capture is still running.

### LV2. Rate, size, format

- **Rate.** `live.fps` 1–5, default 2, global, set by the user only (LV4). Viewers can't raise it. A viewer may ask for less with `?fps=`, and the loop runs at the highest rate any current viewer asked for, capped at `live.fps`.
- **Size and format.** Frames are JPEG quality 70, max 1280 px wide (the recorder's encoder). The extension also produces PNG when any subscribed viewer asked for `format=png`, which is the kitty protocol's preferred format. Max frame payload is 1.5 MB; anything larger is re-encoded at lower quality or width.
- **Unchanged frames.** If the masked image bytes equal the last one sent, the extension sends `live.status{state:"live", unchanged:true}` instead of a frame. The bridge relays it as an SSE comment (`: unchanged`) so viewers keep the last image.

### LV3. Bridge ↔ extension protocol (feature `live`)

New messages on the paired extension socket, behind a `live` feature flag both sides advertise (same pattern as `recording.close` and `gmail.config`):

- Bridge → extension:
  - `live.config {enabled, fps, allowGmail}`, pushed on connect and on change. It uses `gmail.config`'s semantics.
  - `live.subscribe {sessionId, fps, formats: ("jpeg"|"png")[]}`
  - `live.unsubscribe {sessionId}`
- Extension → bridge:
  - `live.frame {sessionId, seq, ts, tabId, origin, path, title, w, h, format, data}`
  - `live.step {sessionId, seq, ts, tool, action?, outcome, errorCode?}`
  - `live.status {sessionId, state, reason?, unchanged?}`

The bridge refcounts viewers per session. It sends `subscribe` on the first viewer, re-sends it when a viewer changes the max fps or a format, and sends `unsubscribe` after the last viewer leaves. It re-sends all active subscriptions when the extension reconnects; the extension keeps no live state across worker restarts. With multiple profiles, `live.subscribe` goes to the browser the session is bound to (`bindings`/`conns`). An extension without the `live` feature gets `501 UNSUPPORTED` with a hint to update the extension.

**Steps.** The extension's router emits `live.step` from its after-command hook for every completed command of a live-subscribed session, whether or not recording is on. Steps are built from a fixed vocabulary only: tool name, the action kind for `act.*` (`click`, `type`, `select`, …), outcome, error code. Never params, refs, typed values or labels (S3).

### LV4. Off by default; who can turn it on

- Settings live in bridge config: `live.enabled` (default off), `live.fps` (default 2) and `live.allowGmail` (default off). They are set with `tabagent config live.enabled|live.fps|live.allowGmail …`, or from the panel Settings toggle "Allow live view outside the browser" (which writes the bridge config like Gmail's toggle).
- All three keys, plus a `liveEnabled` alias, go into the protected settings list, so `settings.change` refuses them and no agent can turn live view on or raise the rate.
- With `live.enabled` off, `/v1/live` returns `403 PERMISSION_DENIED` with a hint naming the command.
- The panel shows "Live: N viewers" on a session row while anyone watches. Audit events are `live.view.started` and `live.view.stopped` with `{viewer: <principal name>, client: <x-tabagent-client or user-agent product>, sessionId, runId?}`. Frames are never audited, logged or stored.

### LV5. `/v1/live`: REST SSE, who may watch what

- `GET /v1/live?session=<sessionId>` or `?run=<runId>` or `?follow=active`, plus optional `&fps=` and `&format=jpeg|png`. It sits behind the same `hostOk`/`originOk` checks and bearer auth as other REST routes. There is no CORS, and tokens are never read from the query string.
- **Who may watch (S5/A5).** A principal may watch its own sessions. Watching another principal's sessions, or using `follow=active` across principals, needs a **viewer-capable** token: the user's own CLI token (`kind: "secret"`, as `tabagent watch` uses), or a token created with `tabagent token create <name> --viewer`. Agent tokens are never viewer-capable by default. Jarvis uses its own principal's sessions, so its existing token is enough for its own turns.
- **Resolving the target (A3).**
  - `session=` is the bridge's session id (`meta.id`, as listed by `GET /v1/live/sessions`).
  - `run=` resolves through the bridge's run map to the newest session tagged with that run. If none exists yet, the stream stays open with `status{state:"waiting"}` and attaches when one appears (timeout 10 min, then `end`). If the run's session changes, the stream re-attaches and emits `status{state:"live", reason:"switched"}`.
  - `follow=active` (A4): the bridge records `lastActedAt[sessionId]` on every forwarded command. The stream follows the session with the newest `lastActedAt` among the sessions the viewer may watch, switching at most once every 2 s, with `status{reason:"switched"}`. After 60 s with no command anywhere, it emits `status{state:"idle"}` but stays open.
- **Events.**
  - `frame` `{seq, ts, tabId, origin, path, title, w, h, format, data}`
  - `step` `{seq, ts, tool, action?, outcome, errorCode?}`
  - `status` `{state: "live"|"waiting"|"idle"|"no-tab"|"placeholder"|"capture-failed"|"offline", reason?}`
  - `end` `{reason: "session-ended"|"timeout"|"disabled"}`
  - `seq` is per stream, and a `: ping` comment is sent every 15 s.
  - **Captions (S2).** `path` is stripped of query and fragment and cut to 80 characters, with any segment longer than 24 characters or with high entropy replaced by `…`. `title` is cut to 80 characters. For placeholder pages, `path` and `title` are empty and only the origin is sent.
- **Limits and backpressure.** Max 4 viewers per session and 8 in total (`429` beyond that). Each viewer holds at most the latest frame: if its socket is still writing, older unsent frames are dropped.
- **Failure handling.**
  - Extension disconnect: `status{state:"offline"}` and keep the stream open, re-subscribing on reconnect.
  - Bridge restart: the stream closes and clients reconnect with backoff.
  - `live.enabled` turned off: `end{reason:"disabled"}`.
- `GET /v1/live/sessions` lists the sessions the caller may watch: `[{sessionId, label, rename?, runId?, runLabel?, lastActedAt, viewers}]`.

### LV6. What never goes live (S4)

- Denylisted sites, password-manager hosts and vault hosts (Google passwords and account pages) show a placeholder with the origin only. So do browser pages and the Chrome Web Store.
- Gmail is a placeholder unless the extension has **both** `gmail.allow` and `live.allowGmail`. That check runs in the extension at capture time.
- Masked fields follow the recorder's rules: passwords, cards, one-time codes, `data-tabagent-mask` and fields TabAgent filled.

### LV7. Terminal client: `tabagent watch`

- Options:
  - `tabagent watch [--session <id> | --run <id>]`; the default is `follow=active`.
  - `--list` (uses `/v1/live/sessions`).
  - `--format kitty|iterm|text` (auto-detected by default).
  - `--fps n`.
  - `--once` writes one frame's escape sequence to stdout and exits (for tests and scripts).
- It authenticates with the CLI's own token, as other CLI commands do.
- **Terminal detection.** The Kitty graphics protocol is used when `TERM_PROGRAM=ghostty`, `TERM=xterm-kitty`, `TERM_PROGRAM=WezTerm`, or a `\e_Gi=1,a=q…` query answers OK within 200 ms; it gets PNG frames. iTerm2 inline images (OSC 1337, JPEG) are used for `TERM_PROGRAM=iTerm.app`. Otherwise it uses text mode (captions and status only).
- **Drawing.**
  - It enters the alternate screen and draws the header (session rename or label, run label, origin+path, fps, viewer state) on line 1.
  - The image goes in the middle, sized to the pane with the kitty `c`/`r` cell counts (or iTerm2's `width`/`height`) and the aspect ratio kept. The caption (last step and outcome) goes on the last line.
  - It replaces the previous image with the same image id (kitty `i=1`, `a=T` after `a=d,d=i,i=1`), so terminal memory stays flat. It redraws on SIGWINCH.
- **Keys.** `q` or Ctrl-C quits and restores the screen. `p` pauses. `s` saves the current frame to `./tabagent-frame-<ts>.png`.
- On disconnect it retries with backoff and shows the status. It adds no npm dependency: base64 chunking (4096 bytes) and the escape sequences are written by hand.

### LV8. Jarvis dashboard Live panel (Ship-Systems/Jarvis)

- While a web turn is running, the turn view shows a Live panel loaded lazily with htmx. The dashboard route `GET /web/turns/:id/live` is an SSE proxy. Server-side, it calls the Legion bridge's `/v1/live?run=web:<turn_id>&fps=2` with the token `tabagent-tool` already uses (Jarvis already sends `x-tabagent-run: web:<turn_id>`; #2894/#2959).
- The browser never sees the token or the bridge. The route enforces the dashboard's normal auth, and the turn must belong to the dashboard owner (single-owner today, so a dashboard user may watch any turn of the single owner).
- Frames render into one `<img>` through object URLs, revoking the previous one, with the caption below. On `end`, or when the turn finishes, the panel swaps to the replay section (#2894).
- No new npm or cargo dependency.

### LV9. Discord live status (Ship-Systems/Jarvis)

- When a Jarvis turn that started from Discord makes its first TabAgent call, Jarvis posts one message in that channel or thread: "🔴 Live · <step> · <origin>", with the latest masked frame as a JPEG attachment and a link to the dashboard turn.
- It edits that message (content plus attachment) at most once every 4 s. On a 429 it backs off by `retry_after`. On end it changes to "Done · <n> steps" with the last frame and a link to the turn's replay.
- It consumes the same `/v1/live?run=` stream server-side, reading frames at 0.25 fps.
- Off by default (`JARVIS_DISCORD_LIVE=1`), and only in the channel or thread the turn came from. Captions follow LV5's caption rules.
- **LOT1.** If editing a message with a new attachment leaves the old attachments stored, post a fresh message instead and delete the previous one (at most every 20 s).

## Build order (each with a testable exit)

- **L1. Live capture + `/v1/live` (TabAgent).** LV1–LV6.
  - *Exit (e2e):*
    - Over REST, a viewer token subscribes to a fixture session and gets masked frames of a hidden tab (pixel check that a password field is the mask colour) and `step` events, with recording **off**.
    - A denylisted origin gives a placeholder with no title or path.
    - No capture runs with zero viewers: the extension capture counter stays 0.
    - With `live.enabled off`, the route returns 403 with a hint, and `settings.change` can't enable it.
    - An agent token can't watch another principal's session.
    - `run=` waits, then attaches.
    - An extension disconnect emits `offline` and the stream resumes on reconnect.
- **L2. `tabagent watch` (TabAgent).** LV7.
  - *Exit:* unit tests for the kitty and iTerm2 encoders (chunking, replace by id, cell sizing) and for terminal detection, plus an e2e run of `tabagent watch --once --format kitty` against a fixture session that asserts a valid kitty graphics sequence carrying a PNG of the masked frame. Manual Ghostty check noted in the PR.
- **L3. Jarvis dashboard Live panel (Jarvis).** LV8.
  - *Exit:* Node tests with a stub bridge SSE source. The panel streams frames for a running turn and swaps to the replay on end, and the token never reaches the browser.
- **L4. Discord live status (Jarvis).** LV9.
  - *Exit:* tests with a stub Discord client:
    - one message per turn
    - an edit cadence of at least 4 s
    - backoff on a 429
    - a final "Done" edit with the replay link
    - nothing sent when the flag is off

## Non-goals

- Real video (MP4 or WebRTC) or audio.
- Live view of the user's own tabs. Only agent-session tabs are watchable (D9).
- Controlling the browser from a live view. It is view-only. Approvals stay in the side panel and the dashboard's approvals.
- Exposing the bridge beyond localhost. Remote viewers (the dashboard and Discord) go through Jarvis on the same machine as the bridge.
- Per-user attribution behind Jarvis: TabAgent audits Jarvis as one viewer, and Jarvis logs its own viewers.

## Open threads

| # | Question | Blocks | Owner / trigger |
|---|---|---|---|
| LOT1 | Does editing a Discord message with a new attachment leave the old attachments stored? | L4 cadence | The L4 builder checks the Discord API docs; the fallback is in LV9 |
| LOT2 | Is a 2 fps live capture safe alongside recording on a loaded Legion? | `live.fps` default | The L1 builder reports p95 capture time from the e2e run and on the Legion. If p95 is over 300 ms, the default drops to 1 fps (a one-line config change, no schema impact) |
