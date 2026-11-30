# Spec (scoping draft): session recording and replay, with optional S3 upload

Status: scoping draft, 2026-11-28. Not yet audited (run the spec-interrogation audit before handing children to implementers).

## Goal

See what an agent did in a tab after the fact, including when the tab was never on screen. Two capture modes:

- **Steps (default):** one picture plus metadata per agent action, scrubbable.
- **Motion (opt-in):** a DOM recording that replays smoothly, like a video.

A **Replay** page plays either. A finished recording can optionally be uploaded to the user's own S3 bucket with the AWS CLI, and shared through a presigned link.

## Why not plain screen video

Chrome stops painting hidden tabs, minimized windows and (often) fully occluded windows. A screen recording or always-on screencast freezes or goes blank exactly when the agent works in the background. Both capture modes below avoid depending on painting:

- **Steps:** CDP `Page.captureScreenshot` renders on demand. It's already used by `page.screenshot` in `packages/extension/src/background/driver.ts`.
- **Motion:** records DOM changes, so it needs no painting at all.

Real video (Chrome tab capture, which keeps a captured tab rendering) is a later, separate option (§10).

## Existing pieces

| Piece | Where | Use |
|---|---|---|
| On-demand CDP screenshot | `driver.ts` (`Page.captureScreenshot`), `page.screenshot` tool | Steps mode frame source |
| Audit records per tool call | `background/audit.ts`, protocol `AuditRecord` | Step metadata (tool, action, origin, outcome, ms), already redacted |
| Live view screencast (#164) | `background/screencast.ts` | **Not reused for recording.** Its rule is "frames never go to the bridge, storage, logs or audit". Recording is a separate, opt-in path with its own consent (RD2); #164's guarantee stays true for live view. |
| Sessions and tabs | `background/sessions.ts` | What a recording belongs to |
| Bridge file I/O + config | `packages/bridge/src/files.ts`, `config.ts` | Where recordings are stored, and settings |

## Decisions

- **RD1. Recordings live on the bridge's disk, not in the extension.**
  - Location: `~/.tabagent/recordings/<sessionId>/<recordingId>/`. The extension streams items over the paired socket; frames are well under the 64 MB `maxPayload`.
  - *Why:* extension storage is small and cleared with the profile, files are easy to replay, export and upload, and the bridge already owns file I/O.
- **RD2. Off by default, and visible when on.**
  - Recording is enabled per session, or globally in the side panel. "Always record" is a setting; agents can't turn it on. A `settings.change` key isn't allowed; a future `policy.recording_change` would need approval.
  - A red dot shows in the panel's session row and on the TabAgent badge while recording.
  - *Why:* recordings capture whatever pages show, including personal data.
- **RD3. Masking happens at capture time, in the extension, before anything leaves the tab.**
  - **Steps:** before each screenshot the extension reads, in the page's isolated world, the boxes of password inputs, `autocomplete` credit-card, one-time-code and current/new-password fields, inputs whose name or id says card, password or code, elements marked `data-tabagent-mask`, and every field TabAgent filled via `auth.*` (DA2), in every frame the agent may touch (closed shadow roots through CDP `DOM.getDocument {pierce}`; CSS-scaled iframes at their real scale); frames it may not touch are covered whole. A capture during which the page navigated or the viewport changed is dropped, and the URL is re-checked against the never-recorded list after the capture. CDP captures the viewport, the worker paints opaque boxes over those areas on the image (OffscreenCanvas) and only then encodes the JPEG; the unmasked picture never leaves that function. The boxes are read again after the capture and joined with the first read, so a field that moved is covered at both places. If any frame can be neither read nor covered, the step stores a "not recorded: mask-failed" placeholder and the manifest sets `maskFailed`. *(Amended in R1 after OT2: painting the image instead of overlaying the page leaves the page untouched.)*
  - **Motion:** values of those inputs are never recorded (replaced with `•••`), and text inside masked elements is replaced.
  - Origins on the vault, password-manager and hard denylists are never recorded: a placeholder frame says "not recorded".
  - *Why:* the bridge, the disk and S3 must never see secrets. Masking later is too late.
- **RD4. Format.** Each recording directory contains:
  - `manifest.json`: `formatVersion` (1), `recordingId`, `sessionId`, `sessionLabel`, `source` (`session` | `setting` | `config`: what turned it on), `runId` (RD12), agent (if Send-to-agent linked, later), `startedAt`/`endedAt` (ISO), `tabs`, `modes`, `maskingVersion`, `maskFailed`, `stepCount`, `frameCount`, `bytes {frames, steps, total}`.
  - `steps.jsonl`: one line per action: `{seq, ts, tabId, url(origin + path, query stripped), tool, action, outcome, ms, frame: "frames/000123.jpg"}`, plus `errorCode`, `masks` (boxes painted), `notRecorded` (`denylisted` | `vault` | `hard-denied` | `mask-failed`: the frame is a placeholder and `url` is the origin only), `frameSkipped` (`read-only` | `rate` | `lite` | `no-tab` | `capture-failed`) and `runId` when present. A repeated identical frame of a tab points at the earlier file.
  - `frames/*.jpg`: JPEG quality 70, max 1280 px.
  - `motion/NNNNNN.jsonl.gz`: DOM events (full snapshot + incremental mutations + input/scroll/viewport), gzipped, in chunks, each line tagged with its tab. *(R3: chunks instead of one file per tab, so a long recording never rewrites a large file.)*

  URLs strip query strings and fragments by default, because tokens live there.
- **RD5. Steps mode capture points:** after every *acting* tool (`act.*`, `form.*`, `nav.*`, `auth.*` with the field masked, `tabs` changes) and after `page.snapshot`. Read-only tools don't produce frames (only a step line). Rate cap: at most 2 frames per second per tab (enforced in the extension, before any capture), and successive identical frames are deduplicated by hash (in the bridge, which writes the files). A denied call gets a line and no frame; `session.end` gets nothing (the recording closes with the session). Lite-mode tabs get lines only (no debugger to capture with). Every call that completes while its session records gets exactly one line (#203): the frame has a 3-second budget (under the router's 4-second hook cut-off), past which the line is written with `frameSkipped: capture-failed`, and a recording closes (session end, idle, run change) only after the lines already on their way.
- **RD6. Motion mode:** a content script records the DOM, only in tabs owned by a recording session. It records a full snapshot at start and on navigation, mutations batched every 250 ms, input (masked), scroll and resize. It doesn't record canvas, video, WebGL or cross-origin iframe internals; those show as grey placeholders. It pauses when the tab leaves the session. The script code must be our own (no third-party recorder bundled), tested in pure modules.
- **RD7. Retention:** keep 14 days or 2 GB total by default, whichever is hit first, oldest deleted first. Both are configurable. `tabagent recordings list|show|delete|prune` CLI.
  - *(Amended in #199: recordings close after an idle window.)* If a session that is recording makes no tool call for `replay.idleCloseMinutes` (default 2, whole minutes from 1 to 60, `tabagent config replay.idleCloseMinutes <n>|default`), its recording closes the same way it does when the session ends: `recording.stop`, manifest `endedAt`, and an upload if `replay.s3.auto` is on. The session stays open, and its next tool call starts a new recording (a new `recordingId`, with the same run id if the session still has one). Motion stops and starts again with the recording. The extension owns the timer because it starts and stops recordings and sees every call. The bridge sends the window in `recording.config` (`idleCloseMs`), and an extension talking to an older bridge uses the 2-minute default. A command that is still running holds the close off, and the window starts again when it finishes. The time of the last call is kept across a service-worker restart. `recording.stop` carries `reason: "idle"`, which is written to the `recording.stopped` audit event. *Why:* a REST client that never calls `/v1/session/end` otherwise left its recording open, and its upload pending, until the bridge's 30-minute REST session expiry.
- **RD8. Replay page** (`replay.html?recording=<id>`, an extension page, reading from the bridge over the socket):
  - A left list of steps, with an icon and summary per tool, each clickable.
  - The main view shows the frame (steps) or the re-rendered DOM (motion), with a scrubber, play/pause, 1×/2×/4× speed, and a "jump to next action" button.
  - Motion playback renders inside a sandboxed iframe with scripts disabled (no `allow-scripts`, CSP `default-src 'none'; script-src 'none'`), so a recorded page can never execute. *(Amended in R3: by default nothing loads over the network: the player removes every network URL from the rebuilt page and the CSP allows only inline styles and `data:` images, so a replay usually looks unstyled. The viewer can turn on "Page images and styles" for one recording (remembered for that recording only; the player's `resources` option, default false); then images, styles and fonts load from `http(s)` by their recorded URLs without query strings, with no referrer, while connections, frames, forms and `<base>` stay blocked. It is off by default because a recorded hostile page can plant image or stylesheet URLs (tracking beacons, path-only GET actions) that would fire with the viewer's cookies every time anyone watches; stripping query strings doesn't stop that. Inlining every image as a data URI at capture time would cost the page's bandwidth and the recording's size, and a cross-origin stylesheet can't be read from the page at all.)*
  - Entry points: a Sessions row and chat tool rows (clicking `page_snapshot` opens the replay at that step) link to it, plus "Recordings" in the panel.
- **RD9. S3 upload uses the AWS CLI, never an SDK and never stored keys.**
  - Config (`tabagent config`): `replay.s3.bucket`, `replay.s3.prefix` (default `tabagent/`), `replay.s3.profile` (an AWS CLI profile name, default unset, meaning the CLI default), `replay.s3.region`, `replay.s3.sse` (`aws:kms` default, or `AES256`), `replay.s3.kmsKeyId` (optional), `replay.s3.auto` (off).
  - Upload command: `execFile("aws", ["s3", "cp", "--recursive", dir, "s3://bucket/prefix/<recordingId>/", "--sse", "aws:kms", ...profileArgs, "--only-show-errors"])`. Credentials come from the user's own AWS CLI config and SSO session; TabAgent never reads or stores them.
  - Share: `aws s3 presign s3://…/manifest.json --expires-in <=604800`, plus a presigned `replay.zip` (the bridge zips the directory first) so a recipient can open it in the Replay page via "Import". A static web viewer is out of scope (§11).
  - Upload is manual by default: an **Upload to S3** button in the Replay page, and `tabagent recordings upload <id>`. `replay.s3.auto` uploads on recording end. Every upload is audited (`recording.upload`: id, bucket, prefix, bytes; never content).
  - *Why the CLI:* it uses whatever profile, SSO or MFA the user already has, adds no dependency, and keeps credentials out of TabAgent.
- **RD10. Upload safety.**
  - Refuse to upload a recording whose manifest masking version is older than the current one, or that contains any frame captured while masking failed (manifest flag), unless forced with `--force` in the CLI only. Agents can't force it: it's not a tool.
  - Refuse bucket names that aren't valid S3 names, and never make objects public: no `--acl public-read`, and a test asserts the argv.
  - Before the first upload to a bucket, run `aws s3api get-public-access-block` and warn if public access isn't blocked.
- **RD12. Run correlation and the external-viewer contract (for Jarvis and other dashboards).**
  - A caller can tag its work with a run id: `TABAGENT_RUN_ID` / `TABAGENT_RUN_LABEL` in the env of `tabagent mcp` or a CLI call, or the `x-tabagent-run` header on REST. Jarvis passes its turn ref, e.g. `web:<turn_id>`. The run id is stored in `manifest.json` and `steps.jsonl` and used in the S3 layout: `<prefix>/runs/<runId>/<recordingId>/` (`<prefix>/sessions/<sessionId>/…` when there's no run id). Run ids are validated to `[A-Za-z0-9:_-]{1,128}`.
  - *(Amended in #199: one recording per run.)* A recording keeps the run id it started with. When a request carries a run id other than the one on the session's open recording (or the session's recording has no run id yet), the bridge sends `recording.close` (`reason: "run-change"`) to the extension before it forwards that request's command. Only extensions that advertise the `recording.close` feature get it. The extension closes the recording right away, and the new run's first call starts a fresh recording tagged with the new run id. Each run then has its own recording, which closes as soon as the next run starts, even if the client never ends its session. The idle close (RD7) also applies, so one run can have several recordings, and `recordings list --run` returns all of them.
  - `tabagent recordings list --run <runId> --json` returns the run's recordings: id, started/ended, mode(s), local dir, S3 URI if uploaded, upload state. This is how an external dashboard finds them without TabAgent pushing anywhere.
  - The recording format (RD4) is published as a versioned contract in `docs/recording-format.md`, with a JSON Schema for `manifest.json` and `steps.jsonl`. Breaking changes bump `formatVersion`.
  - A dependency-free `replay-player.js` (the Replay page's player, steps and motion, sandboxed) ships in the npm package (`dist/replay-player/`), so a dashboard can play motion recordings by serving that one file. Steps can also be rendered by the dashboard itself from `steps.jsonl` and `frames/`.
  - Recording for unattended machines: the user can set `replay.record = always` in the bridge config (`tabagent config replay.record always`), in addition to the panel toggle. Accepted risk: an agent with shell access as the same user could switch recording on. That only adds evidence the user controls, and upload stays a separate setting.
- **RD11. Agents' access.**
  - Agents may *start* a recording only through the user's setting (RD2).
  - Agents can list and read their own session's step metadata with a read-level `recording.steps` tool (no frames, no DOM). It's optional and decided per child issue.
  - Agents can't upload, share or delete recordings.

## Build order (each with a testable exit)

- **R1. Store + steps capture (no UI).** Bridge recording store (RD1, RD4, RD7) and the extension capture after acting tools with masking overlay (RD3, RD5). Off by default with a settings toggle.
  - *Built (#171):* wire messages behind the `recording` feature (both sides advertise it): extension → bridge `recording.start {recordingId, sessionId, label, startedAt, source, runId?, maskingVersion}`, `recording.step {recordingId, ts, tabId, url, tool, action?, outcome, errorCode?, ms, frame? (base64 JPEG, already masked), notRecorded?, frameSkipped?, masks?}`, `recording.stop {recordingId, endedAt}`; bridge → extension `recording.config {record: "off" | "always"}` after welcome and whenever config.json changes. Store: `packages/bridge/src/recordings.ts` (`RecordingStore.list/get/delete/prune`, which R2/R5 read). Run id hook: `Daemon.runIdFor(sessionId)` (returns none until R5). UI beyond R1's minimum: a per-session Record button with a red dot in the Sessions row, "Record agent sessions" in Settings, a REC badge.
  - *Exit:* e2e: with recording on, an agent flow on a fixture produces `steps.jsonl` and frames. Password and card fields are masked in the JPEGs (pixel test on a known-colour field). Denylisted origins give placeholders. Retention prune works.
- **R2. Replay page for steps.** RD8 for steps, plus entry points.
  - *Built (#172):* bridge feature `recording.read` with extension → bridge `recording.list {id, sessionId?}` → `recording.listed`, `recording.get {id, recordingId}` → `recording.got {recording, steps}`, `recording.frame {id, recordingId, frame: "frames/NNNNNN.jpg"}` → `recording.framed {data}` (only that path pattern, inside the recording's own directory) and `recording.delete` → `recording.deleted` (refused with `ACTIVE` while the bridge still writes it; audited as `recording.deleted`). Paired socket only (`packages/bridge/src/recordingsRead.ts`); pages ask the worker (`ui.recordings_list`, `ui.recording_get/frame/delete/upload`, `background/bridgeRecordings.ts`). Page: `static/replay.html`, `ui/replay.ts`; the model (step rows, `frameFor`, `timeline` with real gaps squeezed to 0.4–3 s, `playbackReducer`, `keyAction`) is `pure/replay.ts`. Chat chips link via `pure/replayLinks.ts` (`matchToolSteps`: same tool, step start within −2 s/+120 s of the transcript line). `replay.html?session=<id>` opens a session's newest recording. Upload to S3 (R4) shows only when the bridge advertises `recording.upload`. **R3 plugs in** at `frameFor`/`showFrame` (a motion frame source for steps in a motion range) and reuses `timeline`/`playbackReducer` as the clock.
  - *Exit:* e2e: open a recording, scrub, step through, jump from a chat tool row; no horizontal overflow.
- **R3. Motion recording.** RD6 plus motion playback in the Replay page (sandboxed).
  - *Built (#173):* the recorder is `pagelib/motion.ts`, in pagelib's isolated world of the top frame (so it shares R1's `isRecordMasked` and the sign-in `filled` set, and page scripts can't see its observer); only tabs whose debugger TabAgent already holds, never Lite mode. The worker loop `background/motion.ts` drains it every 250 ms and sends `recording.motion {recordingId, tabId, events}` behind the bridge feature `recording.motion`; the bridge appends lines (`tab` added) to `motion/NNNNNN.jsonl.gz`, each chunk a complete gzip rewritten per batch and closed after 1 MB of lines, and records `manifest.motion {chunks, events, bytes, capped?}` and `modes: ["steps","motion"]`. Turned on by Settings "Steps + motion" (`recordMotion`, panel-only, audited) or `tabagent config replay.motion on` (pushed in `recording.config.motion`), only for sessions that record. Event format and the never-recorded list: docs/recording-format.md. Caps (`MOTION_LIMITS`): OT3 answered as yes, motion stops per tab (`x` event, replay falls back to frames with a notice) above 5000 mutation records/s for 3 s, 100k pending records, 1 MB/s average over 10 s, or a 150k-node snapshot; per recording 50 MB compressed (`replay.motionMaxMB`), after which the bridge writes a last `x` line and answers `recording.motionCapped`. Backpressure: one drain per tab at a time, none while the socket holds over 8 MB; a batch the socket refused restarts the tab with a fresh snapshot. Playback: `protocol/motion-replay.ts` (`MotionTimeline`, shared by `ui/replay.ts` and the player bundle) rebuilds the DOM in `createMotionFrame`'s iframe at `realTimeAt(t)` (a step shows the page up to 400 ms after its line, `motionMoment`), sanitising again; the page reads chunks with `recording.motionChunk` (`ui.recording_motion`). Resource URLs keep origin + path only (signed asset URLs break: accepted).
  - *Exit:* e2e: record a fixture with typing, scroll and navigation; replay reproduces DOM states at chosen timestamps; masked input values never appear in the motion files (grep test); a recorded `<script>` never runs in replay.
- **R4. S3 upload.** RD9, RD10, CLI and Replay button.
  - *Exit:* unit tests with a stub `aws` on PATH (argv recorded: never public ACL, SSE always set, profile passed through); refusal paths; presign output parsed; e2e against the stub. One optional manual run against a real bucket, documented.
- **R5. External-viewer contract.** RD12: run ids end to end, `recordings list --run --json`, `docs/recording-format.md` + JSON Schema, `dist/replay-player/` bundle, `replay.record always`.
  - *Built (#176):* the bridge keeps the latest run tag per session from `x-tabagent-run` / `x-tabagent-run-label` (the stdio proxy and CLI turn `TABAGENT_RUN_ID` / `TABAGENT_RUN_LABEL` into those headers) and fills `runId`/`runLabel` into `recording.start` when the extension sends none; a recording keeps the run id it started with. Malformed ids are refused (REST 400, CLI exit 1). `list --json` is one array (`docs/schemas/recording-list.schema.json`). The player is `TabAgentReplay.mount(el, {manifest|manifestUrl, steps|stepsUrl, frameUrl, motion?})`, steps only until R3 fills `motion`. `replay.record always` shipped in R1.
  - *Exit:* e2e: a run-tagged flow produces a recording listed under that run, with S3 keys under `runs/<runId>/`. Schema validation tests run against real outputs. The player bundle renders a fixture recording on a plain HTML page with no other assets.
- **R6. Jarvis dashboard replays** (nolanmak/Jarvis): the turn view lists the turn's TabAgent recordings (`tabagent recordings list --run web:<turn_id> --json`), presigns them with the AWS CLI, and renders steps; motion plays via the vendored `replay-player.js`. No new npm or cargo dependency (Jarvis rule). Bucket and account ids stay out of Jarvis's public repo.
- **R7 (later, optional). Real video via tab capture** (§10).

## Non-goals

- Recording when TabAgent isn't driving the tab (no user-browsing capture).
- Server-side processing, transcoding or a hosted viewer.
- Uploading anywhere except the user's S3 through their AWS CLI. (Dashboards like Jarvis read from that bucket; TabAgent never pushes to them.)
- Recording audio.

## §10 Real video (deferred)

`chrome.tabCapture` and an offscreen document with MediaRecorder (WebM) keep a captured tab rendering in the background. It needs a user gesture per tab (`chrome.action`/`activeTab`) and a new permission (`tabCapture`, `offscreen`) justified in `docs/store/permissions.md`, plus higher CPU and disk use.

**Trigger:** users ask for an MP4 rather than step or motion replay. The same masking rule applies: a video can't be masked after the fact the same way, so video is refused on pages with sensitive fields unless the user overrides per recording.

## §11 Open threads

| # | Question | Blocks | Owner / trigger |
|---|---|---|---|
| OT1 | **Answered (R1): yes.** Spike `e2e/spikes/replay-hidden-tab.spec.ts` (headed Chromium; Playwright's own page attachment emulates focus, so the spike launches the browser itself and talks CDP only to the extension's worker). A background tab and a tab in a minimized window both report `document.visibilityState === "hidden"`; the page is painted green, captured, painted red, captured again through `chrome.debugger` + `Page.captureScreenshot {fromSurface: true}`, and the second capture is red (a fresh render, not a cached frame). The tab stays inactive, the window stays minimized and window focus does not move, so D10 holds. Headless Chromium never hides a tab and cannot answer this; the spike is skipped unless `HEADED=1`. Not yet checked: a window that is fully covered by another app's window (occluded but not minimized), which Chrome treats like hidden. | R1 | Done |
| OT2 | **Answered (R1): no reflow, no page-visible change.** An overlay in the page, even in a closed shadow root in the top layer, is a `childList` mutation any `MutationObserver` sees, and a top-layer popover fires `toggle` events. R1 therefore reads the field boxes (`getBoundingClientRect`, read-only) and paints the masks onto the captured image in the worker instead (RD3 amended). e2e `recording.spec.ts` "OT2" installs a `MutationObserver` and a `layout-shift` `PerformanceObserver` in the fixture and checks both counts are unchanged across a masked capture. Trade-off: the boxes are read twice around the capture and joined, so a field animating faster than that can still leak at an intermediate position; text that is not in a field is not masked (SECURITY.md). | R1 | Done |
| OT3 | **Answered (R3): yes.** Motion stops per tab above the caps in R3 Built (mutation records per second, pending records, bytes per second, snapshot size) with an `x` event; steps carry on and the replay shows pictures with "the page changed too fast". e2e `recording-motion.spec.ts` "OT3" drives a page that never stops changing. | R3 | Done |
| OT4 | Hosted viewer for presigned shares (a static page in the same bucket): useful, but it's a public HTML surface. | Sharing UX | After R4 |
