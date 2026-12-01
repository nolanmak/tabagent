// #224 `tabagent extension reload`: the bridge asks a paired extension to reload itself (chrome.runtime.reload()),
// so a new unpacked build loads without a click in chrome://extensions. Only the local owner (the CLI's own secret)
// can ask; it is never a tool. The build id lets the CLI show that new files loaded.
import { z } from "zod";

/** The extension advertises this in its hello; the bridge sends extension.reload only to one that does. */
export const EXTENSION_RELOAD_FEATURE = "extension.reload";

/** How long the bridge waits for the reloaded extension to connect again. */
export const EXTENSION_RELOAD_WAIT_MS = 15_000;

/** What to do with an extension built before reload support (and when a reload goes wrong). */
export const EXTENSION_RELOAD_MANUAL_HINT = "Open chrome://extensions and click ↻ on the TabAgent card.";

const ReloadIdSchema = z.string().min(1).max(100);

/** Bridge -> extension: ack, then reload. */
export const ExtensionReloadSchema = z.object({ type: z.literal("extension.reload"), id: ReloadIdSchema });
export type ExtensionReload = z.infer<typeof ExtensionReloadSchema>;

/** Extension -> bridge: sent just before chrome.runtime.reload() (or ok:false with the reason it will not). */
export const ExtensionReloadAckSchema = z.object({
  type: z.literal("extension.reloading"),
  id: ReloadIdSchema,
  ok: z.boolean(),
  error: z.string().max(500).optional(),
});
export type ExtensionReloadAck = z.infer<typeof ExtensionReloadAckSchema>;

// ---------------------------------------------------------------------------
// Build id: set at build time in manifest.version_name as "<version> build <id>"
// ---------------------------------------------------------------------------
const BUILD_ID_RE = /^[A-Za-z0-9._-]{1,40}$/;

/** A malformed build id in a hello is dropped; it never refuses the connection. */
export const BuildIdSchema = z.string().regex(BUILD_ID_RE);

export function isBuildId(s: unknown): s is string {
  return typeof s === "string" && BUILD_ID_RE.test(s);
}

export function versionNameFor(version: string, buildId: string): string {
  if (!isBuildId(buildId)) throw new Error(`Bad build id ${JSON.stringify(buildId)}: use 1-40 of A-Z a-z 0-9 . _ -`);
  return `${version} build ${buildId}`;
}

/** The build id in a manifest version_name, or null. */
export function buildIdOf(versionName: string | undefined | null): string | null {
  const m = /^\S+ build (\S*)$/.exec(versionName ?? "");
  return m && isBuildId(m[1]) ? m[1] : null;
}
