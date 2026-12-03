# Recording format and the external-viewer contract

TabAgent can record what an agent does in Chrome (see [specs/session-replay.md](specs/session-replay.md)). This
page is the contract for programs that read those recordings without TabAgent's own Replay page: dashboards,
CI reports, audit tools. It covers how to tag work with a run id, how to find a run's recordings, the files on
disk and in S3, and the standalone player.

TabAgent never pushes recordings anywhere. A dashboard finds them with `tabagent recordings list --json` on the
machine that ran the agent, or reads them from the user's own S3 bucket after an upload.

## Run ids

A run id ties recordings to the caller's unit of work (a chat turn, a CI job). Jarvis passes its turn ref,
`web:<turn_id>`.

| How the caller reaches TabAgent | Where the run id goes |
|---|---|
| `tabagent mcp` (stdio MCP server) | `TABAGENT_RUN_ID` and optional `TABAGENT_RUN_LABEL` in the server's environment |
| A CLI tool call (`tabagent nav.goto ...`) | the same environment variables |
| REST (`POST /v1/<tool>`, `/v1/session/end`, `GET /v1/inbox`) | header `x-tabagent-run`, optional `x-tabagent-run-label` |
| MCP over HTTP (`/mcp`) | the same headers, on every request of the session |

- **Format:** `[A-Za-z0-9:_-]{1,128}`. Anything else is refused: REST answers `400 BAD_REQUEST`, and `tabagent mcp`
  or the CLI exits with an error. A caller that tags its work expects to find it, so a bad id is never dropped
  silently.
- **Label:** free text for people, at most 200 characters, control characters removed. On REST it is
  percent-encoded UTF-8 (`encodeURIComponent`), since header values are bytes; a plain ASCII label without `%`
  needs no encoding. The label is stored only when there is a run id, and it is never used in paths or keys.
- **Scope:** the run id belongs to a TabAgent session (one `tabagent mcp` process, or one REST
  `x-tabagent-session`). A recording takes the run id its session has when the recording starts and keeps it.
  If a later request on the same session sends a different run id, the bridge closes the session's open
  recording before that request runs, and the request starts a new recording tagged with the new run id. Each
  run therefore gets its own recording, which closes as soon as the next run starts.
- **When a recording closes:** when its session ends (`POST /v1/session/end`, the `tabagent mcp` process
  exiting, or a REST session's 30-minute idle expiry), when the session moves to another run id (above), or
  after `replay.idleCloseMinutes` (default 2) with no tool call. A recording closed for one of the last two
  reasons leaves the session open, and the session's next call starts a new recording (new `recordingId`, same
  run id if it still has one). So a run can have more than one recording; `recordings list --run` returns them
  all. A recording has `endedAt` once it is closed, and `replay.s3.auto` uploads it then, so a caller that
  never ends its session still sees its recording closed and uploaded within a few minutes. CLI tool calls
  without `--session` share one default session; pass `--session <name>` per run.
- **Example (REST):**

  ```bash
  curl -s http://127.0.0.1:47615/v1/nav.goto \
    -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
    -H "x-tabagent-session: turn-42" -H "x-tabagent-run: web:42" -H "x-tabagent-run-label: Book%20a%20table" \
    -d '{"url":"https://example.com"}'
  ```

Recording itself is still the user's choice: the panel toggle, the panel setting, or
`tabagent config replay.record always` on an unattended machine. A run id never turns recording on.

## Finding a run's recordings

```bash
tabagent recordings list --run web:42 --json
```

prints one JSON array, newest first ([schema](schemas/recording-list.schema.json)). With `--run`, `--session` or
`--json` every match is returned unless `-n <count>` limits it (the human listing shows 20).

```json
[
  {
    "id": "r-3f9c2a1b7d4e6f80",
    "runId": "web:42",
    "runLabel": "Book a table",
    "sessionId": "rest:jarvis:turn-42",
    "sessionLabel": "jarvis",
    "startedAt": "2026-11-28T18:02:11.204Z",
    "endedAt": "2026-11-28T18:03:40.019Z",
    "modes": ["steps"],
    "steps": 14,
    "frames": 9,
    "maskFailed": false,
    "bytes": 1203311,
    "dir": "/home/me/.tabagent/recordings/rest_jarvis_turn-42-1a2b3c4d/r-3f9c2a1b7d4e6f80",
    "upload": { "state": "uploaded", "s3Uri": "s3://my-bucket/tabagent/runs/web:42/r-3f9c2a1b7d4e6f80/", "at": "2026-11-28T18:03:52.000Z" },
    "formatVersion": 1
  }
]
```

| Field | Meaning |
|---|---|
| `id` | Recording id, `r-` + 8 to 32 lowercase hex/alphanumerics. Also the directory name. |
| `runId`, `runLabel` | The caller's run tag; absent for untagged sessions. |
| `sessionId`, `sessionLabel` | The TabAgent session and its label (token name or MCP client name). |
| `sessionName` | The name the user gave the session, when renamed (`tabagent sessions rename`, or the pencil in the side panel). Optional. |
| `startedAt`, `endedAt` | ISO times. No `endedAt` while the recording is still being written. |
| `modes` | `steps`, plus `motion` when the recording also holds a DOM recording. |
| `steps`, `frames` | Step lines and distinct frame files. |
| `maskFailed` | Some step holds a "mask-failed" placeholder instead of a picture. |
| `bytes` | Size of the directory on disk. |
| `dir` | Absolute local path of the recording directory. |
| `upload` | `null` if never uploaded, else the last attempt: `state` (`uploaded` or `failed`), `s3Uri` of the recording folder, `at`. |
| `formatVersion` | The recording's manifest `formatVersion`. |

## Files

A recording is one directory, the same locally and in S3:

```
manifest.json      the recording: ids, session, run, times, counts, masking version
steps.jsonl        one JSON object per line, one line per tool call, in seq order
frames/000001.jpg  masked JPEGs (quality 70, at most 1280 px), named by the step that first produced them
motion/000001.jsonl.gz   DOM events for motion playback, gzipped JSON lines, in chunks (only with motion)
upload.json        local only: the last S3 upload attempt (never uploaded)
replay.zip         S3 only: the whole directory zipped, for the Replay page's Import
```

- **Local:** `~/.tabagent/recordings/<session dir>/<recordingId>/` (`$TABAGENT_HOME/recordings/...` when set).
  Directories are `0700` and files `0600`: recordings can show personal data.
- **S3** (`tabagent recordings upload`, see the S3 docs): `<prefix>/runs/<runId>/<recordingId>/` when the
  recording has a run id, else `<prefix>/sessions/<sessionId>/<recordingId>/`. `prefix` defaults to `tabagent/`.
  `manifest.json` is uploaded last, so a folder with a manifest is complete.

### manifest.json

[Schema](schemas/recording-manifest.schema.json). Fields: `formatVersion`, `recordingId`, `sessionId`,
`sessionLabel`, `source` (`session`, `setting` or `config`: what turned recording on), `runId`, `runLabel`,
`agent` (reserved), `startedAt`, `endedAt`, `tabs` (Chrome tab ids), `modes`, `maskingVersion`, `maskFailed`,
`stepCount`, `frameCount`, `bytes` (`frames`, `steps`, `motion`, `total`), and `motion` once the recording holds
motion: `chunks` (the files are `motion/000001.jsonl.gz` up to that number), `events`, `bytes` (compressed, on
disk) and `capped` (`size`: the recording reached its motion cap, `replay.motionMaxMB`, default 50 MB; later
motion was not kept), and `sheetsSkipped` (stylesheets whose text was over the size caps; they replay as links).

### steps.jsonl

[Schema](schemas/recording-step.schema.json), one object per line. Fields: `seq` (from 1), `ts` (epoch ms when the
call finished), `tabId` (or `null`), `url`, `tool`, `action`, `outcome` (`ok`, `error` or `denied`),
`errorCode`, `ms` (call duration), `frame`, `notRecorded`, `frameSkipped`, `masks`, `runId`.

- `url` is origin + path. Query strings, fragments and credentials are always removed (tokens live there). A page
  that is never recorded (vault, password manager, denylisted) keeps only its origin.
- `frame` is the picture after the step, relative to the directory. Identical successive pictures of a tab point
  at the earlier file, so several lines can share one `frame`.
- `notRecorded` (`denylisted`, `vault`, `hard-denied`, `mask-failed`): `frame` is a grey placeholder, never the page.
- `frameSkipped` (`read-only`, `rate`, `lite`, `no-tab`, `capture-failed`): no picture for this step. Show the
  previous one.
- `masks`: how many boxes were painted over secret fields before the JPEG was encoded. Masking happens in the
  extension before anything leaves the tab; nothing unmasked is ever written.
- The last line can be torn while a recording is being written. Skip lines that don't parse.

### motion/NNNNNN.jsonl.gz

[Schema](schemas/recording-motion.schema.json) for one line. Motion is opt-in ("Steps + motion" in the side panel,
or `tabagent config replay.motion on`) and is recorded only in tabs of a recording session whose debugger TabAgent
already holds (not in Lite mode). Each chunk is a complete gzip file of JSON lines in time order per tab; a new chunk
starts after about 1 MB of lines, and the last one is rewritten while the recording runs. Every line has `ts` (epoch
ms), `tab` (the Chrome tab id, as in `steps.jsonl`) and `k`, the kind:

| `k` | Fields | Meaning |
|---|---|---|
| `f` | `url`, `w`, `h`, `sx`, `sy`, `doc` | Full snapshot: at the start, after every navigation, and after any gap (the bridge was away). `url` is origin + path. `doc` is the document as a node tree. Replay from the last `f` of a tab. |
| `m` | `c`, `a`, `x`, `ss` | Mutations batched over 250 ms. `c`: new child lists `{p, c}` (each child an existing node id or a new node). `a`: replaced attribute sets `{id, a}`. `x`: new text `{id, v}`. `ss`: stylesheet links whose captured text is now known `{id, hash}` (see `c`). |
| `i` | `id`, `v`, `ch`, `si` | A form field's value, checked state or selected index (read every 250 ms, so programmatic changes count). |
| `s` | `id`, `x`, `y` | Scroll of an element, or of the window when `id` is the document's. |
| `v` | `w`, `h` | The viewport changed size. |
| `n` | `reason`, `url` | A page that is never recorded (`denylisted`, `vault`, `hard-denied`); `url` is its origin. Nothing of it is in the file. |
| `x` | `reason` | Motion stopped for this tab: `rate` (the page changed too fast), `size` (the recording's cap) or `error`. The recording carries on with steps; show frames from here. |
| `c` | `hash`, `css`, `url`, `skip` | An external stylesheet's text, captured at record time so a replay is styled without loading anything: `css` with every `url()` and `@import` made absolute against the sheet's own URL (query strings removed, same cleaning as other CSS), keyed by `hash` and stored once per recording. `url` is the sheet's origin + path. A stylesheet `<link>` node whose text is known has `ss` (the hash); one whose text came later (it loaded later, or was cross-origin and read through the debugger) is named in an `m` line's `ss` list `{id, hash}`. Players replace such a link with a `<style>` holding the text; look the hash up across the whole recording, not only after the line. `skip: "size"` (no `css`): the sheet was over 2 MB, or the recording already held 8 MB of sheets; the link stays a link. Older recordings have no `c` lines. |
| `r` | `url`, `hash`, `mime`, `data` | An image or font the browser had already downloaded, read from its cache at record time (nothing is fetched again), so a replay shows it without loading anything. `url` is its recorded URL (origin + path), exactly as it appears in `src`, `srcset`, `poster`, `xlink:href` and CSS `url()`s; players replace that URL with a `data:` URL. `mime` (an image or font type) and `data` (base64) come only on the first line of each `hash`; later URLs with the same bytes just name it. Look the hash up across the whole recording. Only URLs that recorded content refers to are read, so images inside masked elements are never captured. A resource over 2 MB, past 30 MB per recording, or not in the cache has no line and loads by its URL when page resources are on. |

**Nodes.** `{i, t, n, ns, a, x, c, sh, v, ch, si, p, sx, sy}`: `i` id (unique per tab and document), `t` node type (1
element, 3 text, 8 comment, 9 document, 10 doctype, 11 shadow root), `n` tag or doctype name, `ns` `svg`/`math`, `a`
attributes, `x` text, `c` children, `sh` an open shadow root, `v`/`ch`/`si` form state, `p` a placeholder (`iframe`,
`canvas`, `video`, `audio`, `object`, `embed`: shown as a grey box, content never recorded), `sx`/`sy` element scroll,
`ss` on a stylesheet `<link>`: the `hash` of its captured text (a `c` line).

**What is never in a motion file** (masking happens in the tab, before anything is sent):

- Values of the fields frames mask: password inputs, `cc-*`, `one-time-code`, `current-password` and `new-password`
  autocomplete fields, inputs whose name or id says card, password or code, elements marked `data-tabagent-mask`, and
  every field TabAgent filled for sign-in. Their value is `•••` (empty when empty), a masked element keeps only
  layout attributes (`class`, `id`, `style`, `type`, size), and text inside it is `•••`. A field masked once stays
  masked, so a "show password" toggle reveals nothing. Hidden and file inputs never record a value.
- `<script>`, `<noscript>` and `<template>` content, inline event handlers (`on*`), `javascript:` and other script
  URLs, `nonce`, `integrity`, `srcdoc`, `<base href>`, `<meta http-equiv>`, and `<link>` hrefs other than stylesheets
  and icons.
- Query strings, fragments and credentials of every resource and link URL (images, stylesheets, fonts, `srcset`,
  CSS `url()` and `@import`). Signed asset URLs (S3, CDN tokens) carry their signature in the query, so such an image
  won't load in a replay; that is accepted. Paths are kept, as in `steps.jsonl`. Small inline `data:` images and
  fonts (64 KB at most) are kept.
- Cross-origin and same-origin iframe content, canvas, video, audio and closed shadow roots.

The recorder also caps itself (OT3): more than 5000 DOM changes a second for 3 seconds, a page outrunning the 250 ms
drain, more than 1 MB/s on average over 10 seconds, or a snapshot over 150,000 nodes stops motion for that tab with an
`x` line.

## formatVersion policy

- `formatVersion` is `1`. It changes only on a **breaking** change: a field removed or renamed, a type or meaning
  changed, or the directory layout changed.
- New optional fields, new enum values in `notRecorded`/`frameSkipped`/`modes`, and new files are **not**
  breaking. Readers must ignore fields and files they don't know, and treat an unknown enum value like a missing
  picture.
- The JSON Schemas describe the current version. They leave objects open (unknown fields allowed); TabAgent's own
  tests check real recordings against them with every object closed, so every field TabAgent writes is
  documented here.
- `tabagent recordings list --json` follows the same rule: fields are only added.

## The standalone player

`@nolmak/tabagent` ships `dist/replay-player/replay-player.js` (and `replay-player.css`): one dependency-free
browser script that plays a recording's steps. Serve it from your own origin (or vendor it) and point it at
presigned URLs:

```html
<div id="replay"></div>
<script src="/static/replay-player.js"></script>
<script>
  const urls = await (await fetch("/api/replays/r-3f9c2a1b7d4e6f80")).json(); // your backend presigns them
  const player = await TabAgentReplay.mount(document.getElementById("replay"), {
    manifestUrl: urls.manifest,
    stepsUrl: urls.steps,
    frameUrl: (name) => urls.frames[name], // name is "frames/000003.jpg"
  });
  player.nextAction();
</script>
```

Find the file in an installed package with `node -p "require.resolve('@nolmak/tabagent/package.json').replace('package.json', 'dist/replay-player/replay-player.js')"`.

`TabAgentReplay.mount(el, options)` returns a promise of a controller.

| Option | Meaning |
|---|---|
| `manifest` or `manifestUrl` | The parsed manifest, or a URL to fetch it from (fetched with `credentials: "omit"`). |
| `steps` or `stepsUrl` | Parsed steps or the raw `steps.jsonl` text, or a URL to fetch it from. |
| `frameUrl(name)` | URL of a frame given its relative name. Default: next to `manifestUrl` (fine for an unsigned folder, not for presigned URLs, which are per object). |
| `start` | Step index to open at. |
| `onStep(index, step)` | Called when the shown step changes. |
| `shadow` | Render in a shadow root with the bundled styles (default `true`). With `false`, include `replay-player.css` yourself. |
| `css` | Replace the bundled styles inside the shadow root. |
| `fetch` | A `fetch` to use instead of the global one. |
| `motion` | Motion playback, when the manifest has `motion`: `{ url: (name) => string }` gives the URL of a chunk, `name` being `motion/000001.jsonl.gz` (default: next to `manifestUrl`, like frames; pass this for presigned URLs). Or `{ lines }` with the chunk texts already fetched. `false` shows steps only. |
| `resources` | Let the rebuilt page load what wasn't captured at record time (images, fonts, sheets) from the recorded site by URL. Default `true` (full-site replay): a recorded page can plant URLs (beacons, path-only GET actions) that fire with the viewer's cookies when watched, a risk the project accepts for complete replays. Pass `false` for recordings you don't trust: every network URL is removed from the rebuilt page and only inline styles and `data:` URLs remain (captured styles, images and fonts still show). Query strings were never recorded. |

The controller has `seek(index)`, `next()`, `prev()`, `nextAction()`, `play()`, `pause()`, `setSpeed(1|2|4)`,
`destroy()`, and the read-only `manifest`, `steps`, `index`, `playing`, `speed`. `TabAgentReplay.version` is the
player version and `TabAgentReplay.formatVersion` the highest manifest version it understands; a newer recording
still plays, with a notice.

**Fetching from S3.** The player fetches `manifestUrl` and `stepsUrl` from the page, so the bucket needs a CORS
rule allowing `GET` from the dashboard's origin. Frames are plain `<img>` loads and need no CORS. To avoid CORS,
fetch the manifest and steps on your server and pass them as `manifest` and `steps`; only the frames then load
from S3. A Content-Security-Policy for the page needs `script-src` for the player file, `img-src` and
`connect-src` for the bucket, and `style-src 'unsafe-inline'` for the player's shadow-root styles.

**Safety.** Everything in a recording is treated as untrusted. The player sets text with `textContent` only,
accepts only frame names of the form `frames/NNNNNN.jpg`, shows frames in `<img>` elements (which can't run
script) and only from `http(s):`, `blob:` or `data:image/...` URLs, and sends no referrer. Motion is rebuilt inside an
iframe with `sandbox="allow-same-origin"` (no `allow-scripts`, so nothing in it can run; same-origin only lets the
player build the DOM), not focusable or clickable, with `referrerpolicy="no-referrer"`, and a CSP meta in its srcdoc:
`default-src 'none'; script-src 'none'; img-src data: https: http:; style-src 'unsafe-inline' https: http:;
font-src data: https: http:; media-src 'none'; frame-src 'none'; child-src 'none'; object-src 'none';
connect-src 'none'; form-action 'none'; base-uri 'none'`, where the `https: http:` sources are present only when
`resources` is `true`. The player sanitises every attribute and text from the file again, with the same rules as the recorder,
because a file is untrusted: a recorded `<script>` becomes an empty `<script type="text/x-tabagent-inert">`. Chunk
names must match `motion/NNNNNN.jsonl.gz`. Fetching chunks needs the same CORS rule as `manifest.json`, and
unpacking them needs `DecompressionStream` (every current browser).

A dashboard can also skip the player and draw steps itself from `steps.jsonl` and `frames/`.
