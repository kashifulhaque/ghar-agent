import { signal } from "@preact/signals";
import type { ClientMessage, ServerMessage } from "../../src/shared/protocol.ts";

// One WebSocket to /ws. iOS suspends sockets in the background, so the page
// drops and reopens it when it becomes visible, and pings every 25 s.

export const connState = signal<"connecting" | "open" | "offline">("offline");

export const hooks = {
  onOpen: () => {},
  onMessage: (_m: ServerMessage) => {},
};

const PING_MS = 25_000;
const PONG_MS = 10_000;
const CONNECT_MS = 10_000;

let ws: WebSocket | null = null;
let retry = 0;
let retryTimer: number | undefined;
let pingTimer: number | undefined;
let pongTimer: number | undefined;
let connectTimer: number | undefined;
let startedAt = 0;
let running = false;

function clearTimers() {
  clearTimeout(retryTimer);
  clearInterval(pingTimer);
  clearTimeout(pongTimer);
  clearTimeout(connectTimer);
  pongTimer = undefined;
}

function drop() {
  clearTimers();
  if (ws) {
    const s = ws;
    s.onopen = s.onmessage = s.onclose = s.onerror = null;
    try {
      s.close();
    } catch {
      /* already closed */
    }
    ws = null;
  }
}

function scheduleReconnect() {
  drop();
  connState.value = "offline";
  const base = Math.min(15_000, 1000 * 2 ** retry);
  retry++;
  retryTimer = window.setTimeout(connect, base * (0.8 + Math.random() * 0.4));
}

function connect() {
  drop();
  startedAt = Date.now();
  connState.value = "connecting";
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sock = new WebSocket(`${proto}://${location.host}/ws`);
  ws = sock;
  connectTimer = window.setTimeout(() => {
    if (ws === sock && sock.readyState !== WebSocket.OPEN) scheduleReconnect();
  }, CONNECT_MS);
  sock.onopen = () => {
    if (ws !== sock) return;
    clearTimeout(connectTimer);
    retry = 0;
    connState.value = "open";
    pingTimer = window.setInterval(ping, PING_MS);
    hooks.onOpen();
  };
  sock.onmessage = (ev) => {
    if (ws !== sock) return;
    let m: ServerMessage;
    try {
      m = JSON.parse(String(ev.data)) as ServerMessage;
    } catch {
      return;
    }
    if (m.type === "pong") {
      clearTimeout(pongTimer);
      pongTimer = undefined;
      return;
    }
    hooks.onMessage(m);
  };
  sock.onclose = () => {
    if (ws === sock) scheduleReconnect();
  };
  sock.onerror = () => {
    /* onclose follows */
  };
}

function ping() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "ping", t: Date.now() } satisfies ClientMessage));
  clearTimeout(pongTimer);
  pongTimer = window.setTimeout(scheduleReconnect, PONG_MS);
}

/** Drop the socket and open a fresh one now. */
export function reconnectNow() {
  if (!running) return;
  retry = 0;
  connect();
}

export function startConnection() {
  if (running) return;
  running = true;
  connect();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") reconnectNow();
  });
  window.addEventListener("pageshow", () => {
    if (Date.now() - startedAt > 1000) reconnectNow();
  });
  window.addEventListener("online", reconnectNow);
}

export function stopConnection() {
  running = false;
  drop();
  connState.value = "offline";
}

export function send(msg: ClientMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}
