import { describe, expect, test } from "bun:test";
import { autoOffIn, parseComputerTool, powerOnPrompt, resultImages } from "./computer.ts";

describe("parseComputerTool", () => {
  test("ignores other tools", () => {
    expect(parseComputerTool("mcp__notes__search", {})).toBeNull();
    expect(parseComputerTool("Bash", {})).toBeNull();
  });
  test("labels screen actions", () => {
    const l = (input: Record<string, unknown>) => parseComputerTool("mcp__computer__computer", input)?.label;
    expect(l({ action: "screenshot" })).toBe("Took a screenshot");
    expect(l({ action: "left_click", coordinate: [640, 400] })).toBe("Clicked at (640, 400)");
    expect(l({ action: "type", text: "hello" })).toBe("Typed “hello”");
    expect(l({ action: "key", text: "ctrl+l" })).toBe("Pressed ctrl+l");
    expect(l({ action: "left_click_drag", start_coordinate: [1, 2], coordinate: [3, 4] })).toBe("Dragged from (1, 2) to (3, 4)");
  });
  test("labels the other tools", () => {
    expect(parseComputerTool("mcp__computer__power", { on: true })?.label).toBe("Turned the computer on");
    expect(parseComputerTool("mcp__computer__power", { on: false })?.label).toBe("Turned the computer off");
    expect(parseComputerTool("mcp__computer__shell", { command: "ls -la" })?.label).toBe("Ran `ls -la`");
  });
});

describe("resultImages", () => {
  test("reads an images array, data URLs, and upload paths", () => {
    expect(resultImages({ content: "", images: [{ mediaType: "image/png", data: "AAAA" }] })).toEqual(["data:image/png;base64,AAAA"]);
    expect(resultImages({ content: "see data:image/png;base64,QUJD ok" })).toEqual(["data:image/png;base64,QUJD"]);
    expect(resultImages({ content: "saved to /api/uploads/abc_123" })).toEqual(["/api/uploads/abc_123"]);
    expect(resultImages({ content: "no picture" })).toEqual([]);
  });
});

describe("autoOffIn", () => {
  test("formats the countdown", () => {
    const now = Date.parse("2026-11-27T10:00:00Z");
    expect(autoOffIn(null, now)).toBe("");
    expect(autoOffIn("2026-11-27T10:41:00Z", now)).toBe("in 41 min");
    expect(autoOffIn("2026-11-27T11:30:00Z", now)).toBe("in 1 h 30 min");
    expect(autoOffIn("2026-11-27T09:59:00Z", now)).toBe("any moment");
  });
});

describe("powerOnPrompt", () => {
  test("names the services it stops", () => {
    const s = { suspendedServices: ["llama-router.service", "d1.service"], hasSavedState: true } as Parameters<typeof powerOnPrompt>[0];
    expect(powerOnPrompt(s)).toContain("llama-router and d1");
  });
});
