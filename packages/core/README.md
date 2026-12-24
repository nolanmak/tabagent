# @nolmak/tabagent-core

Read and drive browser tabs from your own Chrome extension, under your own policy. This is the page-driving
part of [TabAgent](https://github.com/nolanmak/tabagent): outline with refs, find, wait, text, tables, click,
fill, press, scroll, screenshots, dialogs, tab ownership and CAPTCHA detection.

It has no sign-in, CAPTCHA solving, cookies, downloads, uploads, scripts of your choosing, or workflows. It
has no dependencies and loads nothing at run time: the script it puts in pages is inside `dist/index.js`.

```ts
import { createBrowser } from "@nolmak/tabagent-core";

// At the top level of the service worker: Chrome wakes it only for listeners added there.
const browser = createBrowser({
  label: "My assistant",
  guard({ action, page, element }) {
    if (new URL(page.url).hostname === "mail.example") return { allow: false, reason: "mail is off limits" };
    if (action.kind === "click" && !element?.link) return { allow: false, reason: "links only" };
    return { allow: true };
  },
  onEvent: (e) => console.log(e),
});

const { tabId } = await browser.open({ url: "https://example.com/" });
const { text } = await browser.outline({ tabId }); // - link "More information..." [ref=e1]
await browser.click({ ref: "e1" });
```

The manifest needs `debugger`, `tabs`, `tabGroups`, `storage` and `webNavigation`, and host access to the
sites you use. Every type is in `dist/api.d.ts`.

## The guard

Every action asks it first, reads included, and only `{ allow: true }` lets it through. It gets:

- `action`: what is about to happen (`kind`, and the value, key, address or direction).
- `page.url`, and `page.frameUrl` for an element in a frame, read from the live page.
- `element`: the live element that will receive the action: role, accessible name, input type, whether it is
  multi-line or rich text, link address, the form it belongs to (address, method, fields, never their values),
  the dialog around it, and the controls it sits inside. For a click this is the control under the click point,
  which is not always the one the ref names.

A refusal fails with `PERMISSION_DENIED`. If the guard throws, the caller gets that error.

**What was checked is what is acted on.** A read is discarded when the address changed under it. For input, the
page script holds the element to the facts the guard saw until the event itself arrives, and stops the event if
the page swapped, covered or rewrote the element. Then the guard is asked again about what is there now, so it can be asked
more than once for one action. If the page keeps changing, the action fails with `NOT_ACTIONABLE`.

What it cannot do:

- `open` asks about the address you give. Where a server redirects to is known only afterwards: it is in the
  result and in a `navigated` event, and the next action is checked against it.
- An element is what the page says it is. A button labelled "Next" that sends a message is allowed if you
  allow "Next".
- Child frames are asked about by address (`{ kind: "frame" }`), and a refused one is left out of outlines and
  finds. A **screenshot** still shows it. An address change inside a frame, without a new document, is not noticed
  during a read.
- A frame that a page inserts over the click point in the few milliseconds after the check can receive the click.
- Do not call the browser's own methods from the guard: they wait for the action that is waiting for the guard.

## Other things to know

- Answers hold up to 60,000 characters. `cursor` reads on in a held copy, which dies with the tab's address
  (`REF_STALE`). The eight most recent copies are kept.
- Only tabs the session opened, or that those tabs opened, can be used. Its tabs survive a service worker
  restart; refs and cursors do not.
- JavaScript dialogs are dismissed and reported, unless `dialogs: "hold"`. A `beforeunload` prompt is accepted.
- Errors are `TabAgentError`, with a `code`. When `pageText` is true the message quotes the page. Some hints
  name TabAgent's own tools; go by the code.
