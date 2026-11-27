import type { InputEvent, Qmp } from "./qmp.ts";
import { ComputerError } from "./jsonline.ts";

/** The guest screen, in pixels. The runtime fixes it at 1280x800. */
export const SCREEN_WIDTH = 1280;
export const SCREEN_HEIGHT = 800;
/** QMP absolute axes run from 0 to this value. */
export const ABS_MAX = 32767;

export type MouseButton = "left" | "middle" | "right";

/** Input is sent in steps. Each step is one `input-send-event` call, then a pause. */
export interface InputStep {
  events: InputEvent[];
  delayMs?: number;
}

export type Point = readonly [number, number];

function scale(v: number, size: number): number {
  const clamped = Math.min(Math.max(Math.round(v), 0), size - 1);
  return Math.round((clamped / (size - 1)) * ABS_MAX);
}

/** Scales a pixel position to the 0..32767 range that QMP's absolute pointer takes. Clamps to the screen. */
export function scalePoint([x, y]: Point, width = SCREEN_WIDTH, height = SCREEN_HEIGHT): { x: number; y: number } {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new ComputerError("The coordinate isn't a number.");
  return { x: scale(x, width), y: scale(y, height) };
}

export const moveEvents = (p: Point, w = SCREEN_WIDTH, h = SCREEN_HEIGHT): InputEvent[] => {
  const s = scalePoint(p, w, h);
  return [
    { type: "abs", data: { axis: "x", value: s.x } },
    { type: "abs", data: { axis: "y", value: s.y } },
  ];
};

const button = (name: string, down: boolean): InputEvent => ({ type: "btn", data: { down, button: name } });
const key = (qcode: string, down: boolean): InputEvent => ({ type: "key", data: { down, key: { type: "qcode", data: qcode } } });

const CLICK_GAP_MS = 40;

/** Moves the pointer, then presses and releases a button `count` times. */
export function clickSteps(btn: MouseButton, at: Point, count = 1, w = SCREEN_WIDTH, h = SCREEN_HEIGHT): InputStep[] {
  const steps: InputStep[] = [{ events: moveEvents(at, w, h), delayMs: 30 }];
  for (let i = 0; i < count; i++) {
    steps.push({ events: [button(btn, true)], delayMs: CLICK_GAP_MS });
    steps.push({ events: [button(btn, false)], delayMs: i < count - 1 ? CLICK_GAP_MS : 0 });
  }
  return steps;
}

export function moveSteps(at: Point, w = SCREEN_WIDTH, h = SCREEN_HEIGHT): InputStep[] {
  return [{ events: moveEvents(at, w, h) }];
}

/** Presses at `from`, moves to `to` in a few steps, and releases. */
export function dragSteps(from: Point, to: Point, w = SCREEN_WIDTH, h = SCREEN_HEIGHT): InputStep[] {
  const steps: InputStep[] = [
    { events: moveEvents(from, w, h), delayMs: 30 },
    { events: [button("left", true)], delayMs: 60 },
  ];
  const parts = 4;
  for (let i = 1; i <= parts; i++) {
    const p: Point = [from[0] + ((to[0] - from[0]) * i) / parts, from[1] + ((to[1] - from[1]) * i) / parts];
    steps.push({ events: moveEvents(p, w, h), delayMs: 25 });
  }
  steps.push({ events: [button("left", false)] });
  return steps;
}

export type ScrollDirection = "up" | "down" | "left" | "right";

/** Moves the pointer, then turns the wheel `amount` notches. */
export function scrollSteps(at: Point, direction: ScrollDirection, amount: number, w = SCREEN_WIDTH, h = SCREEN_HEIGHT): InputStep[] {
  const name = `wheel-${direction}`;
  const notches = Math.min(Math.max(Math.round(amount), 1), 50);
  const steps: InputStep[] = [{ events: moveEvents(at, w, h), delayMs: 30 }];
  for (let i = 0; i < notches; i++) steps.push({ events: [button(name, true), button(name, false)], delayMs: 15 });
  return steps;
}

// ---- Keys ----

/** xdotool key names (lowercase) to QMP qcodes. Single letters and digits map to themselves. */
const KEY_NAMES: Record<string, string> = {
  return: "ret", enter: "ret", kp_enter: "kp_enter",
  escape: "esc", esc: "esc",
  backspace: "backspace", tab: "tab", iso_left_tab: "tab",
  space: "spc", delete: "delete", del: "delete", insert: "insert", ins: "insert",
  home: "home", end: "end",
  page_up: "pgup", prior: "pgup", pageup: "pgup", pgup: "pgup",
  page_down: "pgdn", next: "pgdn", pagedown: "pgdn", pgdn: "pgdn",
  up: "up", down: "down", left: "left", right: "right",
  caps_lock: "caps_lock", num_lock: "num_lock", scroll_lock: "scroll_lock",
  print: "print", pause: "pause", menu: "menu",
  minus: "minus", equal: "equal", bracketleft: "bracket_left", bracketright: "bracket_right",
  backslash: "backslash", semicolon: "semicolon", apostrophe: "apostrophe", grave: "grave_accent",
  comma: "comma", period: "dot", slash: "slash", less: "less",
  kp_0: "kp_0", kp_1: "kp_1", kp_2: "kp_2", kp_3: "kp_3", kp_4: "kp_4", kp_5: "kp_5", kp_6: "kp_6", kp_7: "kp_7",
  kp_8: "kp_8", kp_9: "kp_9", kp_add: "kp_add", kp_subtract: "kp_subtract", kp_multiply: "kp_multiply",
  kp_divide: "kp_divide", kp_decimal: "kp_decimal",
};

const MODIFIER_NAMES: Record<string, string> = {
  ctrl: "ctrl", control: "ctrl", control_l: "ctrl", ctrl_l: "ctrl",
  control_r: "ctrl_r", ctrl_r: "ctrl_r",
  shift: "shift", shift_l: "shift", shift_r: "shift_r",
  alt: "alt", alt_l: "alt", alt_r: "alt_r", option: "alt",
  super: "meta_l", super_l: "meta_l", super_r: "meta_r", meta: "meta_l", meta_l: "meta_l", meta_r: "meta_r",
  win: "meta_l", windows: "meta_l", cmd: "meta_l", command: "meta_l",
};

/** A printable ASCII character: the qcode that types it and whether Shift is held. */
interface CharKey {
  qcode: string;
  shift: boolean;
}

const PUNCT: Record<string, CharKey> = {};
for (const [chars, qcode] of [
  ["-_", "minus"], ["=+", "equal"], ["[{", "bracket_left"], ["]}", "bracket_right"], ["\\|", "backslash"],
  [";:", "semicolon"], ["'\"", "apostrophe"], ["`~", "grave_accent"], [",<", "comma"], [".>", "dot"], ["/?", "slash"],
] as const) {
  PUNCT[chars[0]!] = { qcode, shift: false };
  PUNCT[chars[1]!] = { qcode, shift: true };
}
"!@#$%^&*()".split("").forEach((c, i) => {
  PUNCT[c] = { qcode: String((i + 1) % 10), shift: true };
});

/** The qcode sequence for one character on a US keyboard, or null when it needs the guest's `xdotool type`. */
export function charKey(ch: string): CharKey | null {
  if (ch.length !== 1) return null;
  if (ch >= "a" && ch <= "z") return { qcode: ch, shift: false };
  if (ch >= "A" && ch <= "Z") return { qcode: ch.toLowerCase(), shift: true };
  if (ch >= "0" && ch <= "9") return { qcode: ch, shift: false };
  if (ch === " ") return { qcode: "spc", shift: false };
  if (ch === "\n" || ch === "\r") return { qcode: "ret", shift: false };
  if (ch === "\t") return { qcode: "tab", shift: false };
  return PUNCT[ch] ?? null;
}

/** X keysym names for punctuation, which xdotool accepts in place of the character. */
const SYMBOL_NAMES: Record<string, string> = {
  exclam: "!", at: "@", numbersign: "#", dollar: "$", percent: "%", asciicircum: "^", ampersand: "&", asterisk: "*",
  parenleft: "(", parenright: ")", underscore: "_", colon: ":", quotedbl: '"', asciitilde: "~", braceleft: "{",
  braceright: "}", bar: "|", greater: ">", question: "?",
};

function keyToken(token: string): CharKey {
  const lower = token.toLowerCase();
  if (token.length === 1) {
    const c = charKey(token);
    if (c) return c;
  }
  if (/^f([1-9]|1[0-2])$/.test(lower)) return { qcode: lower, shift: false };
  if (lower in KEY_NAMES) return { qcode: KEY_NAMES[lower]!, shift: false };
  if (lower in SYMBOL_NAMES) return charKey(SYMBOL_NAMES[lower]!)!;
  if (lower === "plus") return { qcode: "equal", shift: true };
  if (lower in MODIFIER_NAMES) return { qcode: MODIFIER_NAMES[lower]!, shift: false };
  throw new ComputerError(`Unknown key "${token}". Use xdotool names such as ctrl+l, Return, alt+Tab, super, F5, Page_Down.`);
}

/** Parses "ctrl+shift+t" into its qcodes: modifiers in order, then the key. The last part is the key. */
export function parseCombo(combo: string): string[] {
  // A lone "+" is the plus key, and "ctrl++" ends with it.
  const parts = combo === "+" ? ["+"] : combo.endsWith("++") ? [...combo.slice(0, -2).split("+"), "+"] : combo.split("+");
  if (parts.some((p) => p === "")) throw new ComputerError(`"${combo}" isn't a key combination.`);
  const qcodes: string[] = [];
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    if (!last) {
      const mod = MODIFIER_NAMES[part.toLowerCase()];
      if (!mod) throw new ComputerError(`"${part}" isn't a modifier key in "${combo}".`);
      qcodes.push(mod);
      return;
    }
    const k = keyToken(part);
    if (k.shift && !qcodes.some((q) => q === "shift" || q === "shift_r")) qcodes.push("shift");
    qcodes.push(k.qcode);
  });
  return qcodes;
}

/** Presses the qcodes in order and releases them in reverse. */
function chord(qcodes: string[]): InputEvent[] {
  return [...qcodes.map((q) => key(q, true)), ...[...qcodes].reverse().map((q) => key(q, false))];
}

/** One step per space-separated combination, like `xdotool key`. */
export function keySteps(text: string): InputStep[] {
  const combos = text.trim().split(/\s+/).filter(Boolean);
  if (combos.length === 0) throw new ComputerError("The key action needs text, for example ctrl+l.");
  return combos.map((combo, i) => ({ events: chord(parseCombo(combo)), delayMs: i < combos.length - 1 ? 40 : 0 }));
}

export type TypePlan = { kind: "keys"; steps: InputStep[] } | { kind: "xdotool"; text: string };

const CHARS_PER_STEP = 6;

/** Splits text into runs that qcodes can type and runs that need `xdotool type` in the guest. */
export function typePlan(text: string): TypePlan[] {
  const plan: TypePlan[] = [];
  let keys: CharKey[] = [];
  let other = "";
  const flushKeys = () => {
    if (keys.length === 0) return;
    const steps: InputStep[] = [];
    for (let i = 0; i < keys.length; i += CHARS_PER_STEP) {
      const events: InputEvent[] = [];
      for (const k of keys.slice(i, i + CHARS_PER_STEP)) events.push(...chord(k.shift ? ["shift", k.qcode] : [k.qcode]));
      steps.push({ events, delayMs: 10 });
    }
    plan.push({ kind: "keys", steps });
    keys = [];
  };
  const flushOther = () => {
    if (other) plan.push({ kind: "xdotool", text: other });
    other = "";
  };
  for (const ch of text) {
    const k = charKey(ch);
    if (k) {
      flushOther();
      keys.push(k);
    } else {
      flushKeys();
      other += ch;
    }
  }
  flushKeys();
  flushOther();
  return plan;
}

/** The argument list for `xdotool type` in the guest, run as the `agent` user with the desktop's display. */
export function xdotoolTypeArgs(text: string): string[] {
  return [
    "-u", "agent", "--", "env", "DISPLAY=:0", "HOME=/home/agent", "XAUTHORITY=/home/agent/.Xauthority",
    "xdotool", "type", "--delay", "12", "--", text,
  ];
}

// ---- Actions ----

export type ComputerAction =
  | { action: "screenshot" }
  | { action: "left_click" | "right_click" | "middle_click" | "double_click" | "mouse_move"; coordinate: Point }
  | { action: "left_click_drag"; start_coordinate: Point; coordinate: Point }
  | { action: "scroll"; coordinate: Point; scroll_direction: ScrollDirection; scroll_amount?: number }
  | { action: "type"; text: string }
  | { action: "key"; text: string }
  | { action: "wait"; duration: number };

export interface InputIo {
  qmp: Pick<Qmp, "inputSend">;
  /** Runs `runuser` with these arguments in the guest. */
  guestRunuser(args: string[]): Promise<{ exitCode: number | null; stderr: string }>;
  sleep(ms: number): Promise<void>;
  width?: number;
  height?: number;
}

export async function runSteps(qmp: Pick<Qmp, "inputSend">, steps: InputStep[], sleep: (ms: number) => Promise<void>): Promise<void> {
  for (const step of steps) {
    await qmp.inputSend(step.events);
    if (step.delayMs) await sleep(step.delayMs);
  }
}

/** The steps for a pointer or key action. Returns null for actions that aren't plain steps. */
export function stepsFor(a: ComputerAction, w = SCREEN_WIDTH, h = SCREEN_HEIGHT): InputStep[] | null {
  switch (a.action) {
    case "left_click": return clickSteps("left", a.coordinate, 1, w, h);
    case "right_click": return clickSteps("right", a.coordinate, 1, w, h);
    case "middle_click": return clickSteps("middle", a.coordinate, 1, w, h);
    case "double_click": return clickSteps("left", a.coordinate, 2, w, h);
    case "mouse_move": return moveSteps(a.coordinate, w, h);
    case "left_click_drag": return dragSteps(a.start_coordinate, a.coordinate, w, h);
    case "scroll": return scrollSteps(a.coordinate, a.scroll_direction, a.scroll_amount ?? 3, w, h);
    case "key": return keySteps(a.text);
    default: return null;
  }
}

/** Performs one action other than `screenshot`. */
export async function performAction(a: ComputerAction, io: InputIo): Promise<void> {
  const w = io.width ?? SCREEN_WIDTH;
  const h = io.height ?? SCREEN_HEIGHT;
  if (a.action === "wait") {
    await io.sleep(Math.min(Math.max(a.duration, 0), 60) * 1000);
    return;
  }
  if (a.action === "type") {
    for (const part of typePlan(a.text)) {
      if (part.kind === "keys") await runSteps(io.qmp, part.steps, io.sleep);
      else {
        const r = await io.guestRunuser(xdotoolTypeArgs(part.text));
        if (r.exitCode !== 0) throw new ComputerError(`xdotool type failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
      }
    }
    return;
  }
  const steps = stepsFor(a, w, h);
  if (!steps) return;
  await runSteps(io.qmp, steps, io.sleep);
}
