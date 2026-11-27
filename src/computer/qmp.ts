import { ComputerError, type JsonLineConnection, connectJsonLines, withTimeout } from "./jsonline.ts";

/** One QMP input event, as `input-send-event` takes it. */
export type InputEvent =
  | { type: "abs"; data: { axis: "x" | "y"; value: number } }
  | { type: "btn"; data: { down: boolean; button: string } }
  | { type: "key"; data: { down: boolean; key: { type: "qcode"; data: string } } };

/** What the manager and the input code need from a QMP connection. Tests replace it. */
export interface Qmp {
  readonly connected: boolean;
  humanMonitor(command: string, timeoutMs?: number): Promise<string>;
  screendump(file: string): Promise<void>;
  inputSend(events: InputEvent[]): Promise<void>;
  quit(): Promise<void>;
  close(): void;
}

export const QMP_DEFAULT_TIMEOUT_MS = 15_000;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

export class QmpClient implements Qmp {
  private conn: JsonLineConnection | null = null;
  private nextId = 1;
  private pending = new Map<string, Pending>();
  private greeting: ((m: Record<string, unknown>) => void) | null = null;
  private down = false;

  private constructor(
    private onEvent: (event: string, data: unknown) => void,
  ) {}

  get connected(): boolean {
    return this.conn !== null && !this.down;
  }

  /** Connects, reads the greeting, and negotiates capabilities. */
  static async connect(
    path: string,
    opts: { timeoutMs?: number; onEvent?: (event: string, data: unknown) => void; onClose?: () => void } = {},
  ): Promise<QmpClient> {
    const client = new QmpClient(opts.onEvent ?? (() => {}));
    const greeted = new Promise<void>((resolve) => {
      client.greeting = (m) => {
        if ("QMP" in m) resolve();
      };
    });
    const timeoutMs = opts.timeoutMs ?? QMP_DEFAULT_TIMEOUT_MS;
    try {
      client.conn = await withTimeout(
        connectJsonLines({
          path,
          onMessage: (m) => client.onMessage(m),
          onClose: (err) => {
            client.down = true;
            client.failAll(err ?? new ComputerError("QMP closed the connection."));
            opts.onClose?.();
          },
        }),
        timeoutMs,
        "Connecting to QMP",
      );
      await withTimeout(greeted, timeoutMs, "The QMP greeting");
      await client.execute("qmp_capabilities", undefined, timeoutMs);
    } catch (err) {
      client.close();
      throw err;
    }
    client.greeting = null;
    return client;
  }

  private onMessage(m: Record<string, unknown>): void {
    if ("QMP" in m) {
      this.greeting?.(m);
      return;
    }
    if (typeof m.event === "string") {
      this.onEvent(m.event, m.data);
      return;
    }
    const id = typeof m.id === "string" ? m.id : undefined;
    const pending = id ? this.pending.get(id) : undefined;
    if (!id || !pending) return;
    this.pending.delete(id);
    if ("error" in m) {
      const e = m.error as { desc?: string; class?: string } | undefined;
      pending.reject(new ComputerError(`QMP error: ${e?.desc ?? e?.class ?? "unknown"}`));
    } else {
      pending.resolve(m.return);
    }
  }

  private failAll(error: Error): void {
    for (const p of this.pending.values()) p.reject(error);
    this.pending.clear();
  }

  /** Runs a command and returns its `return` value. */
  execute(command: string, args?: Record<string, unknown>, timeoutMs = QMP_DEFAULT_TIMEOUT_MS): Promise<unknown> {
    if (!this.conn || this.down) return Promise.reject(new ComputerError("QMP isn't connected."));
    const id = `c${this.nextId++}`;
    const work = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.conn!.write(`${JSON.stringify({ execute: command, ...(args && { arguments: args }), id })}\n`);
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
    return withTimeout(work, timeoutMs, `QMP ${command}`).catch((err) => {
      this.pending.delete(id);
      throw err;
    });
  }

  async humanMonitor(command: string, timeoutMs = QMP_DEFAULT_TIMEOUT_MS): Promise<string> {
    const out = await this.execute("human-monitor-command", { "command-line": command }, timeoutMs);
    return typeof out === "string" ? out : "";
  }

  async screendump(file: string): Promise<void> {
    await this.execute("screendump", { filename: file, format: "png" }, 20_000);
  }

  async inputSend(events: InputEvent[]): Promise<void> {
    if (events.length === 0) return;
    await this.execute("input-send-event", { events });
  }

  async quit(): Promise<void> {
    try {
      await this.execute("quit", undefined, 10_000);
    } catch (err) {
      // QEMU may close the socket before it answers.
      if (this.connected) throw err;
    }
  }

  close(): void {
    this.down = true;
    this.failAll(new ComputerError("QMP closed the connection."));
    try {
      this.conn?.close();
    } catch {
      // Already closed.
    }
  }
}
