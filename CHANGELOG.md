# Changelog

All notable changes to the `@nolmak/tabagent` npm package and the TabAgent extension. Both ship with
the same version (see [docs/release.md](docs/release.md)).

## Unreleased

### Finished tasks keep unfinished work open

- `task.end` closes the task's tabs only when the outcome is `success`. `failed` and `abandoned` leave them open.
- A tab where the agent typed, filled or uploaded something and has not submitted it stays open too. A submit
  the page refuses (missing or invalid fields) does not count as submitted.
- `keepTabs: true` keeps every tab, `keepTabs: false` closes every one. The result lists `keptTabs`.
- Not tracked: input the user typed by hand, ticks and dropdowns on their own, and a multi-step form after it
  moves to a new page.

### `@nolmak/tabagent-core`

- The code that reads and drives tabs is now a package of its own (`packages/core`), for other extensions to embed
  under their own policy. Every action asks a required `guard`, and the page is held to what the guard saw.
  TabAgent uses the same code; nothing about its tools changed.

### Pages that frame an extension URL

- `page.snapshot` works on a page that frames a `chrome-extension://` URL. Chrome blocks debugging such a tab, so the
  snapshot reads the top document without the debugger, shows the frame as a placeholder and says so in `warning` (#175).

### Approve prompts from a paired phone

- `tabagent approve --pair-phone --name <phone>` (Touch ID or the login password first, macOS) prints a one-time
  pairing URL and waits. The phone creates a passkey, both show the same 6-digit code, and the phone is paired
  only when you type `y` at the machine; after that it approves prompts from `https://<approvals.publicName>/approve`
  with Face ID, with nobody at the machine. Each answer signs its own single-use nonce. `--list-phones` and
  `--revoke-phone <name>` manage phones.
- The page has its own listener on `127.0.0.1:47617`, published with
  `tailscale serve --bg --https=443 http://127.0.0.1:47617`. Set the name with `tabagent config approvals.publicName`.
- A **Stop TabAgent** button on the page runs the kill switch behind a passkey check.
- `tabagent config approvals.notify <https webhook>` posts one Discord message per new prompt
  (`approvals.machineLabel` names the machine). The message holds no link that approves anything.
- The extension accepts the new answer channel `passkey`; the `decision` event records it.

### Saved personal details for form filling

- `tabagent details setup` asks for your name, email, phone, company and address, one field at a time (Enter
  keeps a value, `-` clears it). `tabagent details set|unset|show [--reveal]|path` edit them directly.
- They live in `~/.tabagent/details.json` (0600), outside any repo or skill folder, so they can't be committed
  or synced with the skill. `show` masks values unless you pass `--reveal`.
- Agents read them with the new `form.details` tool (forms and auth profiles; not core, to stay in budget) and
  fill forms with `form.fill`. With nothing saved it returns a hint to run setup.

### Switch a session to another Chrome profile, with your approval (#248)

- `browsers {action: "switch", profile}` moves the agent's session to another connected Chrome profile. You
  approve it in that profile's side panel ("<agent> wants to move from "work" to "home"", Deny / Allow once);
  YOLO there skips the prompt, like other risky actions. Each move is audited as `browser.switch` and shown in
  the target profile's activity feed. Denied or unanswered: the session stays where it was.
- The old profile keeps the session's tabs open but drops their ownership.
- `tabs` naming another profile now points at the switch instead of only "start a new session". Helper
  subagents that share their parent's MCP session can now reach a second profile.
- The core tool budget is 2350 tokens (was 2300) for the switch's two parameters.

### Clear one site's data, to get out of a stuck sign-in (#249)

- New `site.clear_data {url?, types?, reload?}` in the default `core` profile, so Claude Code and Codex
  have it with no client config. It does what the lock icon's "Delete data for this site" does: the
  site's registrable domain (eTLD+1) and every subdomain, on http and https. An agent whose sign-up left
  every page redirecting to the same step can start over instead of asking the user to click through
  Chrome.
- Default types: cookies, localStorage, indexedDB, cacheStorage, serviceWorkers, fileSystems; `cache` (the
  HTTP cache) when asked. Cookies are deleted one by one with `chrome.cookies` across subdomains, partitioned
  ones too, then `chrome.browsingData.remove` sweeps the site's origins. Chrome cannot list which origins hold
  storage, so storage goes for the site, `www`, and every subdomain seen in a cookie or a session tab.
  Afterwards the session's tabs on that site reload (`reload: false` to skip).
- It signs the user out there, so it asks in the side panel ("clear cookies and site data for example.com:
  you'll be signed out there", category b) unless YOLO is on. Browser and extension pages, a shared suffix
  such as `github.io`, and any site that holds a password-manager, Google account or denylisted host
  (`www.google.com` included) are refused before the prompt, YOLO or not. Every call is audited with the site
  and types; the bridge adds the session and browser.
- The extension now declares the `browsingData` permission. The `core` tool budget is 2300 tokens (was 2200).

### Upload files to drop zones, from the core tools (#230)

- `act.upload` is in the default `core` profile, so every agent can attach files. The core tool list still fits
  its 2100-token budget: `tabId` no longer repeats "Default: active tab" in every tool (the MCP instructions say
  it once) and three descriptions are shorter.
- The ref no longer has to be the `<input type=file>`. `act.upload` finds the input that goes with it: one inside
  it, its `<label>`'s control, the only one in the nearest drop zone or form container around it (up to 6 levels),
  or the only one on the page. Several candidates are not guessed at: the error lists their refs.
- A drop zone with no file input gets a real file drop (CDP `Input.dispatchDragEvent` dragEnter, dragOver, drop
  at its centre), so React and dropzone handlers receive the files. If the page does not change, the call fails
  `NOT_ACTIONABLE` instead of reporting success.
- The result says which input was used (`input`) and how it was found (`via`: `self`, `descendant`, `label`,
  `zone`, `page`, `chooser` or `drop`).
- A path outside the upload dirs fails with an error that names the allowed dirs and the fix: copy the file into
  `~/.tabagent/uploads`, or have the user run `tabagent config add-upload-dir <dir>`. Every upload still asks
  the user.

### Name each Chrome profile by its email at pairing (#227)

- Clicking Pair in the side panel now asks Chrome, in the same click, for the optional `identity` and
  `identity.email` permissions, so the profile is named by its Google account email with no extra step.
  Pairing goes ahead whether you allow or deny it.
- Profiles paired earlier with no email name and no label get a one-time "Name this profile by its Google
  account email?" prompt (Allow / Not now). Not now is remembered and the prompt never returns. The Settings
  button "Use my Chrome account email" stays.
- A label you set in Settings now wins over the account email (it was the other way round); with neither,
  the name is still `Profile <short id>`.

### Start a download, e.g. a PDF open in Chrome's viewer (#233)

- New `downloads.start {url?, filename?, tabId?}` (profile `data`, and `full`). With no url it saves the
  session tab's current document: a PDF open in Chrome's built-in viewer (a protected page TabAgent cannot
  click into), or the PDF an HTML page embeds. A url must be http, https, data or blob; `file:`,
  `chrome:`, `javascript:` and the rest are refused. `filename` is reduced to a plain name in Downloads.
- It goes through `chrome.downloads.download`, so the user's cookies apply and signed-in files work. The
  download belongs to the session: `downloads.list`, `downloads.wait` and `downloads.read` see it. The
  result is the id, file path, state, mime and bytes, or the id and `in_progress` (then `downloads.wait`).
- Gated like `act.upload` (category e): the side panel asks with the file name, origin and session, unless
  YOLO is on. The denylist and site policies still apply in YOLO, a url on another origin than the tab's
  is checked too, and every start is in the audit log.
- Not in `core`: the core list has no room in its 2100-token budget. To fit `full` in its 8000 tokens, the
  `downloads.*` descriptions are shorter.

### Reload the extension from the CLI (#224)

- `tabagent extension reload [--browser <name>]` asks the connected extension to reload itself from disk and waits
  (up to 15 s) for it to reconnect, then prints its version and build id. Every connected Chrome profile by default.
  Only your CLI's own token can do this; it is not a tool, and agent tokens get 403. Each reload is audited
  (`extension.reloaded`).
- `tabagent extension version [--json]` shows each connected profile's extension version and build id. The build
  id is a hash of the built files, set in the manifest's `version_name` (`TABAGENT_BUILD_ID` overrides it).
- Builds from before this release cannot reload themselves: the command exits 1 and says to click ↻ in
  chrome://extensions once.

### Live view outside the browser (opt-in, #218)

- Watch an agent's tab from outside the side panel: `GET /v1/live` streams masked frames, steps and status as
  server-sent events for one session (`session=`), a run (`run=`, waits for it) or whatever acted last
  (`follow=active`); `GET /v1/live/sessions` lists what you may watch. See [docs/live-view.md](docs/live-view.md).
- Off by default: `tabagent config live.enabled on` or Settings → "Allow live view outside the browser";
  `live.fps` (1-5, default 2) and `live.allowGmail`. Agents cannot turn it on.
- A client watches its own sessions; everyone's needs your CLI token or `tabagent token create <name> --viewer`.
- Frames are masked like recordings and taken only while someone watches; denylisted, password, account,
  mail and browser pages show a placeholder. Nothing is stored. A watched session's row shows "Live: N viewers".
- `tabagent watch` (#219) draws the agent's tab in your terminal: kitty graphics in Ghostty, kitty and WezTerm,
  inline images in iTerm2, a text view elsewhere. `--session`, `--run` or (default) the active session;
  `--list`, `--format`, `--fps`, `--once`. Keys: `q` quit, `p` pause, `s` save the frame.

### Agents in Gmail (opt-in, #188)

- "Allow agents in Gmail" in the side panel's Settings, or `tabagent config gmail.allow on|off`: agents
  can open mail.google.com to read, write and reply. Off by default; agents cannot turn it on. Every send
  still asks in the side panel (Send, reply Send, Schedule send, Ctrl/Cmd+Enter). A "Gmail open to agents"
  line with a Turn off button stays in the panel while it is on, and every change is audited
  (`policy.gmail_change`). passwords.google.com, myaccount.google.com and password managers stay blocked.

### Session recording (#171)

- Record what an agent does in a tab, even a tab that is never on screen: one masked picture and one
  line per action, kept on this computer under `~/.tabagent/recordings` (14 days or 2 GB, configurable
  with `tabagent config replay.retentionDays` / `replay.maxGB`). Off by default: turn it on per session
  with the Record button in the side panel's Sessions list, for every session in Settings, or with
  `tabagent config replay.record always`. Agents cannot turn it on. A red dot and a REC badge show while
  it records.
- Passwords, card numbers, one-time codes, fields TabAgent filled during sign-in and anything marked
  `data-tabagent-mask` are covered before the picture leaves the extension. Denylisted sites and
  password or mail pages are never recorded; URLs lose their query strings and fragments.
- `tabagent recordings list | show | delete | prune` (with `--json`).
- Upload a recording to your own S3 bucket with the AWS CLI (`tabagent recordings upload <id>`,
  `tabagent config replay.s3.*`), and share it with presigned links for up to 7 days
  (`tabagent recordings share <id>`). Every copy is server-side encrypted, nothing is ever made
  public, TabAgent never touches AWS credentials, and recordings with stale or failed masking are
  refused unless forced from the CLI. See [docs/replay-s3.md](docs/replay-s3.md)
  ([#174](https://github.com/nolanmak/tabagent/issues/174)).
- A recording now closes after 2 minutes without a tool call (`tabagent config replay.idleCloseMinutes
  <1-60>|default`), and when its session moves to a new run id (`x-tabagent-run` / `TABAGENT_RUN_ID`).
  Before, it only closed when its session ended, which for a REST client that never calls
  `/v1/session/end` meant waiting for the 30-minute idle expiry. The session stays open, and its next
  call starts a new recording. `replay.s3.auto` uploads each recording when it closes
  ([#199](https://github.com/nolanmak/tabagent/issues/199)).
- Every tool call that finishes while its session records now writes its step. A frame capture that took
  longer than 3 seconds (a slow page, a busy tab) used to hold the step back, and a session that ended in
  the meantime lost it; the step is now written with no picture (`frameSkipped: capture-failed`), and a
  recording closes only after the steps already on their way
  ([#203](https://github.com/nolanmak/tabagent/issues/203)).
- Fewer steps without a picture on a busy computer: a frame capture that gets no answer within a second
  is asked again once, which Chrome answers at once. Nothing is brought to the front
  ([#207](https://github.com/nolanmak/tabagent/issues/207)).

### Replay page (#172)

- `replay.html?recording=<id>` plays a recording step by step: a list of steps (icon, summary, outcome,
  time), the picture for each step (placeholders for pages that were never recorded), a scrubber,
  play/pause at 1×, 2× or 4×, previous/next step and previous/next action, and the keyboard (←/→,
  Shift+←/→, Space, Home/End). Recordings still being written update live.
- Open it from the new Recordings section in the side panel (grouped by session, newest first, with
  size and Delete), from a session's Replay link in Sessions, or from a TabAgent tool row in the agents
  chat, which opens the replay at the step that call recorded.
- Recordings are read only over the paired extension socket (`recording.list | get | frame | delete`,
  advertised as `recording.read`); there is no REST route and no agent tool for them.
- The Replay page has an **Upload to S3** button when the bridge supports it (#174): it shows the S3 URI,
  or the refusal and its hint (a masking refusal can only be forced from the CLI).

### Motion recording (#173)

- "Steps + motion" in Settings (or `tabagent config replay.motion on`) also records the page itself, so a
  replay plays like a video: a full snapshot, then DOM changes, typed values, scrolling and resizes every
  250 ms, in `motion/NNNNNN.jsonl.gz` next to the steps. Our own recorder, no new dependency. Agents can't turn
  it on.
- Masked in the tab before anything is sent: values of password, card and code fields and of fields TabAgent
  filled are `•••` (and stay masked if a page reveals them), `data-tabagent-mask` content is `•••`, hidden
  inputs keep no value, page scripts and inline handlers are left out, and resource URLs lose their query
  strings. Denylisted, vault and mail pages get a "not recorded" marker only.
- Caps: a page that changes too fast stops motion for that tab (the replay falls back to pictures with a
  notice), and a recording keeps at most 50 MB of motion (`tabagent config replay.motionMaxMB`).
- The Replay page and the standalone player rebuild the page in a sandboxed iframe that can't run script,
  synced to the step timeline (a Motion / Pictures toggle, step markers on the scrubber). Nothing loads from
  the recorded site unless you turn on "Page images and styles" for that recording (it sends your cookies for
  the site; the player's `resources` option is off by default too). Motion is uploaded
  and zipped with the rest of the recording. Format: [docs/recording-format.md](docs/recording-format.md)
  and `docs/schemas/recording-motion.schema.json`.

### Run ids and the replay player for dashboards (#176)

- Tag an agent's work with a run id: `TABAGENT_RUN_ID` (and `TABAGENT_RUN_LABEL`) in the environment of
  `tabagent mcp` or a CLI call, or the `x-tabagent-run` header on REST and `/mcp`. Recordings store it in
  `manifest.json` and every step line; `tabagent recordings list --run <id> --json` finds them. Malformed run
  ids are refused.
- Breaking: `tabagent recordings list --json` now prints one JSON array (`id`, `runId`, `steps`, `upload`,
  `formatVersion`, ...) instead of one object per line.
- The recording format is a published contract: [docs/recording-format.md](docs/recording-format.md) with JSON
  Schemas under `docs/schemas/`.
- The npm package ships `dist/replay-player/replay-player.js`, a dependency-free player a dashboard can serve
  to play a recording from presigned S3 URLs (`TabAgentReplay.mount(el, {...})`).

### Sign-in

- A site can sign in without asking (`authAuto`): sign-ins and codes on that exact origin skip the
  prompt, and the audit log marks each one. Choosing `full` in the side panel turns it on. It is
  never available on password-manager, vault or denylisted hosts, and `policy.site_change` can
  request it with a visible approval. The side panel's new Sign-in column shows and revokes Always
  grants and has an "always allow texted/emailed codes" toggle
  ([#131](https://github.com/nolanmak/tabagent/issues/131)).

### Agents

- Chat page and panel polish: on narrow windows the header title opens a session picker; ↑ in an
  empty message box edits the last message sent from the page; keyboard focus stays on the same
  session when the list refreshes; Quick send for a connected session only offers Send; and
  **Working…** clears as soon as the agent's final reply arrives
  ([#159](https://github.com/nolanmak/tabagent/issues/159)).
- Live view: while a connected session drives a tab, its chat page shows the tab live (a read-only
  screencast above the message box, with a tab picker and a larger view). Side panel rows and the chat
  rail show a pulsing **Working in browser** badge with the tab's title, or the tab count when idle.
  Frames stay inside the extension; password-manager, mail and browser pages are never shown
  ([#164](https://github.com/nolanmak/tabagent/issues/164)).
- Open the tab a session is using: in the side panel's Agents list, click the **Working in browser** /
  tab count badge to bring that session's tab (and its window) to the front; with several tabs, the ▾
  next to it lists them by title. The chat page's live view has an **Open tab** button. View only: the
  agent keeps the tab. A tab that has closed shows **Tab closed**; no new tab is ever opened
  ([#202](https://github.com/nolanmak/tabagent/issues/202)).

## 0.2.0 (2026-11-27)

`PROTOCOL_VERSION` is unchanged (1): every wire change since 0.1.0 is additive, so a 0.1.0 extension
still pairs with a 0.2.0 bridge and the reverse. Update both anyway to get the new features, and
restart running agent sessions so their `tabagent mcp` picks up 0.2.0.

### Send to agent

- Send a message, the current tab or a selection from the side panel to a local Claude Code or Codex
  agent ([#115](https://github.com/nolanmak/tabagent/pull/115),
  [#121](https://github.com/nolanmak/tabagent/pull/121),
  [#128](https://github.com/nolanmak/tabagent/pull/128),
  [#132](https://github.com/nolanmak/tabagent/pull/132)).
- Claude Code sessions link back to the bridge through `/v1/inbox` and get messages on their next
  tool call ([#130](https://github.com/nolanmak/tabagent/pull/130)). Instant delivery through
  channels is available as an experiment ([#138](https://github.com/nolanmak/tabagent/pull/138)).
  See [docs/send-to-agent.md](docs/send-to-agent.md).
- Sending a tab grants the linked agent that tab ([#143](https://github.com/nolanmak/tabagent/pull/143)).
- `tabagent setup claude` and `tabagent setup codex` point an agent's MCP entry at
  `npx -y @nolmak/tabagent@latest mcp` so sessions always link
  ([#154](https://github.com/nolanmak/tabagent/pull/154)).
- Readable session titles, and the panel never spawns a new agent by surprise
  ([#149](https://github.com/nolanmak/tabagent/pull/149)).

### Sign-in

- Agents complete Sign in with Google: codes, challenge pages, account choice
  ([#86](https://github.com/nolanmak/tabagent/pull/86), [#87](https://github.com/nolanmak/tabagent/pull/87),
  [#102](https://github.com/nolanmak/tabagent/pull/102)).
- `auth.signup` creates accounts with a Bitwarden-generated password and `auth.confirm_link` follows
  confirmation emails ([#126](https://github.com/nolanmak/tabagent/pull/126),
  [#120](https://github.com/nolanmak/tabagent/pull/120), [#127](https://github.com/nolanmak/tabagent/pull/127)).
- `auth.code` reports the next step ([#136](https://github.com/nolanmak/tabagent/pull/136)); sign-in can
  be unlocked on bank hosts ([#101](https://github.com/nolanmak/tabagent/pull/101)).
- Bitwarden can stay unlocked across restarts, unlocks safely at any time and pulls from the server
  ([#77](https://github.com/nolanmak/tabagent/pull/77), [#99](https://github.com/nolanmak/tabagent/pull/99),
  [#122](https://github.com/nolanmak/tabagent/pull/122), [#129](https://github.com/nolanmak/tabagent/pull/129),
  [#144](https://github.com/nolanmak/tabagent/pull/144)).
- CAPTCHA solving with `captcha.solve` and per-token `autoCaptcha`
  ([#63](https://github.com/nolanmak/tabagent/pull/63)); remote handoff page over Tailscale
  ([#62](https://github.com/nolanmak/tabagent/pull/62)).

### Policy and settings tools

- `policy.site_change` and `policy.mode_change`: agents ask for per-site changes, YOLO mode or
  `devAllowSensitive`, and the user approves them ([#124](https://github.com/nolanmak/tabagent/pull/124),
  [#145](https://github.com/nolanmak/tabagent/pull/145), [#71](https://github.com/nolanmak/tabagent/pull/71)).
- `settings.get`, `settings.change` and `session.kill_all` ([#135](https://github.com/nolanmak/tabagent/pull/135)).
- `workflow.edit_draft` edits draft recipes from the CLI ([#148](https://github.com/nolanmak/tabagent/pull/148));
  recordings capture more step kinds ([#72](https://github.com/nolanmak/tabagent/pull/72),
  [#73](https://github.com/nolanmak/tabagent/pull/73)).
- YOLO mode allows every site and turns sign-in on everywhere
  ([#52](https://github.com/nolanmak/tabagent/pull/52), [#116](https://github.com/nolanmak/tabagent/pull/116)).
- `form.blockers` explains why a form can't submit ([#65](https://github.com/nolanmak/tabagent/pull/65)).

### Approvals

- Approve prompts with Touch ID or a phone page when no side panel is open
  ([#150](https://github.com/nolanmak/tabagent/pull/150)); the approval window pops up when no panel is
  open ([#51](https://github.com/nolanmak/tabagent/pull/51)).
- The restart lock explains itself and can be ended by the user
  ([#141](https://github.com/nolanmak/tabagent/pull/141)).

### Side panel

- Agents section with composer and feed ([#128](https://github.com/nolanmak/tabagent/pull/128)), click a
  session to view its tab ([#134](https://github.com/nolanmak/tabagent/pull/134)), search the Sites list
  ([#119](https://github.com/nolanmak/tabagent/pull/119)), "full" also enables sign-in and pre-approvals
  ([#125](https://github.com/nolanmak/tabagent/pull/125)).
- No more horizontal scrolling and clearer wait labels
  ([#98](https://github.com/nolanmak/tabagent/pull/98), [#75](https://github.com/nolanmak/tabagent/pull/75)).

### Fixes and hardening

- Closed credential readback and submit-gate bypasses ([#54](https://github.com/nolanmak/tabagent/pull/54)).
- Pairing codes last 30 minutes; one live extension socket across a reload
  ([#53](https://github.com/nolanmak/tabagent/pull/53), [#56](https://github.com/nolanmak/tabagent/pull/56)).
- Custom hidden-input checkboxes and radios toggle, found controls resolve to their rendered instance,
  and unreadable checkbox state is reported as unverified
  ([#55](https://github.com/nolanmak/tabagent/pull/55), [#58](https://github.com/nolanmak/tabagent/pull/58),
  [#60](https://github.com/nolanmak/tabagent/pull/60)).

## 0.1.0 (2026-11-23)

First release, published as `@nolmak/tabagent`.
