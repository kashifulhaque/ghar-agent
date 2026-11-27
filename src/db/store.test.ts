import { describe, expect, test } from "bun:test";
import { createEnrollmentToken, sha256Hex } from "../auth/enrollment.ts";
import { Database } from "bun:sqlite";
import { MIGRATIONS, migrate, openDb } from "./index.ts";
import { Store } from "./store.ts";

const setup = () => {
  const store = new Store(openDb(":memory:"));
  store.createConversation({ id: "c1", title: "t", account: "personal", model: "sonnet" });
  return store;
};

describe("event log", () => {
  test("assigns increasing sequence numbers starting at 1", () => {
    const store = setup();
    const a = store.appendEvent("c1", { kind: "notice", level: "info", text: "a" });
    const b = store.appendEvent("c1", { kind: "notice", level: "info", text: "b" });
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(store.getConversation("c1")!.lastSeq).toBe(2);
  });

  test("numbers each conversation separately", () => {
    const store = setup();
    store.createConversation({ id: "c2", title: "t", account: "work", model: "opus" });
    store.appendEvent("c1", { kind: "notice", level: "info", text: "a" });
    expect(store.appendEvent("c2", { kind: "notice", level: "info", text: "b" }).seq).toBe(1);
  });

  test("upgrades a version 1 database and keeps its rows", () => {
    const db = new Database(":memory:");
    db.exec(MIGRATIONS[0]!);
    db.exec("PRAGMA user_version = 1");
    db.query("INSERT INTO conversations (id, title, account, model, created_at, updated_at) VALUES ('old', 't', 'work', 'opus', 'x', 'x')").run();
    migrate(db);
    const conv = new Store(db).getConversation("old")!;
    expect(conv).toMatchObject({ effort: null, thinkingDisplay: "summarized", model: "opus" });
    expect(db.query("SELECT COUNT(*) AS n FROM uploads").get()).toEqual({ n: 0 });
  });

  test("replays events after a sequence number, in order", () => {
    const store = setup();
    for (const text of ["a", "b", "c", "d"]) store.appendEvent("c1", { kind: "notice", level: "info", text });
    const replay = store.listEvents("c1", 2);
    expect(replay.map((e) => e.seq)).toEqual([3, 4]);
    expect(replay.map((e) => (e.event as { text: string }).text)).toEqual(["c", "d"]);
    expect(store.listEvents("c1", 0, 2).length).toBe(2);
  });

});

describe("bounded storage", () => {
  test("audit input stays near the limit and is marked truncated", () => {
    const store = setup();
    store.audit("c1", "Write", { file_path: "/f", content: "z".repeat(100_000) }, "tool_call");
    const row = store.listAudit("c1")[0]!;
    expect(row.input.length).toBeLessThan(25_000);
    expect(JSON.parse(row.input)._truncated).toBe(true);
    store.audit("c1", "X", { a: Array.from({ length: 50 }, () => "q".repeat(10_000)) }, "tool_call");
    expect(store.listAudit("c1")[1]!.input.length).toBeLessThan(45_000);
  });

});

describe("migrations", () => {
});

describe("enrollment tokens", () => {
  test("store only a hash", () => {
    const store = setup();
    const token = createEnrollmentToken(store);
    const rows = store.db.query("SELECT token_hash FROM enrollment_tokens").all() as { token_hash: string }[];
    expect(rows[0]!.token_hash).toBe(sha256Hex(token));
    expect(rows[0]!.token_hash).not.toContain(token);
  });



});

describe("bot avatars", () => {
  test("backfills existing bots with their ID and round-trips updates", () => {
    const db = new Database(":memory:");
    for (let i = 0; i < 5; i++) db.exec(MIGRATIONS[i]!);
    db.exec("PRAGMA user_version = 5");
    db.query(
      `INSERT INTO bots (id, name, instructions, account, model, thread_id, folder, created_at, updated_at)
       VALUES ('old-bot', 'n', '', 'work', 'opus', 't', '/f', 'x', 'x')`,
    ).run();
    migrate(db);
    const store = new Store(db);
    expect(store.getBot("old-bot")!.avatar).toBe("old-bot");
    store.updateBot("old-bot", { avatar: "fresh" });
    expect(store.getBot("old-bot")!.avatar).toBe("fresh");
  });
});

describe("connectors", () => {
  test("upgrades a version 3 database and defaults bot connectors to none", () => {
    const db = new Database(":memory:");
    for (let i = 0; i < 3; i++) db.exec(MIGRATIONS[i]!);
    db.exec("PRAGMA user_version = 3");
    db.query(
      `INSERT INTO bots (id, name, instructions, account, model, thread_id, folder, created_at, updated_at)
       VALUES ('b', 'n', '', 'work', 'opus', 't', '/f', 'x', 'x')`,
    ).run();
    migrate(db);
    expect(new Store(db).getBot("b")).toMatchObject({ connectors: [], mcpServers: [] });
    expect(db.query("SELECT COUNT(*) AS n FROM connections").get()).toEqual({ n: 0 });
  });

  test("round-trips bot connectors and MCP server IDs", () => {
    const store = setup();
    const bot = {
      id: "b1", name: "n", avatar: "seed-1", instructions: "", account: "personal" as const, model: "sonnet", effort: null,
      permissionMode: "auto" as const, cwd: "/w", shareMemory: false, connectors: ["gmail" as const], mcpServers: ["m1"], paused: false,
      threadId: "t", folder: "/f", createdAt: "x", updatedAt: "x",
    };
    store.insertBot(bot);
    expect(store.getBot("b1")).toMatchObject({ connectors: ["gmail"], mcpServers: ["m1"] });
    store.updateBot("b1", { connectors: ["github", "gdrive"] });
    expect(store.getBot("b1")!.connectors).toEqual(["github", "gdrive"]);
    expect(store.getBot("b1")!.mcpServers).toEqual(["m1"]);
  });

  test("saves connections by patch and keeps untouched fields", () => {
    const store = setup();
    expect(store.getConnection("gmail")).toBeNull();
    store.saveConnection("gmail", { status: "connected", tokenEnc: "enc", scopes: ["a"], accountLabel: "me" });
    store.saveConnection("gmail", { confirmSensitive: false });
    expect(store.getConnection("gmail")).toMatchObject({
      status: "connected", tokenEnc: "enc", scopes: ["a"], accountLabel: "me", enabledInChats: true, confirmSensitive: false,
    });
    store.saveConnection("gmail", { tokenEnc: null });
    expect(store.getConnection("gmail")!.tokenEnc).toBeNull();
    expect(store.listConnections().length).toBe(1);
  });

  test("saves and replaces an OAuth client", () => {
    const store = setup();
    store.saveOAuthClient("google", "id1", "enc1");
    store.saveOAuthClient("google", "id2", "enc2");
    expect(store.getOAuthClient("google")).toEqual({ provider: "google", clientId: "id2", secretEnc: "enc2" });
    store.deleteOAuthClient("google");
    expect(store.getOAuthClient("google")).toBeNull();
  });

  test("OAuth states are single use, expire, and purge", () => {
    const store = setup();
    store.insertOAuthState({ state: "s1", connector: "gmail", verifier: "v", expiresAt: 1000 });
    expect(store.consumeOAuthState("s1", 999)).toEqual({ connector: "gmail", verifier: "v", kind: "connector" });
    expect(store.consumeOAuthState("s1", 999)).toBeNull();
    store.insertOAuthState({ state: "s2", connector: "gmail", verifier: "v", expiresAt: 1000 });
    expect(store.consumeOAuthState("s2", 1000)).toBeNull();
    store.insertOAuthState({ state: "s3", connector: "gmail", verifier: "v", expiresAt: 500 });
    store.insertOAuthState({ state: "s4", connector: "gmail", verifier: "v", expiresAt: 5000 });
    store.purgeOAuthStates(1000);
    expect(store.consumeOAuthState("s3", 0)).toBeNull();
    expect(store.consumeOAuthState("s4", 0)).not.toBeNull();
  });
});

describe("conversation deletion", () => {
  test("removes events, uploads, and approvals, and keeps audit and usage history", () => {
    const store = setup();
    store.createConversation({ id: "c2", title: "keep", account: "work", model: "opus" });
    for (const id of ["c1", "c2"]) {
      store.appendEvent(id, { kind: "notice", level: "info", text: "a" });
      store.insertUpload(id, { id: `u-${id}`, name: "n", mime: "text/plain", size: 1, kind: "file", path: "/p" });
      store.insertApproval({ id: `a-${id}`, conversationId: id, toolUseId: "t", tool: "Bash", input: {}, title: "t", status: "pending", createdAt: "x" });
      store.audit(id, "Bash", {}, "allowed");
      store.db.query("INSERT INTO usage (conversation_id, account, model, created_at) VALUES (?, 'work', 'opus', 'x')").run(id);
    }
    store.db.query(
      `INSERT INTO bots (id, name, instructions, account, model, thread_id, folder, created_at, updated_at)
       VALUES ('b', 'n', '', 'work', 'opus', 't', '/f', 'x', 'x')`,
    ).run();
    store.db.query(
      `INSERT INTO routines (id, bot_id, name, prompt, schedule, last_run_conversation_id, created_at)
       VALUES ('r', 'b', 'n', 'p', '{}', 'c1', 'x')`,
    ).run();

    store.deleteConversation("c1");

    const count = (table: string, id: string) =>
      (store.db.query(`SELECT COUNT(*) AS n FROM ${table} WHERE conversation_id = ?`).get(id) as { n: number }).n;
    expect(store.getConversation("c1")).toBeNull();
    expect(count("events", "c1")).toBe(0);
    expect(count("uploads", "c1")).toBe(0);
    expect(count("approvals", "c1")).toBe(0);
    expect(count("audit", "c1")).toBe(1);
    expect(count("usage", "c1")).toBe(1);
    expect(store.db.query("SELECT last_run_conversation_id AS v FROM routines WHERE id = 'r'").get()).toEqual({ v: null });
    // The other conversation is untouched.
    expect(store.getConversation("c2")).not.toBeNull();
    for (const table of ["events", "uploads", "approvals"]) expect(count(table, "c2")).toBe(1);
  });
});

describe("per-chat tool selection", () => {
  test("round-trips lists and null, and reads damaged values as null", () => {
    const store = setup();
    expect(store.getConversation("c1")).toMatchObject({ mcpServers: null, connectors: null });
    store.updateConversation("c1", { mcpServers: ["a", "b"], connectors: ["gmail"] });
    expect(store.getConversation("c1")).toMatchObject({ mcpServers: ["a", "b"], connectors: ["gmail"] });
    store.updateConversation("c1", { mcpServers: [] });
    expect(store.getConversation("c1")!.mcpServers).toEqual([]);
    store.updateConversation("c1", { mcpServers: null, connectors: null });
    expect(store.getConversation("c1")).toMatchObject({ mcpServers: null, connectors: null });
    store.db.query("UPDATE conversations SET mcp_servers = 'nope', connectors = '{}' WHERE id = 'c1'").run();
    expect(store.getConversation("c1")).toMatchObject({ mcpServers: null, connectors: null });
  });

  test("upgrades an older database and leaves existing chats on the defaults", () => {
    const db = new Database(":memory:");
    const before = MIGRATIONS.findIndex((m) => m.includes("ADD COLUMN mcp_servers TEXT;\n  ALTER TABLE conversations ADD COLUMN connectors"));
    expect(before).toBeGreaterThan(0);
    for (let i = 0; i < before; i++) db.exec(MIGRATIONS[i]!);
    db.exec(`PRAGMA user_version = ${before}`);
    db.query("INSERT INTO conversations (id, title, account, model, created_at, updated_at) VALUES ('old', 't', 'work', 'opus', 'x', 'x')").run();
    migrate(db);
    expect(new Store(db).getConversation("old")).toMatchObject({ mcpServers: null, connectors: null });
  });
});
