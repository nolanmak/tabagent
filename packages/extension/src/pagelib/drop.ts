// #230: act.upload's drop fallback. The driver drops files with CDP Input.dispatchDragEvent; these watch
// the frame's document so it can tell whether the page took them. Listeners added from this isolated world
// see the page's DOM events, and preventDefault here is shared with the page.

export interface DropResult {
  /** A drop event was dispatched in this document. */
  dropped: boolean;
  /** A page handler cancelled the drop, or stopped it before it reached the window. */
  handled: boolean;
  /** The DOM changed after the drop started. */
  mutated: boolean;
  /** A file input fired input/change after the drop started. */
  filesChanged: boolean;
  /** The page took the files: a file input changed, or a handler took the drop and the page changed. */
  reacted: boolean;
}

interface Watch {
  st: { dropped: boolean; mutated: boolean; filesChanged: boolean; reachedWindow: boolean; preventedByPage: boolean };
  off: () => void;
}

let watch: Watch | null = null;

function stop() {
  watch?.off();
  watch = null;
}

/** Start watching this document for a drop; replaces any earlier watch. */
export function dropWatch() {
  stop();
  const st: Watch["st"] = { dropped: false, mutated: false, filesChanged: false, reachedWindow: false, preventedByPage: false };
  const doc = document;
  const win = doc.defaultView ?? window;
  const mo = new MutationObserver((records) => {
    // Only what happens once the drop starts counts: drag-hover styling on dragenter is not a reaction.
    if (st.dropped && records.length) st.mutated = true;
  });
  mo.observe(doc, { subtree: true, childList: true, characterData: true });
  const onDropCapture = () => {
    st.dropped = true;
  };
  // Window, bubble phase: runs after the page's own handlers (React's root, dropzone's element).
  // Whatever the page left uncancelled is cancelled here, so Chrome never navigates to a dropped file.
  const onDragOver = (e: Event) => {
    if (!e.defaultPrevented) e.preventDefault();
  };
  const onDrop = (e: Event) => {
    st.reachedWindow = true;
    st.preventedByPage = e.defaultPrevented;
    if (!e.defaultPrevented) e.preventDefault();
  };
  const onFileEvent = (e: Event) => {
    const t = e.target as HTMLInputElement | null;
    if (st.dropped && t?.tagName === "INPUT" && t.type === "file") st.filesChanged = true;
  };
  win.addEventListener("drop", onDropCapture, true);
  win.addEventListener("dragover", onDragOver);
  win.addEventListener("drop", onDrop);
  doc.addEventListener("change", onFileEvent, true);
  doc.addEventListener("input", onFileEvent, true);
  watch = {
    st,
    off: () => {
      mo.disconnect();
      win.removeEventListener("drop", onDropCapture, true);
      win.removeEventListener("dragover", onDragOver);
      win.removeEventListener("drop", onDrop);
      doc.removeEventListener("change", onFileEvent, true);
      doc.removeEventListener("input", onFileEvent, true);
    },
  };
  return true;
}

/** What the watched drop did; `done` ends the watch. */
export function dropResult(_self: unknown, done = false): DropResult {
  const st = watch?.st ?? { dropped: false, mutated: false, filesChanged: false, reachedWindow: false, preventedByPage: false };
  const handled = st.dropped && (!st.reachedWindow || st.preventedByPage);
  if (done) stop();
  return { dropped: st.dropped, handled, mutated: st.mutated, filesChanged: st.filesChanged, reacted: st.filesChanged || (handled && st.mutated) };
}

export const dropApi = {
  dropWatch: () => dropWatch(),
  dropResult,
};
