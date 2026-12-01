// Toolbar badge state machine (D40). Pure.
export type BadgeState = "off" | "connected" | "acting" | "approval" | "paused" | "yolo" | "recording" | "capturing";

export interface BadgeInput {
  connected: boolean;
  paused: boolean;
  pendingPrompts: number;
  inflight: number;
  /** YOLO mode is on (review M1): shown whenever agents could act, so it is never forgotten. */
  yolo?: boolean;
  /** #171 RD2: some live session is being recorded. */
  recording?: boolean;
  capturing?: boolean;
}

/** Priority: paused > needs approval > connected YOLO > workflow capture > off > session recording > acting > connected. */
export function badgeState(i: BadgeInput): BadgeState {
  if (i.paused) return "paused";
  if (i.pendingPrompts > 0) return "approval";
  if (i.connected && i.yolo) return "yolo";
  if (i.capturing) return "capturing";
  if (!i.connected) return "off";
  if (i.recording) return "recording";
  if (i.inflight > 0) return "acting";
  return "connected";
}

export const BADGE: Record<BadgeState, { text: string; color: string; title: string }> = {
  off: { text: "off", color: "#6b7280", title: "TabAgent: bridge not connected" },
  connected: { text: "", color: "#16a34a", title: "TabAgent: connected" },
  acting: { text: "•••", color: "#7c3aed", title: "TabAgent: an agent is acting" },
  approval: { text: "!", color: "#d97706", title: "TabAgent: an agent needs your approval (open the side panel)" },
  recording: { text: "REC", color: "#dc2626", title: "TabAgent: recording agent sessions (masked steps; turn it off in the side panel)" },
  capturing: { text: "REC", color: "#dc2626", title: "TabAgent: workflow capture is active (open the side panel)" },
  yolo: { text: "YOLO", color: "#db2777", title: "TabAgent: YOLO mode is on: agents can use every site without asking (turn it off in the side panel)" },
  paused: { text: "⏸", color: "#dc2626", title: "TabAgent: stopped by the kill switch (Resume in the side panel)" },
};
