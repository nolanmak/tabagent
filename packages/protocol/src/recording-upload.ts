// #174 (RD9, RD11): the Replay page's "Upload to S3" button. Worker -> bridge on the paired extension socket only,
// sent when the user clicks it. Not a tool, so agents can't reach it, and it has no `force`: a recording refused by
// RD10 can only be forced from a terminal (`tabagent recordings upload <id> --force`).
import { z } from "zod";

/** Advertised by a bridge that answers recording.upload. R2's page shows the button only when it's there. */
export const RECORDING_UPLOAD_FEATURE = "recording.upload";

export const RecordingIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/)
  .refine((s) => s !== "." && s !== "..");

export const RecordingUploadSchema = z.object({ type: z.literal("recording.upload"), id: z.string().min(1).max(200), recordingId: RecordingIdSchema });
export type RecordingUpload = z.infer<typeof RecordingUploadSchema>;

export const RecordingUploadedSchema = z.object({
  type: z.literal("recording.uploaded"),
  id: z.string().min(1).max(200),
  ok: z.boolean(),
  result: z
    .object({ id: z.string(), s3Uri: z.string(), bytes: z.number(), zipBytes: z.number(), warnings: z.array(z.string()) })
    .optional(),
  error: z.object({ code: z.string(), message: z.string(), hint: z.string().optional() }).optional(),
});
export type RecordingUploaded = z.infer<typeof RecordingUploadedSchema>;
