import type { TerminalClientFrame, TerminalServerFrame } from "../../src/shared/protocol.ts";

export type TermStatus = "connecting" | "open" | "reconnecting" | "gone";

export interface TermHandlers {
  /** The socket opened. Clear the screen: the server replays the scrollback next. */
  onReset(): void;
  onOutput(chunk: Uint8Array): void;
  /** The replay finished. */
  onReady(): void;
  onFrame(frame: TerminalServerFrame): void;
  onStatus(status: TermStatus): void;
  /** Asks whether the session still exists. A false answer stops reconnecting. */
  exists(): Promise<boolean>;
}

const PING_MS = 20_000;
const DEAD_MS = 50_000;
const INPUT_CHUNK = 16 * 1024;

/**
 * One socket to a terminal. It reconnects with backoff, because the phone locks and
 * the server keeps the shell. Each connection replays the scrollback.
 */
export class TerminalConnection {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private lastRx = 0;
  private stopped = false;
  private ready = false;
  private size: { cols: number; rows: number } | null = null;

  constructor(
    private id: string,
    private h: TermHandlers,
  ) {
    document.addEventListener("visibilitychange", this.wake);
    addEventListener("online", this.wake);
    addEventListener("pageshow", this.wake);
  }

  get isOpen(): boolean {
    return this.ready && this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    this.open();
  }

  /** Sends typed input. Dropped while disconnected, so a stale keystroke never runs later. */
  input(data: string): void {
    if (!this.isOpen) return;
    let i = 0;
    while (i < data.length) {
      let end = Math.min(data.length, i + INPUT_CHUNK);
      // Don't split a surrogate pair.
      if (end < data.length && /[\ud800-\udbff]/.test(data[end - 1]!)) end--;
      this.sendFrame({ type: "input", data: data.slice(i, end) });
      i = end;
    }
  }

  resize(cols: number, rows: number): void {
    this.size = { cols, rows };
    if (this.isOpen) this.sendFrame({ type: "resize", cols, rows });
  }

  stop(): void {
    this.stopped = true;
    document.removeEventListener("visibilitychange", this.wake);
    removeEventListener("online", this.wake);
    removeEventListener("pageshow", this.wake);
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  }

  private sendFrame(frame: TerminalClientFrame): void {
    try {
      this.ws?.send(JSON.stringify(frame));
    } catch {
      /* the close handler reconnects */
    }
  }

  private wake = () => {
    if (this.stopped || document.visibilityState === "hidden") return;
    // After a lock, iOS can leave a socket that looks open but is dead. Probe it.
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.sendFrame({ type: "ping" });
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) this.open();
  };

  private clearTimers(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.pinger) clearInterval(this.pinger);
    this.timer = null;
    this.pinger = null;
  }

  private open(): void {
    if (this.stopped) return;
    // Never leave an earlier socket or its pinger behind.
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = null;
    const old = this.ws;
    this.ws = null;
    try {
      old?.close();
    } catch {
      /* already closed */
    }
    this.ready = false;
    this.h.onStatus(this.attempt === 0 ? "connecting" : "reconnecting");
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/api/terminals/${encodeURIComponent(this.id)}/socket`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastRx = Date.now();
      this.h.onReset();
      this.pinger = setInterval(() => {
        if (Date.now() - this.lastRx > DEAD_MS) {
          ws.close();
          return;
        }
        this.sendFrame({ type: "ping" });
      }, PING_MS);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastRx = Date.now();
      if (typeof ev.data !== "string") {
        this.h.onOutput(new Uint8Array(ev.data as ArrayBuffer));
        return;
      }
      let frame: TerminalServerFrame;
      try {
        frame = JSON.parse(ev.data) as TerminalServerFrame;
      } catch {
        return;
      }
      if (frame.type === "ready") {
        this.ready = true;
        this.attempt = 0;
        this.h.onStatus("open");
        this.h.onReady();
        if (this.size) this.sendFrame({ type: "resize", ...this.size });
      }
      this.h.onFrame(frame);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.ready = false;
      if (this.pinger) clearInterval(this.pinger);
      this.pinger = null;
      if (this.stopped) return;
      // 1000 and 1008 mean the server removed the session.
      if (ev.code === 1000 || ev.code === 1008) {
        this.h.onStatus("gone");
        return;
      }
      void this.retry();
    };
  }

  private async retry(): Promise<void> {
    this.attempt++;
    this.h.onStatus("reconnecting");
    if (this.attempt >= 3 || this.attempt === 1) {
      // A failed upgrade says nothing about why. Ask the API whether the session is still there.
      let exists = true;
      try {
        exists = await this.h.exists();
      } catch {
        /* the network is down; keep trying */
      }
      // wake() can open a socket while this waits.
      if (this.stopped || this.ws) return;
      if (!exists) {
        this.h.onStatus("gone");
        return;
      }
    }
    const delay = Math.min(8000, 400 * 1.8 ** (this.attempt - 1)) * (0.8 + Math.random() * 0.4);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.ws) this.open();
    }, delay);
  }
}
