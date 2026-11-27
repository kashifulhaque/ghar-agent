import { ComputerError, type JsonLineConnection, connectJsonLines, withTimeout } from "./jsonline.ts";

export interface ExecResult {
  exitCode: number | null;
  signal: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface ExecOptions {
  args?: string[];
  env?: string[];
  /** Host-side limit for the whole run, including polling. */
  timeoutMs?: number;
}

/** What the manager and tools need from the guest agent. Tests replace it. */
export interface Qga {
  readonly connected: boolean;
  ping(timeoutMs?: number): Promise<void>;
  setTime(epochMs: number): Promise<void>;
  run(path: string, opts?: ExecOptions): Promise<ExecResult>;
  close(): void;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;

const fromBase64 = (s: unknown): string => (typeof s === "string" && s ? Buffer.from(s, "base64").toString("utf8") : "");

interface Waiter {
  resolve: (m: Record<string, unknown>) => void;
  reject: (e: Error) => void;
}

/**
 * The guest agent client. The agent doesn't echo request IDs, so commands run one at a time. After a
 * timeout, a late reply could be taken for the next command's, so the next command resyncs first
 * with `guest-sync-delimited`, which marks the start of a reply with a 0xFF byte.
 */
export class QgaClient implements Qga {
  private conn: JsonLineConnection | null = null;
  private waiter: Waiter | null = null;
  private sync: { id: number; resolve: () => void; reject: (e: Error) => void } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private needsSync = true;
  private down = false;

  get connected(): boolean {
    return this.conn !== null && !this.down;
  }

  static async connect(path: string, opts: { onClose?: () => void } = {}): Promise<QgaClient> {
    const client = new QgaClient();
    client.conn = await connectJsonLines({
      path,
      onMessage: (m) => {
        if (client.sync) {
          if (m.return === client.sync.id) client.sync.resolve();
          return; // Anything else is a stale reply from before the sync.
        }
        const w = client.waiter;
        client.waiter = null;
        w?.resolve(m);
      },
      onClose: (err) => {
        client.down = true;
        client.sync?.reject(err ?? new ComputerError("The guest agent closed the connection."));
        const w = client.waiter;
        client.waiter = null;
        w?.reject(err ?? new ComputerError("The guest agent closed the connection."));
        opts.onClose?.();
      },
    });
    return client;
  }

  /** Sends `guest-sync-delimited` and drops every reply until the one that carries the sync ID. */
  private resync(timeoutMs: number): Promise<void> {
    if (!this.conn || this.down) return Promise.reject(new ComputerError("The guest agent isn't connected."));
    const id = Math.floor(Math.random() * 2 ** 31);
    const work = new Promise<void>((resolve, reject) => {
      this.sync = { id, resolve, reject };
      try {
        // The 0xFF byte makes the agent drop a half-read command.
        const line = new TextEncoder().encode(`${JSON.stringify({ execute: "guest-sync-delimited", arguments: { id } })}\n`);
        const bytes = new Uint8Array(line.length + 1);
        bytes[0] = 0xff; // A raw byte, not the UTF-8 encoding of U+00FF.
        bytes.set(line, 1);
        this.conn!.write(bytes);
      } catch (err) {
        this.sync = null;
        reject(err);
      }
    });
    return withTimeout(work, timeoutMs, "Guest agent sync").finally(() => {
      this.sync = null;
    });
  }

  private send(command: string, args: Record<string, unknown> | undefined, timeoutMs: number, prefix = ""): Promise<Record<string, unknown>> {
    if (!this.conn || this.down) return Promise.reject(new ComputerError("The guest agent isn't connected."));
    const work = new Promise<Record<string, unknown>>((resolve, reject) => {
      this.waiter = { resolve, reject };
      try {
        this.conn!.write(`${prefix}${JSON.stringify({ execute: command, ...(args && { arguments: args }) })}\n`);
      } catch (err) {
        this.waiter = null;
        reject(err);
      }
    });
    return withTimeout(work, timeoutMs, `Guest agent ${command}`).catch((err) => {
      this.waiter = null;
      throw err;
    });
  }

  /** Runs one command after the earlier ones, resyncing first when the channel may hold stale output. */
  private command(command: string, args?: Record<string, unknown>, timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<unknown> {
    const run = async () => {
      if (this.needsSync) {
        await this.resync(timeoutMs);
        this.needsSync = false;
      }
      let reply: Record<string, unknown>;
      try {
        reply = await this.send(command, args, timeoutMs);
      } catch (err) {
        this.needsSync = true;
        throw err;
      }
      if ("error" in reply) {
        const e = reply.error as { desc?: string } | undefined;
        throw new ComputerError(`Guest agent error: ${e?.desc ?? "unknown"}`);
      }
      return reply.return;
    };
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async ping(timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS): Promise<void> {
    await this.command("guest-ping", undefined, timeoutMs);
  }

  async setTime(epochMs: number): Promise<void> {
    // The agent takes nanoseconds since the epoch.
    await this.command("guest-set-time", { time: Math.round(epochMs) * 1_000_000 });
  }

  /** Starts a process and polls until it exits, or until the host-side limit passes. */
  async run(path: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const limit = opts.timeoutMs ?? 120_000;
    const started = (await this.command("guest-exec", {
      path,
      arg: opts.args ?? [],
      ...(opts.env && { env: opts.env }),
      "capture-output": true,
    })) as { pid?: number } | undefined;
    const pid = started?.pid;
    if (typeof pid !== "number") throw new ComputerError("The guest agent didn't return a process ID.");
    const deadline = Date.now() + limit;
    let delay = 50;
    for (;;) {
      const st = (await this.command("guest-exec-status", { pid })) as Record<string, unknown> | undefined;
      if (st?.exited === true) {
        return {
          exitCode: typeof st.exitcode === "number" ? st.exitcode : null,
          signal: typeof st.signal === "number" ? st.signal : null,
          stdout: fromBase64(st["out-data"]),
          stderr: fromBase64(st["err-data"]),
          stdoutTruncated: st["out-truncated"] === true,
          stderrTruncated: st["err-truncated"] === true,
        };
      }
      if (Date.now() >= deadline) throw new ComputerError(`The command didn't finish within ${Math.round(limit / 1000)} s.`);
      await Bun.sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
  }

  close(): void {
    this.down = true;
    this.sync?.reject(new ComputerError("The guest agent closed the connection."));
    const w = this.waiter;
    this.waiter = null;
    w?.reject(new ComputerError("The guest agent closed the connection."));
    try {
      this.conn?.close();
    } catch {
      // Already closed.
    }
  }
}
