export interface PtyProcess {
  pid: number;
  write(data: string | Uint8Array): void;
  resize(cols: number, rows: number): void;
  /** Sends a signal to the shell's process group, so foreground jobs get it too. */
  signal(sig: "SIGHUP" | "SIGKILL"): void;
  close(): void;
}

export interface PtySpawnOptions {
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  onData(chunk: Uint8Array): void;
  /** `code` is null when a signal ended the shell. */
  onExit(code: number | null): void;
}

export type PtySpawn = (options: PtySpawnOptions) => PtyProcess;

/** Starts a process under a pseudo-terminal with Bun's built-in support. POSIX only. */
export const spawnPty: PtySpawn = (o) => {
  const proc = Bun.spawn(o.cmd, {
    cwd: o.cwd,
    env: o.env,
    terminal: {
      cols: o.cols,
      rows: o.rows,
      name: o.env.TERM ?? "xterm-256color",
      // Copy the bytes: the runtime can reuse the buffer after the callback returns.
      data: (_term, data) => o.onData(new Uint8Array(data)),
    },
  });
  void proc.exited.then(() => o.onExit(proc.exitCode));
  return {
    pid: proc.pid,
    write: (data) => {
      try {
        proc.terminal?.write(data);
      } catch {
        // The terminal closed after the shell exited.
      }
    },
    resize: (cols, rows) => {
      try {
        proc.terminal?.resize(cols, rows);
      } catch {
        // Same as write.
      }
    },
    signal: (sig) => {
      try {
        process.kill(-proc.pid, sig);
      } catch {
        try {
          proc.kill(sig);
        } catch {
          // Already gone.
        }
      }
    },
    close: () => {
      try {
        proc.terminal?.close();
      } catch {
        // Already closed.
      }
    },
  };
};
