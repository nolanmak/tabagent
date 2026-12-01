import { z } from "zod";
import { ERROR_CODES } from "./errors";

export const LIVE_FEATURE = "live";
export const LIVE_MAX_DATA = 1_500_000;
const sessionId = z.string().min(1);
const format = z.enum(["jpeg", "png"]);
const fps = z.number().positive().max(5);
const stamp = { sessionId, seq: z.number().int().positive(), ts: z.number().nonnegative() };

export type LiveFormat = z.infer<typeof format>;
export const LiveConfigSchema = z.object({ type: z.literal("live.config"), enabled: z.boolean(), fps: z.number().int().min(1).max(5), allowGmail: z.boolean() });
export const LiveSetSchema = z.object({ type: z.literal("live.set"), enabled: z.boolean() });
export const LiveSubscribeSchema = z.object({ type: z.literal("live.subscribe"), sessionId, fps, formats: z.array(format).min(1).max(2) });
export const LiveUnsubscribeSchema = z.object({ type: z.literal("live.unsubscribe"), sessionId });
export const LiveViewersSchema = z.object({ type: z.literal("live.viewers"), sessionId, viewers: z.number().int().min(0).max(4) });

export const LiveFrameSchema = z.object({
  type: z.literal("live.frame"), ...stamp, tabId: z.number().int(),
  origin: z.string().max(2048), path: z.string().max(80), title: z.string().max(80),
  w: z.number().int().positive().max(1280), h: z.number().int().positive(),
  format, data: z.string().min(1).max(LIVE_MAX_DATA),
});
export const LiveStepSchema = z.object({
  type: z.literal("live.step"), ...stamp, tool: z.string().max(80), action: z.string().max(24).optional(),
  outcome: z.enum(["ok", "error", "denied"]), errorCode: z.enum(ERROR_CODES).optional(),
});
export const LiveStatusSchema = z.object({
  type: z.literal("live.status"), sessionId,
  state: z.enum(["live", "no-tab", "placeholder", "capture-failed"]),
  reason: z.enum(["mask-failed", "lite", "hard-denied", "vault", "denylisted", "gmail"]).optional(),
  unchanged: z.literal(true).optional(),
  format: format.optional(),
  origin: z.string().max(2048).optional(),
});
export const LiveEventSchema = z.discriminatedUnion("type", [LiveFrameSchema, LiveStepSchema, LiveStatusSchema]);
export const LiveControlSchema = z.discriminatedUnion("type", [LiveConfigSchema, LiveSubscribeSchema, LiveUnsubscribeSchema, LiveViewersSchema]);
export type LiveConfig = z.infer<typeof LiveConfigSchema>;
export type LiveEvent = z.infer<typeof LiveEventSchema>;
export type LiveControl = z.infer<typeof LiveControlSchema>;
