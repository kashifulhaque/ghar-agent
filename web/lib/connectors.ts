import type { ConnectorId } from "../../src/shared/protocol.ts";

/** Names and glyphs for the connectors, usable before the server's list has loaded. */
export const CONNECTOR_META: Record<ConnectorId, { name: string; icon: string }> = {
  gmail: { name: "Gmail", icon: "mail" },
  gcalendar: { name: "Google Calendar", icon: "calendar" },
  gdrive: { name: "Google Drive", icon: "drive" },
  github: { name: "GitHub", icon: "branch" },
};

export const CONNECTOR_IDS = Object.keys(CONNECTOR_META) as ConnectorId[];

/** Splits `mcp__gmail__send_message` into the connector and a readable action. Other tools give null. */
export function parseConnectorTool(tool: string): { id: ConnectorId; label: string; icon: string; action: string } | null {
  const exa = /^mcp__exa__(.+)$/.exec(tool);
  if (exa) return { id: "exa" as ConnectorId, label: "Exa", icon: "search", action: exa[1]!.replace(/_/g, " ") };
  const m = /^mcp__([a-z]+)__(.+)$/.exec(tool);
  const id = m?.[1] as ConnectorId | undefined;
  if (!m || !id || !(id in CONNECTOR_META)) return null;
  return { id, label: CONNECTOR_META[id].name, icon: CONNECTOR_META[id].icon, action: m[2]!.replace(/_/g, " ") };
}
