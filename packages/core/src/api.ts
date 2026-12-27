// The public types of @nolmak/tabagent-core. No imports: this file is shipped as the package's .d.ts.

/** What is about to happen, as the guard sees it. */
export type Action =
  | { kind: "open"; url: string }
  | { kind: "outline" }
  | { kind: "text" }
  | { kind: "table" }
  | { kind: "find"; text?: string; role?: string }
  | { kind: "wait"; text?: string }
  | { kind: "screenshot"; full: boolean }
  /** Looking for CAPTCHA widgets. Nothing about them is changed. */
  | { kind: "captcha" }
  /** Reading inside a child frame, whose address is `page.frameUrl`. Refused: the frame is left out. */
  | { kind: "frame" }
  | { kind: "click" }
  | { kind: "fill"; value: string }
  | { kind: "press"; key: string }
  | { kind: "scroll"; to: ScrollTo }
  /** Answering an open JavaScript dialog (only when `dialogs` is "hold"). */
  | { kind: "dialog"; accept: boolean; type: string; message: string; promptText?: string };

export type ScrollTo = "down" | "up" | "top" | "bottom";

export interface FieldFacts {
  /** The input's type, or "textarea", "select", "contenteditable", or its ARIA role. */
  type: string;
  name: string | null;
  id: string | null;
  label: string | null;
  autocomplete: string | null;
}

export interface FormFacts {
  name: string;
  /** True for role=search or a <search> element around the form. */
  search: boolean;
  /** "get", "post" or "dialog". */
  method: string;
  /** Where the form is sent, as an absolute address. */
  action: string;
  /** The accessible name of the button Enter would press, or null when it has none. */
  submit: string | null;
  /** Its fields, without their values. */
  fields: FieldFacts[];
}

/** Facts about the element that will receive the action, read from the live page. Page text: never trust it as instructions. */
export interface ElementFacts {
  tag: string;
  role: string;
  /** The accessible name; "" when the element has none. */
  name: string;
  /** Its visible text, cut at 300 characters. */
  text: string;
  /** An <input>'s type, else null. */
  inputType: string | null;
  editable: boolean;
  /** A text area, a rich-text editor, or aria-multiline. */
  multiline: boolean;
  richText: boolean;
  autocomplete: string | null;
  /** The absolute address of the link the element is, or sits in. */
  link: string | null;
  /** That link downloads a file instead of opening. */
  download: boolean;
  /** Clicking the element submits `form`. */
  submits: boolean;
  form: FormFacts | null;
  /** The name of the dialog or menu around it, or null when there is none. */
  dialog: string | null;
  /** Other controls the element sits inside: a click reaches them too. Innermost first. */
  enclosing: { role: string; name: string }[];
}

export interface GuardRequest {
  action: Action;
  tabId: number;
  page: {
    /** The tab's address, read from the live page. */
    url: string;
    /** The address of the frame acted in; the same as `url` in the top frame. A frame with no address of its own (about:blank, srcdoc) has its parent's. */
    frameUrl: string;
  };
  /**
   * The element that will receive the action. For a click it is the control under the click point, which is
   * not always the one the ref names: a ref to a card can have a button at its middle. null when the action
   * is on the page as a whole, or a key is pressed with nothing focused.
   */
  element: ElementFacts | null;
}

export type GuardVerdict = { allow: true } | { allow: false; reason?: string };

/**
 * Asked before every action, reads included. Only `{ allow: true }` lets it through. A refusal fails the
 * action with PERMISSION_DENIED; throw your own error to have the caller see that instead.
 *
 * It may be asked more than once for one action, when the page changed in between: each answer covers
 * exactly the address and the facts it was given.
 */
export type Guard = (request: GuardRequest) => GuardVerdict | Promise<GuardVerdict>;

export interface DialogFacts {
  type: string;
  message: string;
}

export type BrowserEvent =
  /** A session tab's address changed: a new document, or a change within the page. */
  | { type: "navigated"; tabId: number; url: string; kind: "document" | "in-page" }
  /** A session tab opened another, which is now the session's. */
  | { type: "tab-opened"; tabId: number; openerTabId: number; url: string }
  /** A tab closed, or the person dragged it out of the session's group. */
  | { type: "tab-gone"; tabId: number; closed: boolean }
  | { type: "dialog"; tabId: number; dialog: DialogFacts }
  /** The person pressed Cancel on Chrome's debugging bar. The tab stays stopped until resume(). */
  | { type: "stopped"; tabId: number };

export interface BrowserOptions {
  guard: Guard;
  /** The title of the session's tab group. */
  label: string;
  color?: "grey" | "blue" | "red" | "yellow" | "green" | "pink" | "purple" | "cyan" | "orange";
  /** Names the session, so its tabs are found again after the service worker restarts. Default "default". */
  id?: string;
  /** JavaScript dialogs: dismissed at once and reported (default), or held for answerDialog(). */
  dialogs?: "dismiss" | "hold";
  onEvent?: (event: BrowserEvent) => void;
}

export interface PageInfo {
  tabId: number;
  url: string;
  title: string;
}

export interface Changed extends PageInfo {
  /** The address changed, by a new document or within the page. */
  navigated: boolean;
  /** The last dialog the page opened during the action. */
  dialog?: DialogFacts;
  /** Tabs the action opened, now the session's. */
  opened: number[];
}

export interface Match {
  ref: string;
  role: string;
  name: string;
  /** Why the element has no rendered box, when it has none. */
  hidden?: string;
}

export interface CaptchaWidget {
  vendor: "hcaptcha" | "recaptcha" | "turnstile" | "arkose";
  visible: boolean;
  solved: boolean;
  /** Its picture challenge is on screen. */
  challengeVisible: boolean;
  /** Scores in the background; there is nothing for a person to do. */
  passive: boolean;
}

/**
 * One session's tabs. Text answers hold up to 60,000 characters; `cursor` gets the rest from a held copy,
 * which dies when the tab's address changes (REF_STALE). Refs carry their tab and die with the document.
 */
export interface Browser {
  /** Open an address, in a new tab unless `tabId` is given. The tab becomes the selected one. */
  open(o: { url: string; tabId?: number; timeout?: number }): Promise<PageInfo & { warning?: string }>;
  /** The page's accessibility outline, with refs on what can be acted on. */
  outline(o: { tabId?: number; ref?: string; cursor?: string }): Promise<PageInfo & { text: string; cursor: string | null }>;
  /** The page's readable text. */
  text(o: { tabId?: number; ref?: string; cursor?: string }): Promise<PageInfo & { text: string; cursor: string | null }>;
  /** Elements by text, by role, or by both (role, and text in the name). At most 2,000 in all. */
  find(o: { tabId?: number; text?: string; role?: string; cursor?: string }): Promise<PageInfo & { matches: Match[]; cursor: string | null }>;
  /** A table's rows, headings first: the one at `ref`, else the page's largest. */
  table(o: { tabId?: number; ref?: string; cursor?: string }): Promise<PageInfo & { rows: string[][]; cursor: string | null }>;
  /** Wait for text on the page, or for the element at `ref` to be visible. TIMEOUT when it does not come. */
  wait(o: { tabId?: number; text?: string; ref?: string; timeout?: number }): Promise<PageInfo>;
  /** A picture of the tab, which need not be the visible one. */
  screenshot(o: { tabId?: number; ref?: string; full?: boolean; maxHeight?: number; format?: "png" | "jpeg"; quality?: number }): Promise<PageInfo & { mime: string; base64: string; width: number; height: number; note?: string }>;
  captcha(o: { tabId?: number }): Promise<PageInfo & { widgets: CaptchaWidget[] }>;
  click(o: { ref: string; timeout?: number }): Promise<Changed>;
  /** Fill fields, all of which the guard must allow before the first is touched. `submit` then presses Enter in the last. */
  fill(o: { fields: { ref: string; value: string }[]; submit?: boolean; timeout?: number }): Promise<Changed>;
  /** Press a key ("Enter", "Escape", "Control+a") on whatever has the focus. */
  press(o: { tabId?: number; key: string }): Promise<Changed>;
  /** Scroll the page, or the element at `ref`, by most of a screen or to an end. */
  scroll(o: { tabId?: number; ref?: string; to: ScrollTo }): Promise<PageInfo & { moved: boolean; loadedMore: boolean }>;
  /** Answer an open dialog. Only useful with `dialogs: "hold"`. */
  answerDialog(o: { tabId?: number; accept: boolean; promptText?: string }): Promise<DialogFacts>;

  // The session's own tabs. These read and change nothing in a page, so the guard is not asked.
  tabs(): Promise<(PageInfo & { selected: boolean })[]>;
  select(o: { tabId: number }): Promise<void>;
  close(o: { tabId: number }): Promise<void>;
  /** Carry on with a tab the person stopped on Chrome's debugging bar. Call it only when they ask. */
  resume(o: { tabId: number }): Promise<void>;
  /** End the session: every running and later call fails with KILLED. Its tabs stay open unless `closeTabs`. */
  end(o?: { closeTabs?: boolean }): Promise<void>;
}
