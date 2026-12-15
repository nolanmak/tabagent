// #123: the toolbar badge counts pending approvals once there is more than one; a single
// approval keeps the "!" the safety spec (#12/#14) promises.
import { describe, expect, it } from "vitest";
import { BADGE, badgeText } from "../src/background/badge";

describe("badgeText", () => {
  it("shows ! for a single pending approval", () => {
    expect(badgeText("approval", 1)).toBe("!");
  });

  it("shows the count when more than one approval is pending", () => {
    expect(badgeText("approval", 2)).toBe("2");
    expect(badgeText("approval", 12)).toBe("12");
  });

  it("caps the count so it fits the badge", () => {
    expect(badgeText("approval", 100)).toBe("99+");
  });

  it("other states keep their fixed text whatever the prompt count", () => {
    for (const st of ["off", "connected", "acting", "recording", "yolo", "paused"] as const) {
      expect(badgeText(st, 3)).toBe(BADGE[st].text);
    }
  });
});
