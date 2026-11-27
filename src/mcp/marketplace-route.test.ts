import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { createApp } from "../server.ts";
import type { MarketplaceResult } from "../shared/protocol.ts";
import { Marketplace, RegistryClient } from "./registry.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-mkt-")));
const registry = new RegistryClient({
  fetch: (async () => Response.json({ servers: [], metadata: {} })) as unknown as typeof fetch,
});
const cfg = {
  ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: "http://localhost:8787", DEV_NO_AUTH: "1", HOST: "127.0.0.1" }),
  port: 0,
};
const appPromise = createApp(cfg, {
  ui: () => new Response("ui"),
  scheduler: false,
  marketplace: new Marketplace({ registry, runners: () => ({ npx: true, bunx: true, uvx: true }) }),
});
afterAll(async () => (await appPromise).stop());

const get = async (path: string) => {
  const app = await appPromise;
  return fetch(`http://127.0.0.1:${app.server.port}${path}`);
};

test("GET /api/mcp-marketplace returns curated entries and filters by query and category", async () => {
  const all = (await (await get("/api/mcp-marketplace")).json()) as MarketplaceResult;
  expect(all.entries.length).toBeGreaterThan(15);
  expect(all.registryError).toBeNull();
  const hits = (await (await get("/api/mcp-marketplace?q=notion")).json()) as MarketplaceResult;
  expect(hits.entries[0]!.id).toBe("notion");
  const web = (await (await get("/api/mcp-marketplace?category=Web")).json()) as MarketplaceResult;
  expect(web.entries.every((e) => e.category === "Web")).toBe(true);
});
