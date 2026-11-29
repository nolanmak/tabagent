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
  If a later request on the same session sends a different run id, the session's next recording uses it. A REST
  session ends on `POST /v1/session/end` (or after 30 idle minutes), which closes its recording, so a caller
  that uses one REST session per run (as Jarvis does, ending it at the end of each turn) gets one recording per
  run. CLI tool calls without `--session` share one default session; pass `--session <name>` per run.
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
| `modes` | `steps`, and later `motion`. |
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
motion/<tabId>.jsonl.gz   (later, R3) DOM events for motion playback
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
`stepCount`, `frameCount`, `bytes` (`frames`, `steps`, `total`).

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
| `motion` | Reserved for motion playback (R3): `{ url: (tabId) => string }` for `motion/<tabId>.jsonl.gz`. Ignored by this version, which shows a recording's steps. |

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
script) and only from `http(s):`, `blob:` or `data:image/...` URLs, and sends no referrer. Motion playback (R3)
will render recorded DOM in a sandboxed iframe with scripts disabled and no network.

A dashboard can also skip the player and draw steps itself from `steps.jsonl` and `frames/`.
