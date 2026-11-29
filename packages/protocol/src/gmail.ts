// #188 "Allow agents in Gmail": the bridge config value `gmail.allow` and its two wire messages. The
// user turns it on or off in the side panel or with `tabagent config gmail.allow on|off`; agents have
// no path to it (settings.change refuses it, and these messages travel only on the paired extension
// socket, which agent clients never reach).
import { z } from "zod";

/** Both sides advertise this feature before either message is sent. */
export const GMAIL_FEATURE = "gmail";

/**
 * Bridge -> extension, after welcome and whenever config.json changes: the bridge's `gmail.allow`.
 * null = not set in the bridge config, so the extension keeps its own (panel) value.
 */
export const GmailConfigSchema = z.object({
  type: z.literal("gmail.config"),
  allow: z.boolean().nullable(),
});
export type GmailConfig = z.infer<typeof GmailConfigSchema>;

/** Extension -> bridge: the user flipped the panel toggle (or pressed Turn off); the bridge saves it as `gmail.allow`. */
export const GmailSetSchema = z.object({
  type: z.literal("gmail.set"),
  allow: z.boolean(),
});
export type GmailSet = z.infer<typeof GmailSetSchema>;
