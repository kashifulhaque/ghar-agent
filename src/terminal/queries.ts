// Answers the terminal queries that a shell's start-up scripts send, for the times when no
// browser is attached. Some prompts and profile scripts ask for the cursor position or the
// background color and then read stdin until the answer arrives. With no xterm.js attached,
// nothing answers, so the shell stops responding and swallows what you type next. tmux answers
// these queries itself for the same reason. While a browser is attached, xterm.js answers them.

const ESC = "\x1b";

// The longest query this recognizes, so a query split across chunks is still found.
const CARRY = 16;

const REPLIES: { query: RegExp; reply: string }[] = [
  // Cursor position report (DSR 6). The top-left corner is a safe answer.
  { query: /\x1b\[\??6n/g, reply: `${ESC}[1;1R` },
  // Device status (DSR 5): "terminal OK".
  { query: /\x1b\[5n/g, reply: `${ESC}[0n` },
  // Primary device attributes: a VT220 with ANSI color, like xterm.js reports.
  { query: /\x1b\[0?c/g, reply: `${ESC}[?62;22c` },
  // Secondary device attributes.
  { query: /\x1b\[>0?c/g, reply: `${ESC}[>0;10;1c` },
  // Foreground and background color (OSC 10 and OSC 11), ended by BEL or ST.
  { query: /\x1b\]10;\?(?:\x07|\x1b\\)/g, reply: `${ESC}]10;rgb:e6e6/e6e6/e6e6${ESC}\\` },
  { query: /\x1b\]11;\?(?:\x07|\x1b\\)/g, reply: `${ESC}]11;rgb:1a1a/1a1a/1a1a${ESC}\\` },
];

/** Finds terminal queries in PTY output, including ones split across chunks. */
export class TerminalQueryResponder {
  private carry = "";
  private decoder = new TextDecoder();

  /** Returns the replies to write back to the shell, in order. Empty when there's nothing to answer. */
  push(chunk: Uint8Array): string {
    const text = this.carry + this.decoder.decode(chunk, { stream: true });
    const found: { at: number; end: number; reply: string }[] = [];
    for (const { query, reply } of REPLIES) {
      query.lastIndex = 0;
      for (let m = query.exec(text); m; m = query.exec(text)) found.push({ at: m.index, end: m.index + m[0].length, reply });
    }
    found.sort((a, b) => a.at - b.at);
    // Keep the tail that could start a query, unless a match already consumed it.
    const consumed = found.reduce((n, f) => Math.max(n, f.end), 0);
    const tailStart = Math.max(consumed, text.length - CARRY);
    const firstEsc = text.indexOf(ESC, tailStart);
    this.carry = firstEsc >= 0 ? text.slice(firstEsc) : "";
    return found.map((f) => f.reply).join("");
  }
}
