// A tiny MCP server for tests. Run it as a stdio server with `bun src/mcp/fixture-server.ts`,
// or serve `handleHttp` from Bun.serve.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";

export function buildFixtureServer(): McpServer {
  const server = new McpServer({ name: "fixture", version: "1.0.0" });
  server.registerTool("echo", { description: "Echo the text back", inputSchema: { text: z.string() } }, async ({ text }) => ({
    content: [{ type: "text" as const, text }],
  }));
  server.registerTool("add", { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => ({
    content: [{ type: "text" as const, text: String(a + b) }],
  }));
  return server;
}

/** Answers one Streamable HTTP request without keeping a session. */
export async function handleHttp(req: Request): Promise<Response> {
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await buildFixtureServer().connect(transport);
  return transport.handleRequest(req);
}

if (import.meta.main) {
  await buildFixtureServer().connect(new StdioServerTransport());
}
