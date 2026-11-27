// Internal contract between the connector manager (OAuth, tokens, wiring into queries) and the
// per-service tool modules (gmail.ts, gcalendar.ts, gdrive.ts, github.ts).
import type { ZodRawShape, z } from "zod";
import type { ConnectorId, OAuthProvider, ToolRisk } from "../shared/protocol.ts";

/** What a tool handler gets. The manager builds one per query and conversation. */
export interface ConnectorContext {
  /** A current access token. Refreshes when needed. Throws ConnectorAuthError when the owner must reconnect. */
  accessToken(): Promise<string>;
  /** Injected so tests can fake the service. Defaults to the global fetch. */
  fetch: typeof fetch;
  /** IANA time zone for interpreting and showing times, for example "Asia/Kolkata". */
  timeZone: string;
  /** The connected account, for example "me@gmail.com" or "octocat". Null before the first lookup. */
  accountLabel: string | null;
}

/** Thrown when the token is revoked or expired beyond refresh. The manager marks the connection "error". */
export class ConnectorAuthError extends Error {
  override name = "ConnectorAuthError";
}

/** Thrown for a failed service call. The message goes to the model as the tool's error text. */
export class ConnectorApiError extends Error {
  override name = "ConnectorApiError";
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface ToolResult {
  /** Text for the model. Keep it compact; the manager cuts it at TOOL_OUTPUT_LIMIT characters. */
  text: string;
  isError?: boolean;
}

export interface ConnectorToolDef<S extends ZodRawShape = ZodRawShape> {
  name: string; // snake_case, unique within the connector
  description: string; // for the model: what it does, when to use it
  risk: ToolRisk;
  schema: S;
  /**
   * Shown on the approval card for "write" and "sensitive" calls, for example
   * "Send email to a@b.com: Lunch?". Optional; the manager falls back to the tool name.
   */
  title?: (args: z.infer<z.ZodObject<S>>) => string;
  handler(args: z.infer<z.ZodObject<S>>, ctx: ConnectorContext): Promise<ToolResult>;
}

export interface ConnectorDef {
  id: ConnectorId;
  name: string; // "Gmail"
  description: string; // one line for the UI card
  provider: OAuthProvider;
  /** Scopes to request. Google connectors include "openid" and "email" so whoAmI works. */
  scopes: string[];
  // biome-ignore lint: tools have different schemas
  tools: ConnectorToolDef<any>[];
  /** Returns the account label (email or login) with a fresh token. Used after connecting and by "Test". */
  whoAmI(ctx: ConnectorContext): Promise<string>;
}

/** The most text one tool call returns to the model. */
export const TOOL_OUTPUT_LIMIT = 40_000;

/** Helper so tool modules get typed args without repeating generics. */
export function defineTool<S extends ZodRawShape>(def: ConnectorToolDef<S>): ConnectorToolDef<S> {
  return def;
}
