import { describe, expect, it } from "vitest";
import { cronMatches, localMinuteKey, parseCron } from "../src/pure/cron";

describe("workflow cron schedules", () => {
  it("validates five-field cron and matches in the requested IANA zone", () => {
    expect(parseCron("*/15 9-17 * * 1-5")[0].has(45)).toBe(true);
    expect(cronMatches("0 9 * * 1-5", new Date("2026-01-05T17:00:00Z"), "America/Los_Angeles")).toBe(true);
    expect(cronMatches("0 9 * * 1-5", new Date("2026-01-05T17:01:00Z"), "America/Los_Angeles")).toBe(false);
  });
  it("rejects invalid forms", () => expect(() => parseCron("every hour")).toThrow(/five fields/i));
});

describe("#69 cron edge cases", () => {
  it("skips a local time that does not exist on the spring-forward day (no catch-up)", () => {
    // 2026-03-08 America/New_York jumps from 01:59 EST to 03:00 EDT.
    const day = Array.from({ length: 24 * 60 }, (_, m) => new Date(Date.UTC(2026, 2, 8, 5, 0) + m * 60_000));
    expect(day.filter((d) => cronMatches("30 2 * * *", d, "America/New_York"))).toEqual([]);
  });
  it("names the local minute so a repeated fall-back hour can be run once", () => {
    expect(localMinuteKey(new Date("2026-11-01T05:30:00Z"), "America/New_York")).toBe(localMinuteKey(new Date("2026-11-01T06:30:00Z"), "America/New_York"));
    expect(localMinuteKey(new Date("2026-11-01T05:30:00Z"), "UTC")).not.toBe(localMinuteKey(new Date("2026-11-01T06:30:00Z"), "UTC"));
  });
  it("matches day-of-month OR day-of-week when both are restricted, like standard cron", () => {
    // 2026-12-01 is a Tuesday; 2026-12-07 is a Monday.
    expect(cronMatches("0 9 1 * 1", new Date("2026-12-01T09:00:00Z"), "UTC")).toBe(true);
    expect(cronMatches("0 9 1 * 1", new Date("2026-12-07T09:00:00Z"), "UTC")).toBe(true);
    expect(cronMatches("0 9 1 * 1", new Date("2026-12-08T09:00:00Z"), "UTC")).toBe(false);
    expect(cronMatches("0 9 * * 1", new Date("2026-12-01T09:00:00Z"), "UTC")).toBe(false);
  });
});
