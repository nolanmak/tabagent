// Several Chrome profiles on one bridge (docs/specs/multi-profile.md). Each profile's extension is a
// "browser" with a stable browserId; sessions are bound to one browser for their lifetime (D2).
import { z } from "zod";

/** Both sides advertise this before any browsers.* / browser.* message is sent (MP9). */
export const BROWSERS_FEATURE = "browsers";
/** #248: the extension can ask its owner to take a session from another profile (browser.switch.ask). */
export const BROWSER_SWITCH_FEATURE = "browsers.switch";

/** A hello without browserId is a legacy browser: "legacy-" + extension id (MP6). */
export const LEGACY_BROWSER_PREFIX = "legacy-";
/** Name of a legacy browser (it cannot report one). */
export const LEGACY_BROWSER_NAME = "Chrome";
/** Longest browser name kept. */
export const BROWSER_NAME_MAX = 60;
/** Longest label the user can type in the side panel (MP8). */
export const BROWSER_LABEL_MAX = 40;

export const BrowserIdSchema = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);
export const BrowserNameSchema = z.string().trim().min(1).max(BROWSER_NAME_MAX);

export const BrowserInfoSchema = z.object({
  id: z.string(),
  name: z.string(),
  connected: z.boolean(),
  isDefault: z.boolean(),
  tabCount: z.number().int().nonnegative().nullable(),
});
export type BrowserInfo = z.infer<typeof BrowserInfoSchema>;

/** Extension -> bridge: this browser's name or tab count changed (MP8, MP10). */
export const BrowserUpdateSchema = z.object({
  type: z.literal("browser.update"),
  browserName: BrowserNameSchema.optional(),
  tabCount: z.number().int().nonnegative().optional(),
});
export type BrowserUpdate = z.infer<typeof BrowserUpdateSchema>;

/** Extension -> bridge: the panel's "Make default" (browserId) or clear (null) (MP5). */
export const BrowsersSetDefaultSchema = z.object({
  type: z.literal("browsers.setDefault"),
  id: z.string().min(1).max(100),
  browserId: BrowserIdSchema.nullable(),
});
export type BrowsersSetDefault = z.infer<typeof BrowsersSetDefaultSchema>;

/** Bridge -> extension: the answer to browsers.setDefault. */
export const BrowsersDefaultSetSchema = z.object({
  type: z.literal("browsers.defaultSet"),
  id: z.string(),
  ok: z.boolean(),
});
export type BrowsersDefaultSet = z.infer<typeof BrowsersDefaultSetSchema>;

/** Bridge -> extension: every browser the bridge knows, and which one the receiver is. */
export const BrowsersListSchema = z.object({
  type: z.literal("browsers.list"),
  self: z.string(),
  browsers: z.array(BrowserInfoSchema),
});
export type BrowsersList = z.infer<typeof BrowsersListSchema>;

/** Short display id: the first 8 characters of a browserId (a legacy id is shown whole). */
export function shortBrowserId(id: string): string {
  return id.startsWith(LEGACY_BROWSER_PREFIX) ? id : id.slice(0, 8);
}

/**
 * D1 name order: the user's label, else the signed-in email, else "Profile <short id>". A typed label is an
 * explicit choice, so it wins over the email the panel asks for at pairing (#227).
 */
export function browserDisplayName(o: { email?: string | null; label?: string | null; browserId: string }): string {
  const label = o.label?.trim();
  if (label) return label.slice(0, BROWSER_LABEL_MAX);
  const email = o.email?.trim();
  if (email) return email.slice(0, BROWSER_NAME_MAX);
  return `Profile ${shortBrowserId(o.browserId)}`;
}

export type ResolvedBrowser = { ok: true; id: string } | { ok: false; code: "NOT_FOUND" | "BAD_REQUEST"; message: string };

/**
 * MP4: resolve a `profile` value against known browsers: exact id, then a unique id prefix of 4+ characters,
 * then a case-insensitive exact name.
 */
export function resolveBrowser(want: string, known: { id: string; name: string }[]): ResolvedBrowser {
  const w = want.trim();
  if (!w) return { ok: false, code: "BAD_REQUEST", message: "Empty profile" };
  const exact = known.find((b) => b.id === w);
  if (exact) return { ok: true, id: exact.id };
  if (w.length >= 4) {
    const pre = known.filter((b) => b.id.startsWith(w));
    if (pre.length === 1) return { ok: true, id: pre[0].id };
    if (pre.length > 1) return { ok: false, code: "BAD_REQUEST", message: `Profile "${w}" matches several ids: ${pre.map((b) => b.id).join(", ")}` };
  }
  const named = known.filter((b) => b.name.toLowerCase() === w.toLowerCase());
  if (named.length === 1) return { ok: true, id: named[0].id };
  if (named.length > 1) return { ok: false, code: "BAD_REQUEST", message: `Several profiles are named "${w}"; use an id: ${named.map((b) => b.id).join(", ")}` };
  const names = known.map((b) => `"${b.name}"`).join(", ");
  return { ok: false, code: "NOT_FOUND", message: `No Chrome profile "${w}"${names ? `; known: ${names}` : "; none is known"}` };
}
