import { describe, expect, it } from "vitest";
import {
  addDays,
  daysBetween,
  formatDuration,
  isValidDate,
  localDate,
  parseDuration,
  parseInstant,
  resolveDate,
  whenText,
} from "../../src/core/dates.js";

describe("dates", () => {
  it("validates calendar dates", () => {
    expect(isValidDate("2026-12-11")).toBe(true);
    expect(isValidDate("2026-02-30")).toBe(false);
    expect(isValidDate("2026-12-1")).toBe(false);
    expect(isValidDate("tomorrow")).toBe(false);
  });

  it("adds days across months and years", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(daysBetween("2026-12-06", "2026-12-11")).toBe(5);
    expect(daysBetween("2026-12-11", "2026-12-06")).toBe(-5);
  });

  it("parses and formats durations", () => {
    expect(parseDuration("5d")).toBe(5 * 86_400_000);
    expect(parseDuration("12h")).toBe(12 * 3_600_000);
    expect(parseDuration("2w")).toBe(14 * 86_400_000);
    expect(() => parseDuration("5 days")).toThrow(/not a duration/);
    expect(() => parseDuration("999999999999999999999w")).toThrow(/supported range/);
    expect(formatDuration(parseDuration("7d"))).toBe("7d");
    expect(formatDuration(parseDuration("36h"))).toBe("36h");
  });

  it("resolves due dates from words, dates and durations", () => {
    expect(resolveDate("today", "2026-12-06")).toBe("2026-12-06");
    expect(resolveDate("tomorrow", "2026-12-06")).toBe("2026-12-07");
    expect(resolveDate("5d", "2026-12-06")).toBe("2026-12-11");
    expect(resolveDate("1w", "2026-12-06")).toBe("2026-12-13");
    expect(resolveDate("30h", "2026-12-06")).toBe("2026-12-08");
    expect(resolveDate("2026-12-20", "2026-12-06")).toBe("2026-12-20");
    expect(() => resolveDate("next friday", "2026-12-06")).toThrow(/not a date/);
  });

  it("reads dates as midnight UTC and keeps datetimes", () => {
    expect(parseInstant("2026-12-04").toISOString()).toBe("2026-12-04T00:00:00.000Z");
    expect(parseInstant("2026-12-04T09:30:00+05:30").toISOString()).toBe("2026-12-04T04:00:00.000Z");
    expect(() => parseInstant("soon")).toThrow(/not a date/);
    expect(() => parseInstant("2026-02-30")).toThrow(/not a date/);
    expect(() => parseInstant("2026-02-30T09:30:00Z")).toThrow(/not a date/);
    expect(() => parseInstant("12/04/2026")).toThrow(/not a date/);
    expect(parseInstant("2024-02-29T09:30:00Z").toISOString()).toBe("2024-02-29T09:30:00.000Z");
  });

  it("says when something is due", () => {
    expect(whenText("2026-12-06", "2026-12-06")).toBe("due today");
    expect(whenText("2026-12-05", "2026-12-06")).toBe("1 day overdue");
    expect(whenText("2026-12-01", "2026-12-06")).toBe("5 days overdue");
    expect(whenText("2026-12-07", "2026-12-06")).toBe("due tomorrow");
    expect(whenText("2026-12-16", "2026-12-06")).toBe("due in 10 days");
  });

  it("gives the local calendar date", () => {
    expect(localDate(new Date("2026-12-06T23:30:00Z"))).toBe("2026-12-06"); // TZ=UTC in tests
  });
});
