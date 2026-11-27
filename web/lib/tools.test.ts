import { describe, expect, test } from "bun:test";
import type { Connector, McpServer } from "../../src/shared/protocol.ts";
import { hasCustomTools, loadedConnectorIds, loadedCount, loadedServerIds, toggled, usableServers } from "./tools.ts";

const server = (id: string, extra: Partial<McpServer> = {}): McpServer =>
  ({ id, name: id, label: id, enabled: true, enabledInChats: true, status: "ok", ...extra }) as McpServer;
const connector = (id: string, extra: Partial<Connector> = {}): Connector =>
  ({ id, name: id, status: "connected", enabledInChats: true, ...extra }) as Connector;

const servers = [
  server("a"),
  server("b", { enabledInChats: false }),
  server("off", { enabled: false }),
  server("bad", { status: "error" }),
  server("auth", { status: "needs_auth" }),
];
const connectors = [connector("gmail"), connector("github", { enabledInChats: false }), connector("gdrive", { status: "disconnected" })];

describe("tool selection", () => {
  test("only enabled, working servers are usable", () => {
    expect(usableServers(servers).map((s) => s.id)).toEqual(["a", "b"]);
  });

  test("with no saved selection, the chat follows enabled in chats", () => {
    const conv = { mcpServers: null, connectors: null };
    expect(loadedServerIds(conv, servers)).toEqual(["a"]);
    expect(loadedConnectorIds(conv, connectors)).toEqual(["gmail"]);
    expect(loadedCount(conv, servers, connectors)).toBe(2);
    expect(hasCustomTools(conv)).toBe(false);
  });

  test("a saved selection replaces the defaults, and skips servers that can't load", () => {
    const conv = { mcpServers: ["b", "bad", "gone"], connectors: ["github", "gdrive"] as const };
    expect(loadedServerIds(conv as never, servers)).toEqual(["b"]);
    expect(loadedConnectorIds(conv as never, connectors)).toEqual(["github"]);
    expect(hasCustomTools(conv as never)).toBe(true);
  });

  test("an empty selection loads nothing", () => {
    const conv = { mcpServers: [], connectors: [] };
    expect(loadedCount(conv, servers, connectors)).toBe(0);
    expect(hasCustomTools(conv)).toBe(true);
  });

  test("toggled adds and removes without changing the original", () => {
    const list = ["a"];
    expect(toggled(list, "b")).toEqual(["a", "b"]);
    expect(toggled(list, "a")).toEqual([]);
    expect(list).toEqual(["a"]);
  });
});
