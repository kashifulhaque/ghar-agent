// Live check of the usage refresh for one account. Sends no prompt and uses no quota.
// Run on bazzite, in the repo folder: bun spikes/usage.ts [personal|work]
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { Store } from "../src/db/store.ts";
import { AccountManager } from "../src/agent/accounts.ts";
import { UsageRefresher } from "../src/agent/usage.ts";
import type { Account } from "../src/shared/protocol.ts";

const account = (process.argv[2] ?? "personal") as Account;
const cfg = loadConfig(process.env);
// An in-memory database keeps the spike from touching the real one.
const store = new Store(openDb(":memory:"));
const accounts = new AccountManager(store, cfg);
const refresher = new UsageRefresher({ cfg, accounts, idleQuery: () => null, timeoutMs: 45_000 });

const started = Date.now();
const state = await refresher.refresh(account);
console.log(`${account}: ${Date.now() - started} ms`);
console.log(JSON.stringify(state, null, 2));
console.log(Object.keys(state.windows).length > 0 ? "PASS usage windows stored" : "FAIL no windows stored (see the log above)");
process.exit(Object.keys(state.windows).length > 0 ? 0 : 1);
