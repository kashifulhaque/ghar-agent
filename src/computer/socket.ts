import type { Server, ServerWebSocket } from "bun";
import type { Auth } from "../auth/passkey.ts";
import type { Config } from "../config.ts";
import { originAllowed } from "../http/security.ts";
import { logError } from "../log.ts";
import type { ComputerManager } from "./manager.ts";

/** A browser that falls this far behind is dropped. noVNC reconnects. */
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
/** The most the server holds for a guest that reads slowly. */
const MAX_PENDING_TO_GUEST = 4 * 1024 * 1024;

export const VNC_SOCKET_PATH = "/api/computer/vnc";

type GuestSocket = { write(data: Uint8Array): number; end(): void };

export interface VncSocketData {
  guest?: GuestSocket;
  /** Bytes from the browser that arrived before the guest socket connected, or that it hasn't taken yet. */
  pending: Uint8Array[];
  pendingBytes: number;
  detach?: () => void;
  closed?: boolean;
}

type Deps = { cfg: Config; auth: Auth; computer: ComputerManager };

/** Checks the feature, origin, session, and power state, then upgrades. Returns a response only on failure. */
export function upgradeVnc<D extends { vnc?: VncSocketData }>(
  req: Request,
  server: Server<D>,
  base: Omit<D, "vnc">,
  { cfg, auth, computer }: Deps,
): Response | undefined {
  if (!computer.enabled) return new Response("Not found", { status: 404 });
  if (!originAllowed(req.headers.get("origin"), cfg)) return new Response("Forbidden origin", { status: 403 });
  if (!auth.isAuthenticated(req)) return new Response("Unauthorized", { status: 401 });
  if (computer.state().power !== "on") return new Response("The computer isn't on.", { status: 409 });
  const data: VncSocketData = { pending: [], pendingBytes: 0 };
  // A client that asks for a subprotocol (older noVNC asks for "binary") fails unless the server echoes one.
  const protocol = req.headers.get("sec-websocket-protocol")?.split(",")[0]?.trim();
  const headers = protocol ? { "Sec-WebSocket-Protocol": protocol } : undefined;
  if (server.upgrade(req, { data: { ...base, vnc: data }, ...(headers && { headers }) } as never)) return undefined;
  return new Response("Upgrade failed", { status: 400 });
}

/** Passes binary frames between the browser and the guest's VNC unix socket. */
export function vncHandlers<D extends { vnc?: VncSocketData }>(
  computer: ComputerManager,
  connect: typeof Bun.connect = Bun.connect,
): {
  open(ws: ServerWebSocket<D>): void;
  message(ws: ServerWebSocket<D>, raw: string | Buffer): void;
  close(ws: ServerWebSocket<D>): void;
  drain(ws: ServerWebSocket<D>): void;
} {
  const flush = (data: VncSocketData) => {
    const guest = data.guest;
    if (!guest) return;
    while (data.pending.length > 0) {
      const chunk = data.pending[0]!;
      const n = guest.write(chunk);
      if (n < chunk.length) {
        data.pending[0] = chunk.subarray(n); // The guest's drain handler continues.
        data.pendingBytes -= n;
        return;
      }
      data.pending.shift();
      data.pendingBytes -= chunk.length;
    }
  };

  return {
    open(ws) {
      const data = ws.data.vnc!;
      // Closes this socket when the computer powers off.
      data.detach = computer.addViewer(() => ws.close(1001, "The computer is powering off."));
      void connect({
        unix: computer.vncSocketPath,
        socket: {
          open(sock) {
            if (data.closed) {
              sock.end();
              return;
            }
            data.guest = sock;
            flush(data);
          },
          data(_sock, chunk) {
            if (ws.getBufferedAmount() > MAX_BUFFERED_BYTES) {
              ws.close(1013, "too slow");
              return;
            }
            ws.sendBinary(chunk);
          },
          drain() {
            flush(data);
          },
          close() {
            if (!data.closed) ws.close(1011, "The computer's display closed.");
          },
          error(_sock, err) {
            logError("Computer VNC socket", err);
            if (!data.closed) ws.close(1011, "The computer's display failed.");
          },
          connectError(_sock, err) {
            logError("Couldn't reach the computer's VNC socket", err);
            ws.close(1011, "Couldn't reach the computer's display.");
          },
        },
      }).catch((err) => {
        logError("Couldn't reach the computer's VNC socket", err);
        ws.close(1011, "Couldn't reach the computer's display.");
      });
    },
    message(ws, raw) {
      if (typeof raw === "string") return; // RFB is binary.
      const data = ws.data.vnc;
      if (!data || data.closed) return;
      computer.touch();
      if (data.pendingBytes + raw.length > MAX_PENDING_TO_GUEST) {
        ws.close(1013, "The display isn't keeping up.");
        return;
      }
      data.pending.push(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
      data.pendingBytes += raw.length;
      flush(data);
    },
    close(ws) {
      const data = ws.data.vnc;
      if (!data) return;
      data.closed = true;
      data.detach?.();
      try {
        data.guest?.end();
      } catch {
        // Already closed.
      }
    },
    drain() {
      // The browser side has room again; nothing is queued for it.
    },
  };
}
