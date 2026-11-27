import { describe, expect, test } from "bun:test";
import {
  ABS_MAX, charKey, clickSteps, dragSteps, keySteps, parseCombo, performAction, scalePoint, scrollSteps, typePlan, xdotoolTypeArgs,
} from "./input.ts";
import type { InputEvent } from "./qmp.ts";

const keysOf = (events: InputEvent[]) => events.map((e) => (e.type === "key" ? `${e.data.down ? "+" : "-"}${e.data.key.data}` : e.type));

describe("scalePoint", () => {
  test("maps the corners to 0 and 32767", () => {
    expect(scalePoint([0, 0])).toEqual({ x: 0, y: 0 });
    expect(scalePoint([1279, 799])).toEqual({ x: ABS_MAX, y: ABS_MAX });
  });
  test("maps the middle and clamps out-of-range points", () => {
    const mid = scalePoint([640, 400]);
    expect(Math.abs(mid.x - ABS_MAX / 2)).toBeLessThan(30);
    expect(scalePoint([5000, -20])).toEqual({ x: ABS_MAX, y: 0 });
  });
  test("rejects NaN", () => {
    expect(() => scalePoint([Number.NaN, 1])).toThrow();
  });
  test("uses the given screen size", () => {
    expect(scalePoint([99, 49], 100, 50)).toEqual({ x: ABS_MAX, y: ABS_MAX });
  });
});

describe("pointer steps", () => {
  test("a click moves, presses, then releases", () => {
    const steps = clickSteps("right", [10, 10]);
    const flat = steps.flatMap((s) => s.events);
    expect(flat.map((e) => e.type)).toEqual(["abs", "abs", "btn", "btn"]);
    expect(flat[2]).toEqual({ type: "btn", data: { down: true, button: "right" } });
    expect(flat[3]).toEqual({ type: "btn", data: { down: false, button: "right" } });
  });
  test("a double click presses twice", () => {
    expect(clickSteps("left", [1, 1], 2).flatMap((s) => s.events).filter((e) => e.type === "btn")).toHaveLength(4);
  });
  test("a drag presses at the start and releases at the end", () => {
    const flat = dragSteps([0, 0], [1279, 799]).flatMap((s) => s.events);
    const down = flat.findIndex((e) => e.type === "btn" && e.data.down);
    const up = flat.findIndex((e) => e.type === "btn" && !e.data.down);
    expect(down).toBeGreaterThan(1);
    expect(up).toBe(flat.length - 1);
    expect(flat[up - 1]).toEqual({ type: "abs", data: { axis: "y", value: ABS_MAX } });
  });
  test("scroll turns the wheel once per notch, up to 50", () => {
    const wheels = (n: number) => scrollSteps([5, 5], "down", n).flatMap((s) => s.events).filter((e) => e.type === "btn" && e.data.down);
    expect(wheels(4)).toHaveLength(4);
    expect(wheels(4)[0]).toEqual({ type: "btn", data: { down: true, button: "wheel-down" } });
    expect(wheels(500)).toHaveLength(50);
    expect(scrollSteps([0, 0], "left", 1).flatMap((s) => s.events).some((e) => e.type === "btn" && e.data.button === "wheel-left")).toBe(true);
  });
});

describe("key names", () => {
  test("modifiers press in order and release in reverse", () => {
    expect(keysOf(keySteps("ctrl+l")[0]!.events)).toEqual(["+ctrl", "+l", "-l", "-ctrl"]);
    expect(keysOf(keySteps("ctrl+shift+t")[0]!.events)).toEqual(["+ctrl", "+shift", "+t", "-t", "-shift", "-ctrl"]);
  });
  test("maps xdotool names to qcodes", () => {
    const one = (k: string) => parseCombo(k).at(-1);
    expect(one("Return")).toBe("ret");
    expect(one("Escape")).toBe("esc");
    expect(one("BackSpace")).toBe("backspace");
    expect(one("Page_Up")).toBe("pgup");
    expect(one("Page_Down")).toBe("pgdn");
    expect(one("Up")).toBe("up");
    expect(one("space")).toBe("spc");
    expect(one("Delete")).toBe("delete");
    expect(one("F1")).toBe("f1");
    expect(one("f12")).toBe("f12");
    expect(one("super")).toBe("meta_l");
    expect(one("Super_L")).toBe("meta_l");
    expect(one("Tab")).toBe("tab");
    expect(parseCombo("alt+Tab")).toEqual(["alt", "tab"]);
    expect(parseCombo("Control_L+c")).toEqual(["ctrl", "c"]);
  });
  test("an uppercase letter or symbol adds shift", () => {
    expect(parseCombo("ctrl+A")).toEqual(["ctrl", "shift", "a"]);
    expect(parseCombo("ctrl+shift+A")).toEqual(["ctrl", "shift", "a"]);
    expect(parseCombo("exclam")).toEqual(["shift", "1"]);
  });
  test("handles the plus key", () => {
    expect(parseCombo("+")).toEqual(["shift", "equal"]);
    expect(parseCombo("ctrl++")).toEqual(["ctrl", "shift", "equal"]);
    expect(parseCombo("ctrl+plus")).toEqual(["ctrl", "shift", "equal"]);
  });
  test("several space-separated combos make several steps", () => {
    const steps = keySteps("ctrl+l Return");
    expect(steps).toHaveLength(2);
    expect(keysOf(steps[1]!.events)).toEqual(["+ret", "-ret"]);
  });
  test("rejects unknown keys and empty input", () => {
    expect(() => parseCombo("ctrl+Nonsense")).toThrow(/Unknown key/);
    expect(() => parseCombo("Nonsense+a")).toThrow(/modifier/);
    expect(() => parseCombo("ctrl+")).toThrow();
    expect(() => keySteps("  ")).toThrow();
  });
});

describe("typing", () => {
  test("charKey covers printable ASCII", () => {
    for (let c = 0x20; c < 0x7f; c++) expect(charKey(String.fromCharCode(c))).not.toBeNull();
    expect(charKey("a")).toEqual({ qcode: "a", shift: false });
    expect(charKey("A")).toEqual({ qcode: "a", shift: true });
    expect(charKey("!")).toEqual({ qcode: "1", shift: true });
    expect(charKey(")")).toEqual({ qcode: "0", shift: true });
    expect(charKey("_")).toEqual({ qcode: "minus", shift: true });
    expect(charKey(":")).toEqual({ qcode: "semicolon", shift: true });
    expect(charKey('"')).toEqual({ qcode: "apostrophe", shift: true });
    expect(charKey("~")).toEqual({ qcode: "grave_accent", shift: true });
    expect(charKey(".")).toEqual({ qcode: "dot", shift: false });
    expect(charKey("\n")).toEqual({ qcode: "ret", shift: false });
    expect(charKey("é")).toBeNull();
    expect(charKey("日")).toBeNull();
  });
  test("ASCII text becomes one keys plan with shift around capitals", () => {
    const plan = typePlan("Hi!");
    expect(plan).toHaveLength(1);
    const p = plan[0]!;
    expect(p.kind).toBe("keys");
    if (p.kind !== "keys") return;
    expect(keysOf(p.steps.flatMap((s) => s.events))).toEqual([
      "+shift", "+h", "-h", "-shift", "+i", "-i", "+shift", "+1", "-1", "-shift",
    ]);
  });
  test("long text splits into several steps", () => {
    const p = typePlan("a".repeat(20))[0]!;
    expect(p.kind === "keys" && p.steps.length).toBe(4);
  });
  test("non-ASCII runs fall back to xdotool and keep their order", () => {
    const plan = typePlan("ab café ü");
    expect(plan.map((p) => p.kind)).toEqual(["keys", "xdotool", "keys", "xdotool"]);
    expect(plan[1]).toEqual({ kind: "xdotool", text: "é" });
    expect(plan[3]).toEqual({ kind: "xdotool", text: "ü" });
    expect(typePlan("")).toEqual([]);
  });
  test("xdotool arguments avoid the shell and guard against leading dashes", () => {
    const args = xdotoolTypeArgs("-rf; $(x)");
    expect(args.at(-1)).toBe("-rf; $(x)");
    expect(args.at(-2)).toBe("--");
    expect(args).toContain("DISPLAY=:0");
    expect(args.slice(0, 2)).toEqual(["-u", "agent"]);
  });
});

describe("performAction", () => {
  const io = () => {
    const sent: InputEvent[][] = [];
    const slept: number[] = [];
    const guest: string[][] = [];
    return {
      sent, slept, guest,
      io: {
        qmp: { inputSend: async (e: InputEvent[]) => void sent.push(e) },
        guestRunuser: async (args: string[]) => (guest.push(args), { exitCode: 0, stderr: "" }),
        sleep: async (ms: number) => void slept.push(ms),
      },
    };
  };
  test("a click sends input", async () => {
    const t = io();
    await performAction({ action: "left_click", coordinate: [100, 100] }, t.io);
    expect(t.sent.length).toBe(3);
  });
  test("wait sleeps for the duration, capped at a minute", async () => {
    const t = io();
    await performAction({ action: "wait", duration: 2 }, t.io);
    await performAction({ action: "wait", duration: 500 }, t.io);
    expect(t.slept).toEqual([2000, 60000]);
    expect(t.sent).toEqual([]);
  });
  test("type mixes qcodes and xdotool", async () => {
    const t = io();
    await performAction({ action: "type", text: "hi é" }, t.io);
    expect(t.sent.length).toBeGreaterThan(0);
    expect(t.guest).toHaveLength(1);
    expect(t.guest[0]!.at(-1)).toBe("é");
  });
  test("a failing xdotool call throws", async () => {
    const t = io();
    t.io.guestRunuser = async () => ({ exitCode: 1, stderr: "no display" });
    await expect(performAction({ action: "type", text: "é" }, t.io)).rejects.toThrow(/no display/);
  });
});
