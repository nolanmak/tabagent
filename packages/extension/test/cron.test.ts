import { describe, expect, it } from "vitest";
import { cronMatches, parseCron } from "../src/pure/cron";

describe("workflow cron schedules", () => {
  it("validates five-field cron and matches in the requested IANA zone", () => {
    expect(parseCron("*/15 9-17 * * 1-5")[0].has(45)).toBe(true);
    expect(cronMatches("0 9 * * 1-5", new Date("2026-01-05T17:00:00Z"), "America/Los_Angeles")).toBe(true);
    expect(cronMatches("0 9 * * 1-5", new Date("2026-01-05T17:01:00Z"), "America/Los_Angeles")).toBe(false);
  });
  it.each(["every hour", "0,,30 * * * *", "*/2/3 * * * *", "0x10 * * * *", "*/0 * * * *"])("rejects invalid cron %s", (cron) => {
    expect(() => parseCron(cron)).toThrow(/cron/i);
  });

  it("uses day-of-month or weekday when both are restricted", () => {
    expect(cronMatches("0 9 1 * 1", new Date("2026-01-05T09:00:00Z"), "UTC")).toBe(true);
    expect(cronMatches("0 9 1 * 1", new Date("2026-01-01T09:00:00Z"), "UTC")).toBe(true);
    expect(cronMatches("0 9 1 * 1", new Date("2026-01-06T09:00:00Z"), "UTC")).toBe(false);
  });

  it("does not match a skipped spring-forward minute or backfill it at the next tick", () => {
    expect(cronMatches("30 2 * * *", new Date("2026-03-08T07:30:00Z"), "America/New_York")).toBe(false);
    expect(cronMatches("30 2 * * *", new Date("2026-03-09T06:30:00Z"), "America/New_York")).toBe(true);
  });
});
