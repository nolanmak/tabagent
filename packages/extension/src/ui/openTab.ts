// #202: a click on a session's browser badge or one of its listed tabs asks the worker (ui.focusTab) to bring
// that tab to the front. The worker checks a TabAgent session owns it and never opens a new tab; focusing is
// view only, so the agent keeps the tab and keeps working. Shared by the side panel and the chat page.
import { openTabNote } from "../pure/liveView";

type Send = (msg: unknown) => Promise<any>;

/**
 * Handles a click inside an open-tab control ([data-open-tab]). Returns null when the click was elsewhere (the
 * caller handles it as before), else a promise that settles after the worker answered; `onNote` gets "Tab closed"
 * or another failure to show briefly.
 */
export function handleOpenTabClick(target: Element, send: Send, onNote: (note: string) => void): Promise<void> | null {
  const el = target.closest<HTMLElement>("[data-open-tab]");
  if (!el) return null;
  const tabId = Number(el.dataset.openTab);
  return send({ type: "ui.focusTab", tabId }).then(
    (res) => {
      const note = openTabNote(res);
      if (note) onNote(note);
    },
    (e) => onNote(openTabNote({ error: String((e as Error)?.message ?? e) })!),
  );
}
