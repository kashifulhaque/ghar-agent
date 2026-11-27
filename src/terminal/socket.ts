import type { Server, ServerWebSocket } from "bun";
import { z } from "zod";
import type { Auth } from "../auth/passkey.ts";
import type { Config } from "../config.ts";
import { originAllowed } from "../http/security.ts";
import type { TerminalClientFrame } from "../shared/protocol.ts";
import { type TerminalAttachment, type TerminalManager, MAX_COLS, MAX_ROWS, MIN_COLS, MIN_ROWS } from "./manager.ts";

/** The most text one input frame can carry. A large paste arrives as several frames. */
export const MAX_INPUT_CHARS = 64 * 1024;
/** A socket that falls this far behind is dropped. It can reconnect and replay the scrollback. */
export const MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

export interface TermSocketData {
  id: string;
  attachment?: TerminalAttachment;
}

const frameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("input"), data: z.string().max(MAX_INPUT_CHARS) }),
  z.object({ type: z.literal("resize"), cols: z.number().int().min(MIN_COLS).max(MAX_COLS), rows: z.number().int().min(MIN_ROWS).max(MAX_ROWS) }),
  z.object({ type: z.literal("ping") }),
]) satisfies z.ZodType<TerminalClientFrame>;

/** The URL path for a terminal's socket, or null. */
export function terminalSocketId(pathname: string): string | null {
  const m = /^\/api\/terminals\/([^/]+)\/socket$/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null; // A malformed escape isn't a terminal ID, so the request gets a 404.
  }
}

type Deps = { cfg: Config; auth: Auth; terminals: TerminalManager };

/** Checks the origin and the session cookie, then upgrades. Returns a response only on failure. */
export function upgradeTerminal<D extends { term?: TermSocketData }>(
  req: Request,
  server: Server<D>,
  id: string,
  base: Omit<D, "term">,
  { cfg, auth, terminals }: Deps,
): Response | undefined {
  if (!terminals.enabled) return new Response("Not found", { status: 404 });
  if (!originAllowed(req.headers.get("origin"), cfg)) return new Response("Forbidden origin", { status: 403 });
  if (!auth.isAuthenticated(req)) return new Response("Unauthorized", { status: 401 });
  if (!terminals.has(id)) return new Response("That terminal doesn't exist.", { status: 404 });
  if (server.upgrade(req, { data: { ...base, term: { id } } } as never)) return undefined;
  return new Response("Upgrade failed", { status: 400 });
}

/** WebSocket handlers for terminal sockets. The server routes only sockets with `data.term` here. */
export function terminalHandlers<D extends { term?: TermSocketData }>(
  terminals: TerminalManager,
): {
  open(ws: ServerWebSocket<D>): void;
  message(ws: ServerWebSocket<D>, raw: string | Buffer): void;
  close(ws: ServerWebSocket<D>): void;
} {
  return {
    open(ws: ServerWebSocket<D>) {
      const data = ws.data.term!;
      const attachment = terminals.attach(data.id, {
        output(chunk) {
          if (ws.getBufferedAmount() > MAX_BUFFERED_BYTES) {
            ws.close(1013, "too slow");
            return;
          }
          ws.sendBinary(chunk);
        },
        frame: (frame) => void ws.sendText(JSON.stringify(frame)),
        close: (code, reason) => ws.close(code, reason),
      });
      if (!attachment) {
        ws.close(1008, "That terminal doesn't exist.");
        return;
      }
      data.attachment = attachment;
    },
    message(ws: ServerWebSocket<D>, raw: string | Buffer) {
      // Control frames are JSON text. Binary frames from the client aren't part of the protocol.
      if (typeof raw !== "string") return;
      const att = ws.data.term?.attachment;
      if (!att) return;
      // UTF-8 takes at most three bytes per UTF-16 unit, plus room for the JSON around the data.
      if (raw.length > MAX_INPUT_CHARS + 64) {
        ws.close(1009, "The frame is too large.");
        return;
      }
      let frame: TerminalClientFrame;
      try {
        frame = frameSchema.parse(JSON.parse(raw));
      } catch {
        return;
      }
      if (frame.type === "input") att.input(frame.data);
      else if (frame.type === "resize") att.resize(frame.cols, frame.rows);
      else ws.sendText(JSON.stringify({ type: "pong" }));
    },
    close(ws: ServerWebSocket<D>) {
      ws.data.term?.attachment?.detach();
    },
  };
}
