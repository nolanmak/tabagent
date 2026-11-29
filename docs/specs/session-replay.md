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
  - **Steps:** before each screenshot the content script overlays opaque boxes on password inputs, `autocomplete` credit-card and one-time-code fields, elements marked `data-tabagent-mask`, and any field TabAgent just filled via `auth.*` (DA2). CDP screenshots the masked render, then the overlay is removed.
  - **Motion:** values of those inputs are never recorded (replaced with `•••`), and text inside masked elements is replaced.
  - Origins on the vault, password-manager and hard denylists are never recorded: a placeholder frame says "not recorded".
  - *Why:* the bridge, the disk and S3 must never see secrets. Masking later is too late.
- **RD4. Format.** Each recording directory contains:
  - `manifest.json`: version, session label, agent (if Send-to-agent linked), started/ended, tab list, mode(s), masking version, byte sizes.
  - `steps.jsonl`: one line per action: `{seq, ts, tabId, url(origin + path, query stripped), tool, action, outcome, ms, frame: "frames/000123.jpg"}`.
  - `frames/*.jpg`: JPEG quality 70, max 1280 px.
  - `motion/<tabId>.jsonl.gz`: DOM events (full snapshot + incremental mutations + input/scroll/viewport), gzipped.

  URLs strip query strings and fragments by default, because tokens live there.
- **RD5. Steps mode capture points:** after every *acting* tool (`act.*`, `form.*`, `nav.*`, `auth.*` with the field masked, `tabs` changes) and after `page.snapshot`. Read-only tools don't produce frames (only a step line). Rate cap: at most 2 frames per second per tab, and successive identical frames are deduplicated by hash.
- **RD6. Motion mode:** a content script records the DOM, only in tabs owned by a recording session. It records a full snapshot at start and on navigation, mutations batched every 250 ms, input (masked), scroll and resize. It doesn't record canvas, video, WebGL or cross-origin iframe internals; those show as grey placeholders. It pauses when the tab leaves the session. The script code must be our own (no third-party recorder bundled), tested in pure modules.
- **RD7. Retention:** keep 14 days or 2 GB total by default, whichever is hit first, oldest deleted first. Both are configurable. `tabagent recordings list|show|delete|prune` CLI.
- **RD8. Replay page** (`replay.html?recording=<id>`, an extension page, reading from the bridge over the socket):
  - A left list of steps, with an icon and summary per tool, each clickable.
  - The main view shows the frame (steps) or the re-rendered DOM (motion), with a scrubber, play/pause, 1×/2×/4× speed, and a "jump to next action" button.
  - Motion playback renders inside a sandboxed iframe with scripts disabled and no network (CSP `default-src 'none'`, images as data URIs only), so a recorded page can never execute.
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
  - *Exit:* e2e: with recording on, an agent flow on a fixture produces `steps.jsonl` and frames. Password and card fields are masked in the JPEGs (pixel test on a known-colour field). Denylisted origins give placeholders. Retention prune works.
- **R2. Replay page for steps.** RD8 for steps, plus entry points.
  - *Exit:* e2e: open a recording, scrub, step through, jump from a chat tool row; no horizontal overflow.
- **R3. Motion recording.** RD6 plus motion playback in the Replay page (sandboxed).
  - *Exit:* e2e: record a fixture with typing, scroll and navigation; replay reproduces DOM states at chosen timestamps; masked input values never appear in the motion files (grep test); a recorded `<script>` never runs in replay.
- **R4. S3 upload.** RD9, RD10, CLI and Replay button.
  - *Exit:* unit tests with a stub `aws` on PATH (argv recorded: never public ACL, SSE always set, profile passed through); refusal paths; presign output parsed; e2e against the stub. One optional manual run against a real bucket, documented.
- **R5. External-viewer contract.** RD12: run ids end to end, `recordings list --run --json`, `docs/recording-format.md` + JSON Schema, `dist/replay-player/` bundle, `replay.record always`.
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
| OT1 | Does `Page.captureScreenshot` return a fresh render for a fully hidden tab on current Chrome without bringing it forward (no D10 violation)? Spike on a background tab and a minimized window. | R1 | First task of R1 |
| OT2 | Overlay masking vs. layout shift: does adding overlay boxes cause visible reflow or trigger page scripts? Measure on the fixture set from #169. | R1 | R1 |
| OT3 | Motion recording cost on heavy SPAs: cap mutations per second and fall back to steps-only with a notice above the cap? | R3 | R3 spike |
| OT4 | Hosted viewer for presigned shares (a static page in the same bucket): useful, but it's a public HTML surface. | Sharing UX | After R4 |
