import { signal } from "@preact/signals";
import type { AccountState } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";
import { accounts } from "./store.ts";

/** True while a usage refresh request runs. */
export const usageRefreshing = signal(false);

let inFlight: Promise<void> | null = null;
let lastStart = 0;

/**
 * Asks the server to read the current plan usage of each account, then updates the store.
 * Calls within `minIntervalMs` of the last one do nothing, so opening Settings and the homepage in
 * quick succession makes one request. The server throttles too. A failure keeps the stored values.
 */
export function refreshUsage(minIntervalMs = 180_000): Promise<void> {
  if (inFlight) return inFlight;
  if (Date.now() - lastStart < minIntervalMs) return Promise.resolve();
  lastStart = Date.now();
  usageRefreshing.value = true;
  inFlight = api<AccountState[]>("POST", "/api/accounts/refresh")
    .then((list) => {
      accounts.value = list;
    })
    .catch(() => {
      /* keep the last known values */
    })
    .finally(() => {
      usageRefreshing.value = false;
      inFlight = null;
    });
  return inFlight;
}
