import type { Connector, ConnectorId, Conversation, McpServer } from "../../src/shared/protocol.ts";

/** MCP servers a chat can load: on, and not failing or waiting for sign-in. */
export function usableServers(list: McpServer[]): McpServer[] {
  return list.filter((s) => s.enabled && s.status !== "error" && s.status !== "needs_auth");
}

/** Connectors a chat can load: connected. */
export function connectedConnectors(list: Connector[]): Connector[] {
  return list.filter((c) => c.status === "connected");
}

type Selection = Pick<Conversation, "mcpServers" | "connectors">;

/** The IDs of the usable servers the chat loads. With no saved selection, that's the servers on for chats. */
export function loadedServerIds(conv: Selection, servers: McpServer[]): string[] {
  const usable = usableServers(servers);
  const chosen = conv.mcpServers;
  return usable.filter((s) => (chosen ? chosen.includes(s.id) : s.enabledInChats)).map((s) => s.id);
}

/** The IDs of the connected connectors the chat loads. With no saved selection, that's the ones on for chats. */
export function loadedConnectorIds(conv: Selection, connectors: Connector[]): ConnectorId[] {
  const chosen = conv.connectors;
  return connectedConnectors(connectors)
    .filter((c) => (chosen ? chosen.includes(c.id) : c.enabledInChats))
    .map((c) => c.id);
}

/** How many servers and connectors the chat's next turn loads. */
export function loadedCount(conv: Selection, servers: McpServer[], connectors: Connector[]): number {
  return loadedServerIds(conv, servers).length + loadedConnectorIds(conv, connectors).length;
}

/** True when the chat has its own selection instead of the defaults. */
export function hasCustomTools(conv: Selection): boolean {
  return conv.mcpServers !== null || conv.connectors !== null;
}

/** Returns the list with the ID added, or removed when it's there. */
export function toggled<T>(list: readonly T[], id: T): T[] {
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}
