// #187: what a recording is called (Replay page, Recordings list, standalone player) and how its run id shows.
import { describe, expect, it } from "vitest";
import { recordingTitle, RUN_ID_SHOWN, shortRunId } from "../src/recording-title";

describe("recordingTitle", () => {
  it("rename beats run label beats session label", () => {
    expect(recordingTitle({ sessionName: "Taxes", runLabel: "Replay QA", sessionLabel: "local" })).toEqual({ title: "Taxes", subtitle: "local" });
    expect(recordingTitle({ runLabel: "Replay QA", sessionLabel: "local" })).toEqual({ title: "Replay QA", subtitle: "local" });
    expect(recordingTitle({ sessionLabel: "local" })).toEqual({ title: "local", subtitle: "" });
  });

  it("blank values don't count, and the fallback names a recording with nothing else", () => {
    expect(recordingTitle({ sessionName: "  ", runLabel: "", sessionLabel: "local" })).toEqual({ title: "local", subtitle: "" });
    expect(recordingTitle({})).toEqual({ title: "Recording", subtitle: "" });
    expect(recordingTitle({ sessionLabel: "" }, "r-0123456789abcdef")).toEqual({ title: "r-0123456789abcdef", subtitle: "" });
    expect(recordingTitle({ runLabel: " Replay QA " })).toEqual({ title: "Replay QA", subtitle: "" });
  });

  it("no subtitle when it would repeat the title", () => {
    expect(recordingTitle({ runLabel: "local", sessionLabel: "local" })).toEqual({ title: "local", subtitle: "" });
    expect(recordingTitle({ sessionName: "local", sessionLabel: "local" })).toEqual({ title: "local", subtitle: "" });
  });
});

describe("shortRunId", () => {
  it("keeps short ids whole", () => {
    expect(shortRunId("web:qa-1")).toBe("web:qa-1");
    expect(shortRunId("x".repeat(RUN_ID_SHOWN))).toBe("x".repeat(RUN_ID_SHOWN));
  });

  it("cuts long ids in the middle, keeping the start and the end", () => {
    const id = `web:qa-${"a".repeat(100)}-tail42`;
    const s = shortRunId(id);
    expect(s).toHaveLength(RUN_ID_SHOWN);
    expect(s.startsWith("web:qa-")).toBe(true);
    expect(s.endsWith("-tail42")).toBe(true);
    expect(s).toContain("…");
    expect(shortRunId("abcdefghij", 5)).toBe("ab…ij");
    expect(shortRunId("", 5)).toBe("");
  });
});
