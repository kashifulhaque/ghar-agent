/** A newline-delimited JSON client over a unix socket. QMP and the guest agent both speak this. */

export class ComputerError extends Error {}

export interface JsonLineOptions {
  path: string;
  /** Called for each parsed line. */
  onMessage: (message: Record<string, unknown>) => void;
  onClose: (error?: Error) => void;
}

export interface JsonLineConnection {
  write(text: string | Uint8Array): void;
  close(): void;
}

/**
 * Connects to a unix socket and parses its output as lines of JSON. A 0xFF byte (the guest agent's
 * sync marker) is dropped, and a line that isn't JSON is ignored.
 */
export async function connectJsonLines(opts: JsonLineOptions): Promise<JsonLineConnection> {
  let buffer = "";
  const decoder = new TextDecoder();
  let closed = false;
  const finish = (error?: Error) => {
    if (closed) return;
    closed = true;
    opts.onClose(error);
  };
  const socket = await Bun.connect({
    unix: opts.path,
    socket: {
      data(_s, chunk) {
        buffer += decoder.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).replace(/ÿ|�/g, "").trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === "object") opts.onMessage(parsed as Record<string, unknown>);
          } catch {
            // Not JSON, so it isn't a message.
          }
        }
      },
      close() {
        finish();
      },
      error(_s, err) {
        finish(err);
      },
      connectError(_s, err) {
        finish(err);
      },
    },
  });
  return {
    write(text) {
      if (closed) throw new ComputerError("The socket is closed.");
      socket.write(text);
    },
    close() {
      closed = true;
      socket.end();
    },
  };
}

/** Rejects after `ms`. The timer is cleared when the work settles. */
export function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ComputerError(`${what} timed out after ${Math.round(ms / 1000)} s.`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
