import type { ConnectorId } from "../shared/protocol.ts";
import { gcalendar } from "./gcalendar.ts";
import { gdrive } from "./gdrive.ts";
import { github } from "./github.ts";
import { gmail } from "./gmail.ts";
import type { ConnectorDef } from "./types.ts";

/** Every connector, in the order the UI lists them. */
export const CONNECTORS: ConnectorDef[] = [gmail, gcalendar, gdrive, github];

export const CONNECTOR_IDS = CONNECTORS.map((c) => c.id) as ConnectorId[];

export function connectorDef(id: string): ConnectorDef | undefined {
  return CONNECTORS.find((c) => c.id === id);
}
