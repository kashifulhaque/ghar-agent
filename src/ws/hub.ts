import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { z } from "zod";
import { UserError, type SessionManager } from "../agent/session.ts";
import type { AccountManager } from "../agent/accounts.ts";
import type { Auth } from "../auth/passkey.ts";
import type { Publisher } from "../bus.ts";
import type { Config } from "../config.ts";
import type { Store } from "../db/store.ts";
import { originAllowed } from "../http/security.ts";
import { log, logError } from "../log.ts";
import type { PushService } from "../push.ts";
import type { BotManager } from "../agent/bots.ts";
import type { ConnectorManager } from "../connectors/manager.ts";
import type { McpManager } from "../mcp/manager.ts";
import type { TerminalManager } from "../terminal/manager.ts";
import type { TermSocketData } from "../terminal/socket.ts";
import type { ComputerManager } from "../computer/manager.ts";
import type { VncSocketData } from "../computer/socket.ts";
import type { ComputerState, TerminalSession } from "../shared/protocol.ts";
import type { AccountState, BotSummary, ClientMessage, ConnectorsState, Conversation, McpServer, ServerMessage, StoredEvent } from "../shared/protocol.ts";

export interface WsData {
  subs: Set<string>;
  /** Conversations whose stored events are still being sent. The value is the last sent seq. */
  replays: Map<string, number>;
  /** Set on terminal sockets, which the terminal handlers own. */
  term?: TermSocketData;
  /** Set on computer display sockets, which the VNC handlers own. */
  vnc?: VncSocketData;
}

export const MAX_PAYLOAD_BYTES = 256 * 1024;
const REPLAY_PAGE = 200;
/** The most events one subscribe replays. Older events come from the HTTP events endpoint. */
export const REPLAY_TAIL_LIMIT = 5000;

const id = z.string().min(1).max(100);
const clientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("subscribe"), conversationId: id, lastSeq: z.number().int().min(0) }),
  z.object({ type: z.literal("unsubscribe"), conversationId: id }),
  z.object({
    type: z.literal("send"),
    conversationId: id,
    text: z.string().max(100_000),
    attachments: z.array(id).max(20).optional(),
  }),
  z.object({ type: z.literal("interrupt"), conversationId: id }),
  z.object({
    type: z.literal("approve"),
    approvalId: id,
    decision: z.enum(["allow", "deny"]),
    scope: z.enum(["once", "conversation"]).optional(),
    note: z.string().max(2000).optional(),
  }),
  z.object({ type: z.literal("set_model"), conversationId: id, model: z.string().min(1).max(100) }),
  z.object({
    type: z.literal("set_effort"),
    conversationId: id,
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).nullable(),
  }),
  z.object({
    type: z.literal("set_thinking_display"),
    conversationId: id,
    display: z.enum(["summarized", "omitted"]),
  }),
  z.object({ type: z.literal("switch_account"), conversationId: id, account: z.enum(["personal", "work"]) }),
  z.object({
    type: z.literal("set_permission_mode"),
    conversationId: id,
    mode: z.enum(["default", "acceptEdits", "auto", "plan", "bypassPermissions"]),
  }),
  z.object({ type: z.literal("refresh_context"), conversationId: id, detail: z.enum(["summary", "full"]) }),
  z.object({ type: z.literal("ping"), t: z.number() }),
]) satisfies z.ZodType<ClientMessage>;

export interface HubDeps {
  cfg: Config;
  auth: Auth;
  store: Store;
  sessions: SessionManager;
  accounts: AccountManager;
  push: PushService;
  bots?: BotManager;
  connectors?: ConnectorManager;
  mcp?: McpManager;
  terminals?: TerminalManager;
  computer?: ComputerManager;
}

/** Owns every browser socket. It receives publications from the agent runtime and fans them out. */
export class Hub implements Publisher {
  private sockets = new Set<ServerWebSocket<WsData>>();

  constructor(private deps: HubDeps) {}

  /** Upgrades the request when the origin and session are valid. Returns a response only on failure. */
  upgrade(req: Request, server: Server<WsData>): Response | undefined {
    if (!originAllowed(req.headers.get("origin"), this.deps.cfg)) {
      return new Response("Forbidden origin", { status: 403 });
    }
    if (!this.deps.auth.isAuthenticated(req)) return new Response("Unauthorized", { status: 401 });
    if (server.upgrade(req, { data: { subs: new Set<string>(), replays: new Map<string, number>() } })) return undefined;
    return new Response("Upgrade failed", { status: 400 });
  }

  readonly websocket: WebSocketHandler<WsData> = {
    maxPayloadLength: MAX_PAYLOAD_BYTES,
    sendPings: true,
    idleTimeout: 120,
    open: (ws) => {
      this.sockets.add(ws);
      this.send(ws, { type: "ready", serverTime: new Date().toISOString() });
      this.send(ws, { type: "accounts", accounts: this.deps.accounts.list() });
      if (this.deps.bots) this.send(ws, { type: "bots", bots: this.deps.bots.list() });
      if (this.deps.connectors) this.send(ws, { type: "connectors", state: this.deps.connectors.state() });
      if (this.deps.mcp) this.send(ws, { type: "mcp_servers", servers: this.deps.mcp.list() });
      if (this.deps.terminals?.enabled) this.send(ws, { type: "terminals", terminals: this.deps.terminals.list() });
      // Sent even when the feature is off: `enabled: false` tells the UI to hide it.
      if (this.deps.computer) this.send(ws, { type: "computer", state: this.deps.computer.state() });
    },
    close: (ws) => {
      this.sockets.delete(ws);
    },
    message: (ws, raw) => this.onMessage(ws, raw),
    drain: (ws) => this.continueReplays(ws),
  };

  // ---- Incoming ----

  private onMessage(ws: ServerWebSocket<WsData>, raw: string | Buffer): void {
    let msg: ClientMessage;
    try {
      const text = typeof raw === "string" ? raw : raw.toString("utf8");
      msg = clientMessage.parse(JSON.parse(text));
    } catch {
      this.send(ws, { type: "error", message: "The message isn't valid." });
      return;
    }
    const conversationId = "conversationId" in msg ? msg.conversationId : undefined;
    try {
      this.dispatch(ws, msg);
    } catch (err) {
      if (err instanceof UserError) {
        this.send(ws, { type: "error", message: err.message, conversationId });
      } else {
        logError("WebSocket handler failed", err);
        this.send(ws, { type: "error", message: "The server hit an unexpected error.", conversationId });
      }
    }
  }

  private dispatch(ws: ServerWebSocket<WsData>, msg: ClientMessage): void {
    const { sessions, broker } = { sessions: this.deps.sessions, broker: this.deps.sessions.broker };
    switch (msg.type) {
      case "ping":
        this.send(ws, { type: "pong", t: msg.t });
        return;
      case "subscribe":
        this.subscribe(ws, msg.conversationId, msg.lastSeq);
        return;
      case "unsubscribe":
        ws.data.subs.delete(msg.conversationId);
        return;
      case "send":
        sessions.send(msg.conversationId, msg.text, msg.attachments);
        return;
      case "interrupt":
        sessions.interrupt(msg.conversationId);
        return;
      case "approve":
        if (!broker.decide(msg.approvalId, msg.decision, msg.scope, msg.note)) {
          this.send(ws, { type: "error", message: "That approval is no longer pending." });
        }
        return;
      case "set_model":
        sessions.setModel(msg.conversationId, msg.model).catch((err) => this.sendFailure(ws, err, msg.conversationId, "Changing the model failed."));
        return;
      case "set_effort":
        sessions.setEffort(msg.conversationId, msg.effort).catch((err) => this.sendFailure(ws, err, msg.conversationId, "Changing the effort failed."));
        return;
      case "set_thinking_display":
        sessions.setThinkingDisplay(msg.conversationId, msg.display).catch((err) => this.sendFailure(ws, err, msg.conversationId, "Changing the thinking display failed."));
        return;
      case "switch_account":
        sessions.switchAccount(msg.conversationId, msg.account);
        return;
      case "set_permission_mode":
        sessions
          .setPermissionMode(msg.conversationId, msg.mode)
          .catch((err) => this.sendFailure(ws, err, msg.conversationId, "Changing the permission mode failed."));
        return;
      case "refresh_context":
        sessions
          .refreshContext(msg.conversationId, msg.detail)
          .catch((err) => this.sendFailure(ws, err, msg.conversationId, "Counting the context failed."));
        return;
    }
  }

  private sendFailure(ws: ServerWebSocket<WsData>, err: unknown, conversationId: string, fallback: string): void {
    if (!(err instanceof UserError)) logError(fallback, err);
    this.send(ws, { type: "error", message: err instanceof UserError ? err.message : fallback, conversationId });
  }

  /**
   * Starts a replay of stored events. The socket joins the live set only after the last stored
   * event is sent, and the final read and the join happen in one tick, so no event is lost or
   * reordered. Events that arrive during a paused replay are in the database, so the replay sends
   * them too.
   */
  private subscribe(ws: ServerWebSocket<WsData>, conversationId: string, lastSeq: number): void {
    const conv = this.deps.sessions.snapshot(conversationId);
    if (!conv) throw new UserError("That conversation doesn't exist.");
    // A client that is ahead of the log (for example after a database reset) gets a full replay.
    let after = lastSeq > conv.lastSeq ? 0 : lastSeq;
    // A long log replays only its tail. The HTTP events endpoint serves the older pages.
    after = Math.max(after, conv.lastSeq - REPLAY_TAIL_LIMIT);
    ws.data.subs.delete(conversationId);
    ws.data.replays.set(conversationId, after);
    this.send(ws, { type: "conversation", conversation: conv });
    this.continueReplay(ws, conversationId);
  }

  private continueReplays(ws: ServerWebSocket<WsData>): void {
    for (const conversationId of [...ws.data.replays.keys()]) this.continueReplay(ws, conversationId);
  }

  /** Sends pages until the socket reports backpressure or the log is exhausted. */
  private continueReplay(ws: ServerWebSocket<WsData>, conversationId: string): void {
    let after = ws.data.replays.get(conversationId);
    if (after === undefined) return;
    for (;;) {
      const page = this.deps.store.listEvents(conversationId, after, REPLAY_PAGE);
      if (page.length === 0) {
        ws.data.replays.delete(conversationId);
        this.send(ws, { type: "replay_done", conversationId, lastSeq: after });
        ws.data.subs.add(conversationId);
        return;
      }
      let backpressure = false;
      for (const e of page) {
        after = e.seq;
        if (this.send(ws, eventMessage(conversationId, e)) === -1) backpressure = true;
      }
      ws.data.replays.set(conversationId, after);
      // Wait for the drain handler before sending more.
      if (backpressure) return;
    }
  }

  // ---- Publisher ----

  event(conversationId: string, stored: StoredEvent): void {
    let watched = false;
    for (const ws of this.sockets) {
      if (!ws.data.subs.has(conversationId)) continue;
      watched = true;
      this.send(ws, eventMessage(conversationId, stored));
    }
    const conv = this.deps.store.getConversation(conversationId);
    this.deps.push.notify(conversationId, conv?.title ?? "Claude bot", stored.event, watched, conv?.kind ?? "chat").catch((err) => logError("Push failed", err));
  }

  delta(conversationId: string, text: string, channel: "text" | "thinking" = "text"): void {
    for (const ws of this.sockets) {
      if (ws.data.subs.has(conversationId)) this.send(ws, { type: "delta", conversationId, text, channel });
    }
  }

  conversation(conversation: Conversation): void {
    this.broadcast({ type: "conversation", conversation });
  }

  conversationDeleted(conversationId: string): void {
    // Drop the subscriptions first, so no late event reaches a tab that already removed the conversation.
    for (const ws of this.sockets) {
      ws.data.subs.delete(conversationId);
      ws.data.replays.delete(conversationId);
    }
    this.broadcast({ type: "conversation_deleted", conversationId });
  }

  accounts(accounts: AccountState[]): void {
    this.broadcast({ type: "accounts", accounts });
  }

  bots(bots: BotSummary[]): void {
    this.broadcast({ type: "bots", bots });
  }

  connectors(state: ConnectorsState): void {
    this.broadcast({ type: "connectors", state });
  }

  mcpServers(servers: McpServer[]): void {
    this.broadcast({ type: "mcp_servers", servers });
  }

  terminals(terminals: TerminalSession[]): void {
    this.broadcast({ type: "terminals", terminals });
  }

  computer(state: ComputerState): void {
    this.broadcast({ type: "computer", state });
  }

  error(message: string, conversationId?: string): void {
    this.broadcast({ type: "error", message, conversationId });
  }

  socketCount(): number {
    return this.sockets.size;
  }

  private broadcast(msg: ServerMessage): void {
    for (const ws of this.sockets) this.send(ws, msg);
  }

  /** Returns Bun's send result: -1 means the message is queued and the socket is backed up. */
  private send(ws: ServerWebSocket<WsData>, msg: ServerMessage): number {
    try {
      return ws.send(JSON.stringify(msg));
    } catch (err) {
      log("Dropping a message for a closed socket.", { reason: String(err) });
      return 0;
    }
  }
}

function eventMessage(conversationId: string, e: StoredEvent): ServerMessage {
  return { type: "event", conversationId, seq: e.seq, at: e.at, event: e.event };
}
