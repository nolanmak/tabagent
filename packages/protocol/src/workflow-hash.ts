// #69 workflow run manifest: the extension asks the bridge for the SHA-256 of a completed workflow
// download. The bridge answers with the digest only (or without one when it cannot hash the file);
// the file's contents never cross the socket.
import { z } from "zod";

export const WORKFLOW_HASH_FEATURE = "workflow.hash";
export const WorkflowHashSchema = z.object({
  type: z.literal("workflow.hash"),
  id: z.string().uuid(),
  filename: z.string().min(1).max(4096),
  bytes: z.number().int().nonnegative().optional(),
});
export const WorkflowHashedSchema = z.object({
  type: z.literal("workflow.hashed"),
  id: z.string().uuid(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type WorkflowHash = z.infer<typeof WorkflowHashSchema>;
export type WorkflowHashed = z.infer<typeof WorkflowHashedSchema>;
