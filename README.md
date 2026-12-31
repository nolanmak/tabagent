# TabAgent


![TabAgent: an agent fills and submits a form through MCP](docs/demo.gif)

**Let any AI agent drive your real Chrome.** TabAgent is an open-source Chrome extension plus a
small local bridge that exposes your browser to Claude Code, Codex, Cursor, and any MCP or HTTP
client. Agents can navigate, read pages, pull structured data, fill forms, upload and download
files, inspect network and console activity, and get through sign-in, 2FA and CAPTCHAs. They do it
with your existing sign-ins, under permissions you control.

> Status: **pre-alpha**, not yet published. See [docs/DESIGN.md](docs/DESIGN.md) and the
> [roadmap](https://github.com/nolanmak/tabagent/issues).

## Why

- **Agent-agnostic**: one install, every agent. MCP (stdio + Streamable HTTP), REST, and a CLI.
- **Your real browser**: works in your everyday profile, where you are already logged in.
- **Sign-in and 2FA**: agents can log in with your password manager (1Password, Bitwarden, or
  Chrome's own autofill) and enter one-time codes from an authenticator, Gmail or SMS on macOS.
  Passwords and codes go straight into the page and never reach the agent; passkeys, ID checks and
  phone approvals are handed to you. See the `auth` tools in [docs/tools.md](docs/tools.md).
- **CAPTCHA solving**: `captcha.solve` gets an agent past hCaptcha, reCAPTCHA and Turnstile. It
  clicks the checkbox first, and asks a solver only if a challenge remains: CapSolver or 2Captcha
  (paid per solve), or a vision model at any OpenAI-compatible endpoint. It is off until you run
  `tabagent captcha enable`; keys stay in the bridge and the agent never sees the token. See
  [CAPTCHA solving](#captcha-solving).
- **Files both ways**: `act.upload` attaches local files; `downloads.start` saves a link, or the
  document a tab shows (such as a PDF open in Chrome's viewer), with your sign-in. Each start asks
  you first unless YOLO mode is on; the URL check, denylist, site policies and audit log apply either way.
- **Unstick a sign-in**: `site.clear_data` does what the lock icon's "Delete data for this site" does
  (cookies and storage for the site and its subdomains), so an agent caught in a half-finished sign-up
  can start over. It asks you first unless YOLO mode is on, and never touches password-manager,
  Google account or denylisted sites.
- **Token-efficient**: compact accessibility snapshots with stable element refs instead of HTML.
- **Reliable**: trusted CDP input, auto-waiting, and actionable errors.
- **Safe by default**: per-site permissions, prompts for sensitive actions, a tab group per agent,
  an audit log and a kill switch (`Alt+Shift+K`). Read [docs/SECURITY.md](docs/SECURITY.md) for what
  that does and does not protect against.

## Quick start

1. **Install the bridge** (Node 20+):

   ```bash
   npm i -g @nolmak/tabagent
   tabagent serve            # prints a pairing code
   ```

2. **Install the extension** from the Chrome Web Store, or load it unpacked: run
   `chrome://extensions` → Developer mode → Load unpacked → the copy shipped in the npm package,
   `$(npm root -g)/@nolmak/tabagent/dist/extension`.

3. **Pair**: open the TabAgent side panel (toolbar icon) and enter the code. `tabagent status`
   shows it again. A code is valid for 30 minutes; `tabagent pair` makes a new one and cancels the old.

4. **Connect your agent** (more in [examples/](examples)):

   ```bash
   tabagent setup claude --profile core,auth   # adds or updates Claude Code's tabagent MCP server
   tabagent setup codex  --profile core,auth   # the same for Codex
   tabagent skill install --claude --codex     # optional usage skill
   ```

   `tabagent setup` runs `claude mcp add` / `codex mcp add` for you with
   `npx -y @nolmak/tabagent@latest mcp`, keeps an existing profile, and prints the next steps
   (`--dry-run` shows the commands only). By hand:
   `claude mcp add tabagent -s user -- npx -y @nolmak/tabagent@latest mcp --profile core,auth`.

   Cursor: copy [examples/cursor/mcp.json](examples/cursor/mcp.json) to `.cursor/mcp.json`.

5. Ask your agent to do something in the browser. It works in its own tab group; the first time it
   touches a site, TabAgent asks you in the side panel.

### Several Chrome profiles

Each Chrome profile (work, personal, ...) can be paired with the same bridge and used at the same time:
install or load the extension in each profile, run `tabagent pair` and enter a fresh code in that
profile's side panel. `tabagent status` and `tabagent profiles` list them. Agents see them through the
`browsers` tool and choose one with `tabs {action: "new", profile: "work"}`; a session stays in one
profile, and sessions in different profiles run side by side. A session moves to another profile only
with `browsers {action: "switch", profile: "personal"}`, which you approve in that profile's side panel
(YOLO there skips the prompt; the move is still shown and audited). Without a choice they
use the default: `tabagent profiles default <name>` (or "Make default" in the side panel), else the first
connected profile. `tabagent mcp --browser <name>` (or `TABAGENT_BROWSER`) pins a whole MCP session to
one profile. When you click Pair, Chrome asks once whether TabAgent may read the profile's Google account
email; allow it and the profile is named by that email (pairing works either way). A label you type in the
side panel's Settings wins over the email; with neither, the name is `Profile <short id>`. Profiles paired
before this get a one-time "Name this profile by its Google account email?" prompt. Details: [docs/specs/multi-profile.md](docs/specs/multi-profile.md).

The default `core` profile keeps the tool list small (17 tools, file upload included). Add more with
`npx -y @nolmak/tabagent mcp --profile forms,data` (`forms`, `data`, `dev`, `full`, `auth`). Sign-in tools live in `auth`. Shell-only agents can
use `tabagent <tool> --json '{…}'`.

### CAPTCHA solving

Off by default. Turn it on in the bridge, then give your agent the `auth` profile:

```bash
tabagent captcha enable                    # CapSolver, the default; asks for the API key
tabagent captcha enable 2captcha           # or 2Captcha
tabagent captcha enable vision --base-url https://api.openai.com/v1 --model <vision model>
tabagent captcha enable capsolver --fallback vision   # CapSolver, then vision (set vision up first)
tabagent captcha status --check            # order, key sources and balances
tabagent captcha disable                   # removes the saved order and keys
```

`disable` removes `~/.tabagent/captcha.json`. A `CAPSOLVER_API_KEY` or `TABAGENT_CAPTCHA_KEY` in the
bridge's environment still turns CapSolver on by itself, so unset it too; `tabagent captcha status`
shows whether solving is on.

`captcha.solve` works on hCaptcha, reCAPTCHA and Turnstile. Where the widget has a checkbox, TabAgent
clicks it first and calls a solver only if a challenge remains; an invisible widget has none, so it
goes straight to a solver. Solvers are tried in the order you set:

- **CapSolver / 2Captcha** get the widget's site key, the page URL and the widget's own settings
  (its `action` and, for Turnstile, `cdata` values), with no cookies and no page content. They
  return a response token, which TabAgent puts into the page.
- **vision** sends a screenshot of the challenge and its instruction to the model endpoint you
  configured (a local one works); TabAgent taps the tiles the model picks.

The API key is read from a hidden prompt, stdin or the environment (`CAPSOLVER_API_KEY`,
`TWOCAPTCHA_API_KEY`, `TABAGENT_VISION_KEY`), never from a flag. Saved keys live in
`~/.tabagent/captcha.json` (mode 0600) and never reach the agent or the extension, and the tool
never returns the token. Solver calls (token requests and vision rounds, failed ones included) are
limited to 30 an hour (`tabagent captcha enable --max-per-hour N`). The count is kept in memory and
starts again when the bridge restarts, so it is a brake, not a spending cap.

By default an agent has to call `captcha.solve`. With `tabagent token auto-captcha <name> on`, that
token's `act.click` and `form.submit` solve a CAPTCHA that blocks them. If a solve fails the agent
gets `CAPTCHA_UNSOLVED` with a reason and hands the tab to you with `auth.handoff`. ID, selfie and
passkey checks are never automated, and solving needs full (debugger) mode, so it is not available on
[lite-mode](docs/lite-mode.md) sites.

### Instant delivery to Claude Code (experimental)

The side panel's **Agents** section sends a message to a running agent. By default a linked Claude
Code session gets it on its **next browser action** (attached to its next TabAgent tool result). To
have it arrive **instantly**, as a new user turn, launch Claude Code (2.1.332 or later) with TabAgent
loaded as a development channel:

```bash
claude --dangerously-load-development-channels server:tabagent
```

`tabagent setup claude` makes sure the session runs a TabAgent that links to the panel and prints this
command with an alias line; restart each session after running it. Claude Code shows a one-time "local development" confirmation; accept it. An idle session acts on the
message right away; a busy one runs it after the current turn. The panel then lists the agent as
"instant" and the send ends at `sent`: TabAgent saw its proxy write the message, but Claude Code
gives no receipt, so TabAgent never claims more. Without the flag, delivery falls back to the next
browser action. TabAgent never relays Claude's tool-permission prompts over the channel.

`server:tabagent` must match the name you gave TabAgent in `claude mcp add`. If you used another
name (say `browser`), launch with `server:browser` and set `TABAGENT_CHANNEL_NAME=browser` in the
server's environment (`claude mcp add browser -e TABAGENT_CHANNEL_NAME=browser -- npx -y @nolmak/tabagent mcp`).
Channels are an undocumented Claude Code surface and may be dropped by org policy, third-party
providers or a future release.

### Watch an agent live in your terminal

`tabagent watch` shows the agent's tab in a terminal pane a few times a second, masked like recordings,
with the latest step underneath. Live view is off by default: turn it on with
`tabagent config live.enabled on` (and `tabagent config live.fps 1..5`, default 2).

```bash
tabagent watch                    # follow whichever session acted last
tabagent watch --list             # sessions you can watch
tabagent watch --session <id>     # or --run <id>
tabagent watch --once --format kitty > frame.kitty   # one frame's escape sequence, then exit
```

Ghostty, kitty and WezTerm get images through the kitty graphics protocol; iTerm2 gets inline
images; any other terminal (or tmux) gets a text view with the page and the steps. `--format
kitty|iterm|text` overrides the detection. Keys: `q` quits, `p` pauses, `s` saves the current frame
to `./tabagent-frame-<time>.png`. Details: [docs/specs/live-view.md](docs/specs/live-view.md) (LV7).

## Docs

- [Tool reference](docs/tools.md) (generated from the registry)
- [Field notes: driving busy social sites](docs/field-notes-social-sites.md): long virtualized lists, X's composer, LinkedIn mentions, closing tabs
- [Send to agent](docs/send-to-agent.md): message your Claude Code and Codex sessions from the side panel, and [connect a session](docs/send-to-agent.md#connect-a-session)
- [Live view outside the browser](docs/live-view.md): `GET /v1/live`, viewer tokens
- [Security model](docs/SECURITY.md)
- [Lite mode (no debugger) support matrix](docs/lite-mode.md)
- [Design](docs/DESIGN.md)
- [Benchmark](bench/README.md)
- [Release checklist](docs/release.md)

## Benchmark

20 scripted tasks on the repo's fixture site, checked by end-state assertions
([bench/](bench/README.md)). Column meanings are in the [bench README](bench/README.md#results-table).

### Run 1: Claude Code, 2026-11-23, task set 1.0.0

Claude Code 2.1.330, model `claude-opus-5-5`, `core` profile (`core,data` where a task says so),
fixture origins pre-granted and sensitive categories pre-approved (`devAllowSensitive`, the e2e
seeding), TabAgent MCP as the only tool source, built-in tools off, `--max-turns 25`, one pass.
Command: `npm run bench -- --agent claude-code --model claude-opus-5-5 --max-steps 25`.
**20/20 passed**, 123 TabAgent calls (6.2 per task), US$1.41 reported cost.

| agent | model | date | task-set | task | success | calls | tokens (model) | tokens (chars/4) |
|---|---|---|---|---|---|---|---|---|
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | signup-basic | pass | 7 | 69815 | 541 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | signup-newsletter-opt-in | pass | 6 | 58695 | 537 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | shipping-country | pass | 6 | 57688 | 394 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | shipping-express | pass | 7 | 58519 | 438 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | table-most-expensive | pass | 3 | 36369 | 141 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | table-total-qty | pass | 2 | 27091 | 163 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | table-sort-price-desc | pass | 6 | 47455 | 368 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | paginate-open-item | pass | 5 | 38935 | 474 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | paginate-count | pass | 8 | 81260 | 899 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | modal-dismiss-continue | pass | 6 | 48026 | 331 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | modal-confirm-delete | pass | 5 | 47702 | 373 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | dialog-confirm | pass | 7 | 67766 | 395 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | dialog-prompt | pass | 5 | 47362 | 343 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | frame-form | pass | 6 | 49036 | 314 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | shadow-dom-toggle | pass | 8 | 70823 | 348 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | popup-tracking-code | pass | 7 | 66228 | 327 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | delayed-results | pass | 8 | 68793 | 386 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | download-row-count | pass | 5 | 56048 | 335 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | link-url | pass | 5 | 56448 | 306 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | checkout-multi-step | pass | 11 | 91796 | 545 |
| claude-code | claude-opus-5-5 | 2026-11-23 | 1.0.0 | **total** | 20/20 | 123 | 1145855 | 7958 |

<details>
<summary>Partial comparison: Codex CLI 0.153.4, <code>gpt-5.6-terra</code>, same tasks and settings (14 of 20 run)</summary>

The Codex account hit its usage limit after task 14; the last six never reached the model and
are not counted. Codex has no turn limit, so the 25-step limit is in the prompt and the 420 s
timeout is the hard stop. Codex reports cached input inside `input_tokens`, so its model-reported
tokens are counted on a different basis from Claude Code's.

| agent | model | date | task-set | task | success | calls | tokens (model) | tokens (chars/4) |
|---|---|---|---|---|---|---|---|---|
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | signup-basic | pass | 5 | 127863 | 500 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | signup-newsletter-opt-in | pass | 5 | 127176 | 491 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | shipping-country | pass | 4 | 107222 | 218 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | shipping-express | pass | 5 | 126161 | 262 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | table-most-expensive | pass | 2 | 69701 | 163 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | table-total-qty | pass | 3 | 76878 | 243 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | table-sort-price-desc | pass | 6 | 145072 | 368 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | paginate-open-item | pass | 5 | 127138 | 474 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | paginate-count | pass | 6 | 147272 | 716 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | modal-dismiss-continue | pass | 4 | 107168 | 217 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | modal-confirm-delete | pass | 7 | 165242 | 431 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | dialog-confirm | pass | 4 | 107313 | 245 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | dialog-prompt | pass | 4 | 107026 | 246 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | frame-form | pass | 5 | 126649 | 328 |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | shadow-dom-toggle | not run: usage limit | n/a | n/a | n/a |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | popup-tracking-code | not run: usage limit | n/a | n/a | n/a |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | delayed-results | not run: usage limit | n/a | n/a | n/a |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | download-row-count | not run: usage limit | n/a | n/a | n/a |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | link-url | not run: usage limit | n/a | n/a | n/a |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | checkout-multi-step | not run: usage limit | n/a | n/a | n/a |
| codex | gpt-5.6-terra | 2026-11-23 | 1.0.0 | **total** | 14/14 run | 65 | 1667881 | 4902 |

</details>

## Layout

```
packages/core       reads and drives tabs behind a required guard (npm: @nolmak/tabagent-core)
packages/protocol   tool registry, envelopes, error codes (zod)
packages/extension  MV3 extension: service worker, content scripts, side panel
packages/bridge     Node daemon: MCP server, REST API, CLI (npm: tabagent)
e2e/                Playwright tests with the real extension and bridge
bench/              benchmark tasks and runner
examples/           Claude Code, Codex, Cursor configs
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
