import { signal } from "@preact/signals";
import type { TerminalSession } from "../../src/shared/protocol.ts";

/** The Terminal page is open (and no conversation, bot, or connector page is). */
export const terminalView = signal(false);
/** False when the server turned the terminal off (TERMINAL_ENABLED=0). */
export const terminalEnabled = signal(false);
export const terminalList = signal<TerminalSession[]>([]);
export const activeTerminalId = signal<string | null>(null);
/** The size of the last terminal on screen, so a new shell starts near the right size. */
export const terminalSize = { cols: 80, rows: 24 };

/** Picks the session to show: the wanted one, else the first that runs, else the first. */
export function pickTerminal(list: TerminalSession[], wanted: string | null): string | null {
  return list.find((t) => t.id === wanted)?.id ?? list.find((t) => t.alive)?.id ?? list[0]?.id ?? null;
}
