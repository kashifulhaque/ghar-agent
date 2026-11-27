import { describe, expect, test } from "bun:test";
import { fmtBytes, fmtTokens, fmtUptime, greeting, quotaWindows, sparkline, untilIso, untilText } from "./home.ts";

describe("greeting", () => {
  test("follows the hour", () => {
    expect(greeting(8).accent).toBe("morning.");
    expect(greeting(12).accent).toBe("afternoon.");
    expect(greeting(19).accent).toBe("evening.");
    expect(greeting(2)).toEqual({ lead: "Working", accent: "late." });
  });
});

describe("sparkline", () => {
  test("returns empty paths for no data", () => {
    expect(sparkline([], 100, 20)).toEqual({ line: "", area: "", last: null, max: 0 });
  });

  test("puts the highest value at the top and the lowest at the bottom", () => {
    const s = sparkline([0, 10], 100, 20, 2);
    expect(s.line).toBe("M2 18 L98 2");
    expect(s.last).toEqual({ x: 98, y: 2 });
    expect(s.max).toBe(10);
    expect(s.area.endsWith("Z")).toBe(true);
  });

  test("keeps a flat zero series on the baseline", () => {
    const s = sparkline([0, 0, 0], 100, 20, 2);
    expect(s.line).toBe("M2 18 L50 18 L98 18");
  });

  test("centers a single point", () => {
    expect(sparkline([5], 100, 20, 2).last?.x).toBe(50);
  });
});

describe("formatting", () => {
  test("bytes", () => {
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(1_500_000)).toBe("1.5 MB");
    expect(fmtBytes(412_000_000_000)).toBe("412 GB");
    expect(fmtBytes(-1)).toBe("");
  });

  test("tokens", () => {
    expect(fmtTokens(950)).toBe("950");
    expect(fmtTokens(4_200)).toBe("4.2K");
    expect(fmtTokens(41_200)).toBe("41K");
    expect(fmtTokens(1_300_000)).toBe("1.3M");
  });

  test("uptime", () => {
    expect(fmtUptime(90)).toBe("1 min");
    expect(fmtUptime(3 * 3600 + 5 * 60)).toBe("3 h 5 min");
    expect(fmtUptime(2 * 86400 + 4 * 3600)).toBe("2 d 4 h");
  });

  test("time until", () => {
    const now = Date.parse("2026-11-27T10:00:00Z");
    expect(untilIso("2026-11-27T09:00:00Z", now)).toBe("now");
    expect(untilIso("2026-11-27T10:25:00Z", now)).toBe("in 25 min");
    expect(untilIso("2026-11-27T13:17:00Z", now)).toBe("in 3 h 17 min");
    expect(untilIso("2026-11-30T14:00:00Z", now)).toBe("in 3 d 4 h");
    expect(untilIso("not a date", now)).toBe("");
    expect(untilText(now / 1000 + 600, now)).toBe("in 10 min");
  });
});

describe("quotaWindows", () => {
  test("lists the main windows in a fixed order and skips missing ones", () => {
    const w = { seven_day: 2, five_hour: 1, seven_day_opus: 3 };
    expect(quotaWindows(w).map((x) => x.key)).toEqual(["five_hour", "seven_day"]);
    expect(quotaWindows({ seven_day: 2 }).map((x) => x.label)).toEqual(["7 days"]);
    expect(quotaWindows({})).toEqual([]);
  });
});
