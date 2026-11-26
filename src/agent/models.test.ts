import { describe, expect, test } from "bun:test";
import { FALLBACK_MODELS, buildModelOptions, clampEffort, findModel, labelFromResolved } from "./models.ts";

describe("model labels", () => {
  test("derives a versioned label from the resolved ID", () => {
    expect(labelFromResolved("claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(labelFromResolved("claude-haiku-4-5-20251001")).toBe("Haiku 4.5");
    expect(labelFromResolved("claude-fable-5-2")).toBe("Fable 5.2");
    expect(labelFromResolved("claude-opus-5")).toBe("Opus 5");
    expect(labelFromResolved("claude-3-5-sonnet-20241022")).toBe("Sonnet 3.5");
    expect(labelFromResolved("claude-sonnet-5-5[1m]")).toBe("Sonnet 5.5");
    expect(labelFromResolved("gpt-5")).toBeUndefined();
    expect(labelFromResolved(undefined)).toBeUndefined();
  });

  test("keeps a display name that already has a version, and derives one otherwise", () => {
    const options = buildModelOptions([
      { value: "sonnet", displayName: "Sonnet 5.5", description: "Fast", resolvedModel: "claude-sonnet-5-5" },
      { value: "haiku", displayName: "Haiku", description: "", resolvedModel: "claude-haiku-4-5-20251001" },
      { value: "fable", displayName: "Fable", description: "x", resolvedModel: "claude-fable-5-2" },
      { value: "mystery", displayName: "Mystery", description: "" },
    ]);
    expect(options.map((o) => o.label)).toEqual(["Sonnet 5.5", "Haiku 4.5", "Fable 5.2", "Mystery"]);
    expect(options[0]).toMatchObject({ featured: true, resolved: "claude-sonnet-5-5", description: "Fast" });
    expect(options[1]!.description).toBeUndefined();
    expect(options[3]!.featured).toBe(false);
  });

  test("drops the default alias and duplicate models, featured first", () => {
    const options = buildModelOptions([
      { value: "default", displayName: "Default (recommended)", description: "", resolvedModel: "claude-opus-5-5" },
      { value: "claude-opus-5", displayName: "Opus 5", description: "", resolvedModel: "claude-opus-5" },
      { value: "opus", displayName: "Opus", description: "", resolvedModel: "claude-opus-5-5" },
      { value: "sonnet", displayName: "Sonnet", description: "", resolvedModel: "claude-sonnet-5-5" },
      { value: "claude-sonnet-5-5", displayName: "Sonnet 5.5", description: "", resolvedModel: "claude-sonnet-5-5" },
    ]);
    expect(options.map((o) => o.value)).toEqual(["sonnet", "opus", "claude-opus-5"]);
    expect(options.map((o) => o.label)).toEqual(["Sonnet 5.5", "Opus 5.5", "Opus 5"]);
  });

  test("builds effort levels from the model info, in order", () => {
    const [a, b, c, d] = buildModelOptions([
      { value: "a", displayName: "A 1", description: "", supportsEffort: true, supportedEffortLevels: ["high", "low"] },
      { value: "b", displayName: "B 1", description: "", supportsEffort: true },
      { value: "c", displayName: "C 1", description: "", supportsEffort: false },
      { value: "d", displayName: "D 1", description: "" },
    ]);
    expect(a!.effortLevels).toEqual(["low", "high"]);
    expect(b!.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(c!.effortLevels).toEqual([]);
    expect(d!.effortLevels).toEqual([]);
  });

  test("the fallback list has versions and every effort level", () => {
    expect(FALLBACK_MODELS.map((m) => [m.value, m.label])).toEqual([
      ["sonnet", "Sonnet 5.5"], ["opus", "Opus 5.5"], ["haiku", "Haiku 5.5"], ["fable", "Fable 5.2"],
    ]);
    for (const m of FALLBACK_MODELS) expect(m.effortLevels).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(findModel(FALLBACK_MODELS, "opus")!.label).toBe("Opus 5.5");
  });
});

describe("effort clamping", () => {
  test("keeps a supported level", () => {
    expect(clampEffort("high", ["low", "high"])).toEqual({ level: "high", clamped: false });
  });
  test("moves to the nearest level, preferring the lower on a tie", () => {
    expect(clampEffort("max", ["low", "medium", "high"])).toEqual({ level: "high", clamped: true });
    expect(clampEffort("medium", ["low", "high"])).toEqual({ level: "low", clamped: true });
    expect(clampEffort("low", ["high", "xhigh"])).toEqual({ level: "high", clamped: true });
  });
  test("returns null when the model has no effort control", () => {
    expect(clampEffort("low", [])).toEqual({ level: null, clamped: true });
  });
});
