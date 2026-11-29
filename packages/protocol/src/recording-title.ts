// #187: what a recording is called, the same everywhere it is shown (the extension's Replay page and
// Recordings list, the standalone replay player). Dependency-free so the player bundle can import it.

export interface RecordingNaming {
  /** #189: the user's name for the session, when they renamed it. */
  sessionName?: string;
  /** RD12: the caller's label for the run (TABAGENT_RUN_LABEL). */
  runLabel?: string;
  sessionLabel?: string;
}

export interface RecordingTitle {
  title: string;
  /** The session label, when the title is something else; "" otherwise. */
  subtitle: string;
}

const clean = (s: unknown) => (typeof s === "string" ? s.trim() : "");

/** Title: the user's rename, else the run label, else the session label, else `fallback`. */
export function recordingTitle(r: RecordingNaming, fallback = "Recording"): RecordingTitle {
  const session = clean(r.sessionLabel);
  const title = clean(r.sessionName) || clean(r.runLabel) || session || fallback;
  return { title, subtitle: session && session !== title ? session : "" };
}

/** How many characters of a run id are shown; the full id goes in a tooltip. */
export const RUN_ID_SHOWN = 32;

/** A run id cut in the middle when long ("web:qa-12…9f3a"), keeping the prefix and the distinctive end. */
export function shortRunId(id: string, max = RUN_ID_SHOWN): string {
  if (id.length <= max) return id;
  const keep = Math.max(2, max - 1);
  const head = Math.ceil(keep / 2);
  return `${id.slice(0, head)}…${id.slice(id.length - (keep - head))}`;
}
