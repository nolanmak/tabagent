# Chrome Web Store: permission justifications

Every permission the extension requests is justified here. `test/release/store-permissions.test.ts`
reads the `###` headings below and fails unless they equal the built manifest's permissions
exactly (required plus optional, API plus host). Adding a permission to the manifest without a
justification here fails CI, and so does leaving a justification for a permission that was removed.

**Single purpose.** TabAgent lets AI agents that the user runs on their own computer (Claude Code,
Codex, Cursor, or any MCP/HTTP client) operate the user's Chrome tabs through a local bridge on
`127.0.0.1`, under per-site permissions and confirmation prompts that the user controls.

No data leaves the user's machine. The extension talks only to the TabAgent bridge on loopback
(see [privacy-policy.md](privacy-policy.md)).

## API permissions

### `debugger`

The Chrome DevTools Protocol is how TabAgent reads the accessibility tree that agents use to
understand a page, dispatches trusted mouse and keyboard input (so clicks and typing behave like a
person's, including on React and Vue controlled inputs), takes screenshots of background tabs
without focusing them, handles JavaScript dialogs, and reports network and console activity when a
developer asks for it. The debugger attaches only to tabs inside an agent's own tab group, lazily on
the first command that needs it, and detaches when the session ends, the tab leaves the session, or
the user presses the kill switch. Chrome's "started debugging this browser" bar stays visible while
it is attached. Users who do not want this can switch a site to lite mode, which uses content
scripts only. (Whether `debugger` becomes an optional permission is open thread OT2; if it moves to
`optional_permissions`, this justification still applies and the test still matches it.)

### `tabs`

Agents open, list, select and close tabs, and TabAgent needs each tab's URL to enforce the user's
per-site policy before every command (the tab's origin is re-checked each time).

### `tabGroups`

Each agent session gets its own labelled, coloured tab group, so the user can see at a glance which
tabs an agent is driving and which agent owns them. On session end the group is collapsed or
ungrouped; user tabs that were attached are never closed.

### `sidePanel`

The side panel is TabAgent's control surface: pairing with the local bridge, the live action feed,
approving or denying permission and sensitive-action prompts, per-site policies, and the kill
switch / resume button.

### `storage`

`chrome.storage.local` keeps the pairing secret (restricted to trusted extension contexts, so content
scripts cannot read it), site policies, the denylist, pre-approvals and settings.
`chrome.storage.session` keeps session state that must survive a service-worker restart: which tabs
each session owns, allow-once grants and the paused flag.

### `downloads`

Agents can wait for and list downloads started by their own tabs (`downloads.list`,
`downloads.wait`), and read a downloaded file after the user approves it (`downloads.read`). Only
downloads started by the session's own tabs are visible to that session.

`downloads.start` uses `chrome.downloads.download` to save a file the agent's tab can reach: a URL
(http, https, data or blob only), or the document the tab shows, such as a PDF open in Chrome's
built-in viewer, which is a protected page TabAgent cannot click into. Chrome sends the user's
cookies, so a file behind the user's sign-in can be saved. The user approves each start in the side
panel (unless they turned on YOLO mode); the denylist and site policies apply, and the file name is a
plain name inside the Downloads folder. No new permission was needed: `downloads` was already declared.

### `cookies`

`cookies.get` lets a developer's agent read cookies for the current site while debugging. It is a
credential read, so it always asks the user first unless the user pre-approved it for that site, and
the call is recorded in the local audit log.

`site.clear_data` also uses `chrome.cookies` (`getAll` and `remove`) to delete one site's cookies,
on the site and every subdomain, partitioned cookies included. It never returns cookie values.

### `browsingData`

`site.clear_data` does what Chrome's own "Delete data for this site" (lock icon, page info) does, so an
agent caught in a half-finished sign-in (every page redirects to the same step, logging out does
nothing) can start over without the user digging through Chrome settings. It calls
`chrome.browsingData.remove` with an `origins` filter: only the origins of that one site (its
registrable domain and subdomains, http and https) and only cookies, localStorage, IndexedDB,
CacheStorage, service workers, file systems and, when asked, the HTTP cache. It never clears history,
downloads, passwords, form data or another site's data. Because it signs the user out of that site, it
asks in the side panel first (unless the user turned on YOLO mode), it is refused for browser pages,
password-manager, Google account and denylisted sites, and every call is in the audit log.

### `alarms`

When the bridge is not running, the service worker can be evicted. A 30-second alarm wakes it to
retry the connection to the local bridge, so the user does not have to reload the extension after
starting the bridge.

### `contextMenus`

Adds one right-click item, "Send to agent", on pages and text selections. Its submenu lists up to
five agents the user recently messaged from the side panel, plus "Choose…". Clicking an entry sends
nothing: it remembers which agent, tab and selected text the user picked (in session storage, for at
most two minutes) and opens the side panel, where the user writes the message and presses Send.

### `notifications`

When an agent needs approval (for example to act on a new site or to submit a form with a password
field), TabAgent raises a notification so the user notices the prompt even when the side panel is
closed. Chrome only opens the side panel on a user gesture, so clicking the notification is how the
prompt is reached.

### `scripting`

Content scripts provide page text and markdown extraction, table and link extraction, the "agent is
driving" border and element highlights, and the lite-mode driver that works without `debugger`.
They are injected only into tabs the agent's session owns.

### `webNavigation`

TabAgent tracks navigations and frame loads in session tabs to report what an action did (for
example "this click navigated to …"), to wait for page loads, to invalidate element references when
a document is replaced, and to keep popups opened by a session tab inside that session.

### `identity`

Optional; never requested at install. Chrome asks for it when the user clicks Pair in the side panel
(pairing goes ahead whether they allow or deny it), from a one-time "Name this profile by its Google
account email?" prompt (Allow / Not now; never shown again after Not now) for profiles paired earlier, or
from the "Use my Chrome account email" button in Settings. It lets this profile be named by its signed-in
account when several Chrome profiles connect to one TabAgent bridge; a label the user types still wins.
Only `chrome.identity.getProfileUserInfo` is used; no OAuth token is ever requested. "Stop using email"
removes the permission again.

### `identity.email`

Optional, requested together with `identity` by the same side-panel click (Pair, Allow or the Settings
button), because
`getProfileUserInfo` returns the email only with it. The email is sent to the local bridge as the
profile's display name and stored in the bridge's config on the same machine; it never leaves it.

## Host permissions

### `<all_urls>`

The user decides which sites an agent may use, at run time, per origin; TabAgent cannot know that
list in advance. Host access is needed to attach the debugger, inject content scripts and read cookies
on the sites the user approves. Unknown sites are not acted on until the user answers a prompt; a
built-in, user-editable denylist (Chrome internal pages, the Web Store, password managers, banking)
is refused outright; and every command is checked against the user's policy for the tab's current
origin.
