// #188: what counts as sending mail in Gmail (D18 b), on top of the generic keyword check in
// sensitive.ts. Gmail sends from a "Send" button, from Ctrl/Cmd+Enter in a compose or reply box, from
// the keyboard on a focused Send button, and from the time choices in the "Schedule send" dialog (the
// "Tomorrow morning" items carry no send keyword of their own). Pure: plain descriptors in, detections out.
import { GMAIL_HOST, hostOf } from "../background/policy";
import { clickSensitivity, type Detection } from "@nolmak/tabagent-core/sensitive";

const CLICKABLE = new Set(["button", "link", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "radio", "gridcell"]);
const SCHEDULE_DIALOG = /\bschedule(?:d)?\s+send\b/i;
/** Leaving the Schedule send dialog without choosing a time sends nothing. */
const DISMISS = /^(cancel|close|back)\b/i;
/** Gmail's names put the shortcut in bidi marks: "Send \u202a(⌘Enter)\u202c". */
const clean = (s: string | null | undefined) => (s ?? "").replace(/[\u202a-\u202e\u200e\u200f]/g, "").replace(/\s+/g, " ").trim();

export function isGmail(url: string): boolean {
  return hostOf(url) === GMAIL_HOST;
}

/** A key chord split into its modifiers and key, resolved the way the driver resolves it. */
function parseChord(chord: string): { mods: Set<string>; key: string } {
  if (chord === "\r" || chord === "\n") return { mods: new Set(), key: "enter" };
  if (chord === " ") return { mods: new Set(), key: "space" };
  const trimmed = chord.trim();
  if (trimmed === "+") return { mods: new Set(), key: "+" };
  const parts = trimmed.split("+");
  const key = (parts.pop() || (parts.length ? "+" : "")).toLowerCase();
  const mods = new Set(parts.map((m) => m.trim().toLowerCase()));
  return { mods, key: key === "return" || key === "numpadenter" ? "enter" : key === " " || key === "spacebar" ? "space" : key };
}

const SEND_MODS = ["control", "ctrl", "meta", "cmd", "command", "controlormeta", "os"];

export interface GmailClickInfo {
  role?: string | null;
  name?: string | null;
  /** Accessible name of the closest dialog or menu around the element. */
  dialogName?: string | null;
}

/** A click in Gmail that sends: a send-named control, or a time choice inside the Schedule send dialog. */
export function gmailClickSend(url: string, info: GmailClickInfo): Detection[] {
  if (!isGmail(url)) return [];
  const name = clean(info.name);
  const role = (info.role ?? "").toLowerCase();
  const kw = clickSensitivity({ role, name });
  if (kw.length) return [{ category: "b", reason: `"${name.slice(0, 60)}" sends email in Gmail` }];
  if (CLICKABLE.has(role) && SCHEDULE_DIALOG.test(clean(info.dialogName)) && name && !DISMISS.test(name)) {
    return [{ category: "b", reason: `"${name.slice(0, 60)}" in Gmail's Schedule send dialog schedules the email to be sent` }];
  }
  return [];
}

export interface GmailFocusInfo {
  /** The focused element (or the ref the agent named). */
  role?: string | null;
  name?: string | null;
  dialogName?: string | null;
}

/** A key press in Gmail that sends: Ctrl/Cmd+Enter anywhere, or Enter/Space on a focused send control. */
export function gmailKeySend(url: string, chord: string, focus: GmailFocusInfo = {}): Detection[] {
  if (!isGmail(url)) return [];
  const { mods, key } = parseChord(chord);
  if (key === "enter" && SEND_MODS.some((m) => mods.has(m))) return [{ category: "b", reason: `${chord} sends the email being written in Gmail` }];
  if (key === "enter" || key === "space") {
    const d = gmailClickSend(url, focus);
    if (d.length) return [{ category: "b", reason: `${chord} on ${d[0].reason}` }];
  }
  return [];
}
