import type { AccountState, BotSummary, Conversation, ServerMessage, StoredEvent } from "./shared/protocol.ts";

/** What the agent runtime needs to tell connected browsers. The WebSocket hub implements it. */
export interface Publisher {
  event(conversationId: string, stored: StoredEvent): void;
  delta(conversationId: string, text: string, channel?: "text" | "thinking"): void;
  conversation(conversation: Conversation): void;
  accounts(accounts: AccountState[]): void;
  bots(bots: BotSummary[]): void;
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
  accounts(accounts: AccountState[]): void {
    for (const l of this.listeners) l.accounts(accounts);
  }
  bots(bots: BotSummary[]): void {
    for (const l of this.listeners) l.bots(bots);
  }
  error(message: string, conversationId?: string): void {
    for (const l of this.listeners) l.error(message, conversationId);
  }
}

/** Strips internal fields so a conversation matches the protocol type. */
export function toProtocolConversation<T extends Conversation>(c: T): Conversation {
  const { id, title, account, model, effort, thinkingDisplay, permissionMode, kind, botId, context, state, live, pinned, archived, lastSeq, costUsd, createdAt, updatedAt } = c;
  return { id, title, account, model, effort, thinkingDisplay, permissionMode, kind, botId, context, state, live, pinned, archived, lastSeq, costUsd, createdAt, updatedAt };
}

export type { ServerMessage };
