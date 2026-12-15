# Workflows: capture, review, replay and schedule

A workflow is a browser task recorded once, checked by you, and then repeated on demand or on a
local schedule. Issues #68 (capture and review) and #69 (replay, self-heal, schedule) under epic #70.

## Modes in plain language

| You want to… | What happens | What it can never do |
|---|---|---|
| **Normal mode** | TabAgent asks you before an agent uses a new site or takes a sensitive action. | — |
| **YOLO mode** | Routine "may this agent use this site?" prompts are skipped on sites you have not denied. | Change your denylist, bypass the kill switch, sign in for you, or run a sensitive workflow step. |
| **Denylist change** | An agent proposes an exact list of host patterns; it changes only if you approve it in the side panel. | Change anything silently, or from a fuzzy description. |
| **Recipe replay** | A recipe you reviewed runs again, on demand or on a schedule, in a tab its agent session owns. | Sign in, answer MFA or passkeys, upload files, or click delete/send/pay/transfer-like controls. It stops instead, even in YOLO mode. |

## Capturing (#68)

- **Agent capture:** `workflow.capture_start { tabId, source: "agent", name }` returns a `captureId`.
  The agent's own commands in that tab are recorded: navigation (including reload, back and
  forward), waits, clicks, typing, selects, checkboxes, key presses, scrolls, downloads, and uploads
  (as a step that always stops replay; file paths are never recorded). `workflow.capture_stop
  { captureId }` (or `{ tabId }`) returns the draft.
- **Manual capture:** in the side panel's Workflows section, pick a tab and press *Start manual
  capture*. Only your real (trusted) clicks, changes, selects and key presses in that tab are
  recorded, across navigations and reloads. Script-generated events are ignored.
- Both sources describe each control the same way: its role and accessible name, the landmark or
  heading around it, its visible text, and an id/test-id/name fingerprint as a fallback. Classes
  are never used, so a restyle does not change a recipe.
- Every armed tab is listed in the side panel ("Recording tab N"). Closing the tab or pressing the
  kill switch discards the capture; nothing is saved. Start, stop, discard and delete are audited.

## Review and redaction

A stopped capture is a **draft**. It lives only in the browser session's memory and is not written
to disk. In the side panel you can remove steps, add a duplicate key and a final-URL check, and
classify every typed value as one of:

- **Fixed value**: replayed as typed.
- **Input parameter** (`{{NAME}}`): supplied with each run (`workflow.run { inputs }`).
- **Secret reference**: named but never stored; a step that needs one stops for you.
- **Omit**: dropped.

Password, one-time-code, card and similar fields are detected from the page itself, never from
what was typed. Their values never leave the page during manual capture, and they can only be a
secret reference or omitted. Approving runs a schema check: a recipe with a literal or parameter
for a sensitive field, a card-number-like literal, or an unknown step is refused and nothing is
saved. Only the approved recipe (version 1, with its declared `inputs`) is written to local
storage. Agents can tidy a draft with `workflow.edit_draft`, but only you can approve it.

## Replay (#69)

`workflow.run { id, tabId, inputs? }` runs a reviewed recipe in a tab the session owns. Each run is
`queued`, `running`, then one of `succeeded`, `skipped`, `blocked`, `failed` or `cancelled`. A
blocked run carries a reason code:

| Code | Meaning |
|---|---|
| `AUTH_REQUIRED` | The page asks to sign in, enter a verification code, or use a passkey. |
| `SENSITIVE_ACTION` | An upload, a sensitive field, or a delete/send/pay/transfer/account-like control, including one the page changed into since capture. |
| `AMBIGUOUS_TARGET` | The control is missing, two candidates are equally likely, or a repair could not be verified. |
| `ASSERTION_FAILED` | A wait, the expected download, a required input, or your final-URL check did not pass. |
| `POLICY_DENIED` | Site access was refused. |
| `NO_EXTENSION` | A scheduled run came due while the bridge was not connected. |

All prohibited steps are refused before the run touches the page. `workflow.runs { id? }` lists
history; every transition is also in the audit log.

### Bounded self-heal

If a control's exact name no longer matches, candidates with the same role are scored on name,
context and visible text, and must suit the step (a typing step is never repaired onto a button).
A repair is used only when the score clears the threshold, beats the runner-up by a clear margin,
and a later postcondition (a download, a specific wait, or your URL check) can verify it. If the
run then fails, the repair is rolled back. A successful repair is only a **proposal** on the run;
the recipe keeps its trusted locator until you accept it with `workflow.review_repair` (which asks
you in the side panel).

### Idempotency

The recipe's duplicate key decides whether a run repeats: a completed run with the same key makes
the next one `skipped`. The key can use run inputs (`statement-{{PERIOD}}`) or
`{{ARTIFACT_SHA256}}`, the SHA-256 of the file the run downloaded (computed by the local bridge;
only the digest is kept). With an artifact key, a run that downloads the same file again is
skipped and the duplicate file is removed. The run manifest records each download's type, size and
hash, never its name, URL or contents.

## Scheduling

`workflow.schedule { id, tabId, cron, timeZone, inputs? }` uses five-field cron in an IANA time
zone (day-of-month and day-of-week are ORed as in standard cron). Schedules and history are stored
locally. Runs execute in your own browser, only while the bridge is connected and the scheduling
session still owns its tab; TabAgent never starts an unattended browser or stores credentials.

- A due minute runs at most once, so overlapping ticks or a repeated daylight-saving hour run once.
- A due minute while the bridge is offline records one `blocked: NO_EXTENSION` run, with no retries.
- Minutes missed while the browser was closed are not run later; the next due time runs normally.
- `workflow.unschedule { id }` stops it. Notifications outside TabAgent are not part of v1; use
  `workflow.runs` and the audit log.
