# Field notes: driving busy social sites

Lessons from running TabAgent against Instagram, X and LinkedIn every day. None of this is
site-specific code; it is how these pages behave under the tools, and what worked.

## Reading long lists (followers, following, search results)

Instagram's and X's follower dialogs are virtualized: only the rows near the scroll position are in the
page, and rows are added and removed as you scroll.

- **Don't act on refs from removed rows.** In a `snapshotDiff`, lines starting with `-` are rows the list
  just removed. Their refs are dead; using one as the next scroll target makes the loop stall at a few
  dozen rows. Read only the `+` lines from a diff.
- **Re-read the list after every scroll.** Rows can load after the diff is computed, so a diff alone
  misses some. Scroll, wait, then take a fresh `page.snapshot` and pick the real last row.
- **Stay inside the dialog.** Hovering a row opens a profile preview that renders *outside* the dialog,
  with links of its own. Parse only the dialog's subtree (everything indented under the `dialog` line),
  and treat a line as a row only when it follows that row's profile-picture link.
- **Verified accounts are labelled differently.** A verified account's name link reads
  `"handle Verified"`, not `"handle"`. Missing this drops every verified follower from a list, the
  same rows every pass.
- **Scroll by pressing `End` on an element inside the list**, such as the last row's link. In a fresh tab
  with nothing focused, a bare `End` goes nowhere; aim it at an element on the page (for example the
  list's tab link) so the page itself scrolls.
- **Expect each pass to miss a row or two.** Even done right, a single pass over ~1,000 rows misses about
  1–2%, different rows each time. Merge two passes, and never treat a row missing from one pass as proof
  it is gone: confirm with the site's own search for that exact entry first.
- **The displayed count is reliable; the list is the hard part.** Compare what you collected with the
  count the profile shows before trusting it.

## Screenshots in background tabs

A tab TabAgent opened is often not the visible one, and the browser may not paint its images: a
viewport screenshot comes back with an empty grey box where the photo is. `page.screenshot` with
`target: "ref"` on the image's element captures it correctly. Lazy-loaded content also needs a few
seconds after navigation before any screenshot.

## X's composer

X's post editor accepts the first keystrokes after a click, then ignores the rest, and drops typed text
that contains line breaks. For a multi-line post, open the composer pre-filled instead:

```
https://x.com/intent/post?text=<URL-encoded text, with %0A for each line break>
```

Line breaks, bullets and `@mentions` come through intact. Attach media with `act.upload` on the
composer's file input, check the result with a screenshot, then click Post.

## LinkedIn's @mention suggestions

When text is typed quickly, the mention list can still show results for the first letter (`@A…`).
Delete and retype the last character to make it search the full name, then pick the person from the
`Mention suggestions` listbox by their option label (it includes the headline and connection degree,
which helps tell people with the same name apart).

## Pages that aren't in the accessibility tree

Some photo grids (iCloud Photos on the web, for example) draw their thumbnails, months and scroll area
without exposing them as page elements. There is nothing for `act.click` to target, and keyboard
scrolling does nothing. Use another source for the files, such as the site's own export or a synced
library, rather than fighting the grid.

## Close what you open

With the default `onSessionEnd: "collapse"`, an ended session's tabs stay open in a collapsed group.
On a machine that runs agents all day, those tabs add up: one shared Chrome reached 75 renderer
processes and tens of gigabytes before the machine stalled. Either:

- close each tab yourself in a `finally` (or a shell `trap`), including in one-off scripts, or
- make sessions close their own tabs when they end:

  ```bash
  tabagent settings.change --json '{"changes":{"onSessionEnd":"close"}}'
  ```

Attached tabs (the user's own) are never closed either way.
