// #172 Side panel "Recordings" (RD8): recordings grouped by session, newest first, with size, an Open link to
// the Replay page and Delete. Plain data in, escaped HTML out; sidepanel.ts wires it.
import { recordingTitle, type RecordingSummary } from "@tabagent/protocol";
import { esc } from "./html";
import { icon } from "./icons";
import { fmtBytes, recordingMeta, replayHref, runIdHtml } from "./replay";

export interface RecordingGroup {
  sessionId: string;
  label: string;
  recordings: RecordingSummary[];
}

/** #189: when a recording ended; one still being written counts as now (it sorts first). */
export function recordingEnd(r: RecordingSummary, now = Date.now()): number {
  if (r.active || !r.endedAt) return r.active ? now : Date.parse(r.startedAt) || 0;
  return Date.parse(r.endedAt) || Date.parse(r.startedAt) || 0;
}

/** A session group's heading: its rename, else its label, else its id. */
function groupLabel(r: RecordingSummary): string {
  return r.sessionName?.trim() || r.sessionLabel?.trim() || r.sessionId;
}

/** #189: sessions ordered by their latest recording end; recordings newest first within a session. Renamed sessions show their name. */
export function groupRecordings(list: readonly RecordingSummary[], now = Date.now()): RecordingGroup[] {
  const by = new Map<string, RecordingGroup>();
  const start = (r: RecordingSummary) => Date.parse(r.startedAt) || 0;
  for (const r of [...list].sort((a, b) => recordingEnd(b, now) - recordingEnd(a, now) || start(b) - start(a))) {
    let g = by.get(r.sessionId);
    if (!g) by.set(r.sessionId, (g = { sessionId: r.sessionId, label: groupLabel(r), recordings: [] }));
    g.recordings.push(r);
  }
  return [...by.values()];
}

export function recordingsSummary(list: readonly RecordingSummary[]): { count: string; meta: string } {
  if (!list.length) return { count: "", meta: "" };
  const live = list.filter((r) => r.active).length;
  return { count: String(list.length), meta: live ? "Recording" : fmtBytes(list.reduce((n, r) => n + r.bytes, 0)) };
}

export function recordingRowHtml(r: RecordingSummary, now: number, confirming = false): string {
  const live = r.active ? `<span class="rec-dot" role="img" aria-label="Recording" title="Still recording"></span>` : "";
  const warn = r.maskFailed ? ` <span class="rp-out error" title="Some pictures could not be masked and were replaced by placeholders">mask failed</span>` : "";
  const del = r.active
    ? `<button type="button" class="ghost sm" disabled title="Stop recording this session first" aria-label="Delete recording (stop recording first)">${icon("trash")}</button>`
    : confirming
      ? `<button type="button" class="danger-soft sm" data-rec-delete="${esc(r.recordingId)}" data-confirm="1" aria-label="Confirm delete recording">Delete?</button>`
      : `<button type="button" class="ghost sm" data-rec-delete="${esc(r.recordingId)}" title="Delete this recording" aria-label="Delete recording from ${esc(recordingMeta(r, now))}">${icon("trash")}</button>`;
  // #187: the group heading is the session (its rename, else its label); a row whose title differs (a run label)
  // shows it, and a run-tagged row shows its run id.
  const { title } = recordingTitle(r, r.sessionId);
  const head = title !== groupLabel(r) ? `<span class="rec-title">${esc(title)}</span>` : "";
  const text = `<span class="rec-text">${head}<span class="rec-meta">${esc(recordingMeta(r, now))}</span>${runIdHtml(r.runId, "rec-run")}</span>`;
  return `<li class="recording" data-recording="${esc(r.recordingId)}"><a class="rec-open" href="${esc(replayHref({ recordingId: r.recordingId }))}" target="_blank" rel="noopener" title="Open the replay">${icon("film")}${text}${live}${warn}</a>${del}</li>`;
}

export function recordingsHtml(list: readonly RecordingSummary[], now: number, confirming: string | null = null): string {
  if (!list.length) return `<li class="empty-row">No recordings yet. Turn on Record for a session, or Record agent sessions in Settings.</li>`;
  return groupRecordings(list, now)
    .map((g) => `<li class="rec-group"><div class="rec-session" title="${esc(g.sessionId)}">${esc(g.label)}</div><ul class="rec-list">${g.recordings.map((r) => recordingRowHtml(r, now, confirming === r.recordingId)).join("")}</ul></li>`)
    .join("");
}

/** What the panel says when a delete was refused. */
export function deleteRefusalText(code: string | undefined): string {
  if (code === "ACTIVE") return "Stop recording that session before deleting its recording.";
  if (code === "NOT_FOUND") return "That recording is already gone.";
  return `Could not delete the recording${code ? ` (${code})` : ""}.`;
}
