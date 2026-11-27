import { describe, expect, test } from "bun:test";
import { TerminalQueryResponder } from "./queries.ts";

const enc = (s: string) => new TextEncoder().encode(s);

describe("TerminalQueryResponder", () => {
  test("answers cursor position, device status and attributes, and color queries in order", () => {
    const r = new TerminalQueryResponder();
    const out = r.push(enc("hi\x1b]11;?\x1b\\\x1b[6n\x1b[5n\x1b[c\x1b[>c\x1b]10;?\x07"));
    expect(out).toBe(
      "\x1b]11;rgb:1a1a/1a1a/1a1a\x1b\\" + "\x1b[1;1R" + "\x1b[0n" + "\x1b[?62;22c" + "\x1b[>0;10;1c" + "\x1b]10;rgb:e6e6/e6e6/e6e6\x1b\\",
    );
  });

  test("finds a query split across chunks, once", () => {
    const r = new TerminalQueryResponder();
    expect(r.push(enc("prompt \x1b]1"))).toBe("");
    expect(r.push(enc("1;?\x1b"))).toBe("");
    expect(r.push(enc("\\ more"))).toBe("\x1b]11;rgb:1a1a/1a1a/1a1a\x1b\\");
    expect(r.push(enc("plain text"))).toBe("");
  });

  test("ignores colors and cursor moves that aren't queries", () => {
    const r = new TerminalQueryResponder();
    expect(r.push(enc("\x1b[31mred\x1b[0m \x1b[2J \x1b]11;rgb:0/0/0\x07 \x1b[6;1H"))).toBe("");
  });
});
