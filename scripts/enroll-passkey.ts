// Prints a single-use link that registers a passkey. The link expires after 10 minutes.
import { createEnrollmentToken } from "../src/auth/enrollment.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db/index.ts";
import { Store } from "../src/db/store.ts";

const cfg = loadConfig();
const db = openDb(`${cfg.dataDir}/bot.sqlite`);
const token = createEnrollmentToken(new Store(db));
db.close();

console.log(`${cfg.publicOrigin}/enroll?token=${token}`);
console.log("The link works once and expires in 10 minutes.");
