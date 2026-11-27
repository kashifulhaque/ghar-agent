import type { AccountState, BotSummary, ConnectorsState, Conversation, McpServer, ServerMessage, StoredEvent } from "./shared/protocol.ts";

import type { ComputerState, TerminalSession } from "./shared/protocol.ts";

/** What the agent runtime needs to tell connected browsers. The WebSocket hub implements it. */
export interface Publisher {
  event(conversationId: string, stored: StoredEvent): void;
  delta(conversationId: string, text: string, channel?: "text" | "thinking"): void;
  conversation(conversation: Conversation): void;
  /** Optional so test fakes that ignore deletion keep working. */
  conversationDeleted?(conversationId: string): void;
  accounts(accounts: AccountState[]): void;
  bots(bots: BotSummary[]): void;
  /** Optional so test fakes that ignore connectors keep working. */
  connectors?(state: ConnectorsState): void;
  /** Optional for the same reason. */
  mcpServers?(servers: McpServer[]): void;
  /** Optional for the same reason. */
  terminals?(terminals: TerminalSession[]): void;
  /** Optional for the same reason. */
  computer?(state: ComputerState): void;
  error(message: string, conversationId?: string): void;
}

/** Fans each publication out to every attached listener. With no listener, the run continues unobserved. */
export class Bus implements Publisher {
  private listeners: Publisher[] = [];

  attach(listener: Publisher): void {
    this.listeners.push(listener);
  }
  event(conversationId: string, stored: StoredEvent): void {
    for (const l of this.listeners) l.event(conversationId, stored);
  }
  delta(conversationId: string, text: string, channel?: "text" | "thinking"): void {
    for (const l of this.listeners) l.delta(conversationId, text, channel);
  }
  conversation(conversation: Conversation): void {
    for (const l of this.listeners) l.conversation(conversation);
  }
  conversationDeleted(conversationId: string): void {
    for (const l of this.listeners) l.conversationDeleted?.(conversationId);
  }
  accounts(accounts: AccountState[]): void {
    for (const l of this.listeners) l.accounts(accounts);
  }
  bots(bots: BotSummary[]): void {
    for (const l of this.listeners) l.bots(bots);
  }
  connectors(state: ConnectorsState): void {
    for (const l of this.listeners) l.connectors?.(state);
  }
  mcpServers(servers: McpServer[]): void {
    for (const l of this.listeners) l.mcpServers?.(servers);
  }
  terminals(terminals: TerminalSession[]): void {
    for (const l of this.listeners) l.terminals?.(terminals);
  }
  computer(state: ComputerState): void {
    for (const l of this.listeners) l.computer?.(state);
  }
  error(message: string, conversationId?: string): void {
    for (const l of this.listeners) l.error(message, conversationId);
  }
}

/** Strips internal fields so a conversation matches the protocol type. */
export function toProtocolConversation<T extends Conversation>(c: T): Conversation {
  const { id, title, account, model, effort, thinkingDisplay, permissionMode, cwd, mcpServers, connectors, kind, botId, context, state, live, pinned, archived, lastSeq, costUsd, createdAt, updatedAt } = c;
  return { id, title, account, model, effort, thinkingDisplay, permissionMode, cwd, mcpServers, connectors, kind, botId, context, state, live, pinned, archived, lastSeq, costUsd, createdAt, updatedAt };
}

export type { ServerMessage };
