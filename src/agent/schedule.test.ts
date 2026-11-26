import { describe, expect, test } from "bun:test";
import { describeSchedule, nextRun, scheduleError, zonedToUtc } from "./schedule.ts";

describe("nextRun", () => {
  test("interval adds minutes", () => {
    const at = new Date("2026-11-26T10:00:00Z");
    expect(nextRun({ kind: "interval", minutes: 90 }, at, "UTC")?.toISOString()).toBe("2026-11-26T11:30:00.000Z");
  });

  test("daily picks today when the time is still ahead", () => {
    const at = new Date("2026-11-26T05:00:00Z"); // 10:30 in Kolkata
    expect(nextRun({ kind: "daily", time: "11:00" }, at, "Asia/Kolkata")?.toISOString()).toBe("2026-11-26T05:30:00.000Z");
  });

  test("daily moves to tomorrow when the time passed", () => {
    const at = new Date("2026-11-26T06:00:00Z"); // 11:30 in Kolkata
    expect(nextRun({ kind: "daily", time: "11:00" }, at, "Asia/Kolkata")?.toISOString()).toBe("2026-11-27T05:30:00.000Z");
  });

  test("daily is strictly after the given time", () => {
    const at = new Date("2026-11-26T05:30:00Z");
    expect(nextRun({ kind: "daily", time: "11:00" }, at, "Asia/Kolkata")?.toISOString()).toBe("2026-11-27T05:30:00.000Z");
  });

  test("weekdays skip the weekend", () => {
    // Friday 2026-11-27 at 08:00 UTC; next weekday 07:30 UTC is Monday 2026-11-30.
    const at = new Date("2026-11-27T08:00:00Z");
    expect(nextRun({ kind: "daily", time: "07:30", days: [1, 2, 3, 4, 5] }, at, "UTC")?.toISOString()).toBe(
      "2026-11-30T07:30:00.000Z",
    );
  });

  test("daily keeps local time across a DST change", () => {
    // New York leaves DST on 2026-11-01. 09:00 local is 13:00 UTC before and 14:00 UTC after.
    const before = nextRun({ kind: "daily", time: "09:00" }, new Date("2026-10-30T12:00:00Z"), "America/New_York");
    const after = nextRun({ kind: "daily", time: "09:00" }, new Date("2026-11-02T12:00:00Z"), "America/New_York");
    expect(before?.toISOString()).toBe("2026-10-30T13:00:00.000Z");
    expect(after?.toISOString()).toBe("2026-11-02T14:00:00.000Z");
  });

  test("once runs only in the future", () => {
    const s = { kind: "once" as const, at: "2026-11-26T12:00:00Z" };
    expect(nextRun(s, new Date("2026-11-26T11:00:00Z"), "UTC")?.toISOString()).toBe("2026-11-26T12:00:00.000Z");
    expect(nextRun(s, new Date("2026-11-26T12:00:00Z"), "UTC")).toBeNull();
  });
});

describe("zonedToUtc", () => {
  test("converts a Kolkata wall time", () => {
    expect(new Date(zonedToUtc(2026, 11, 26, 7, 30, "Asia/Kolkata")).toISOString()).toBe("2026-11-26T02:00:00.000Z");
  });
});

describe("scheduleError", () => {
  test("rejects short intervals and bad times", () => {
    expect(scheduleError({ kind: "interval", minutes: 5 })).toContain("at least");
    expect(scheduleError({ kind: "interval", minutes: 60 })).toBeNull();
    expect(scheduleError({ kind: "daily", time: "7:30" })).toContain("07:30");
    expect(scheduleError({ kind: "daily", time: "07:30", days: [7] })).toContain("Sunday");
    expect(scheduleError({ kind: "once", at: "2020-01-01T00:00:00Z" })).toContain("past");
  });
});

describe("describeSchedule", () => {
  test("names common shapes", () => {
    expect(describeSchedule({ kind: "interval", minutes: 120 })).toBe("Every 2 h");
    expect(describeSchedule({ kind: "daily", time: "07:30", days: [5, 1, 2, 3, 4] })).toBe("Weekdays at 07:30");
    expect(describeSchedule({ kind: "daily", time: "21:00" })).toBe("Daily at 21:00");
  });
});
