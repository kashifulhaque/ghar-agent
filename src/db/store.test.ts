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

  test("rejects events for an unknown conversation", () => {
    expect(() => setup().appendEvent("nope", { kind: "notice", level: "info", text: "x" })).toThrow();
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

  test("small input is stored unchanged", () => {
    const store = setup();
    store.audit("c1", "Bash", { command: "ls" }, "allowed:once");
    expect(JSON.parse(store.listAudit("c1")[0]!.input)).toEqual({ command: "ls" });
  });
});

describe("migrations", () => {
  test("sets user_version", () => {
    const db = openDb(":memory:");
    expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(MIGRATIONS.length);
  });
});

describe("enrollment tokens", () => {
  test("store only a hash", () => {
    const store = setup();
    const token = createEnrollmentToken(store);
    const rows = store.db.query("SELECT token_hash FROM enrollment_tokens").all() as { token_hash: string }[];
    expect(rows[0]!.token_hash).toBe(sha256Hex(token));
    expect(rows[0]!.token_hash).not.toContain(token);
  });

  test("work once", () => {
    const store = setup();
    const now = Date.now();
    const token = createEnrollmentToken(store, now);
    const hash = sha256Hex(token);
    expect(store.hasOpenEnrollmentToken(now)).toBe(true);
    expect(store.consumeEnrollmentToken(hash, now)).toBe(true);
    expect(store.consumeEnrollmentToken(hash, now)).toBe(false);
    expect(store.enrollmentTokenValid(hash, now)).toBe(false);
    expect(store.hasOpenEnrollmentToken(now)).toBe(false);
  });

  test("expire after 10 minutes", () => {
    const store = setup();
    const now = Date.now();
    const hash = sha256Hex(createEnrollmentToken(store, now));
    expect(store.enrollmentTokenValid(hash, now + 9 * 60_000)).toBe(true);
    expect(store.consumeEnrollmentToken(hash, now + 11 * 60_000)).toBe(false);
  });

  test("reject unknown tokens", () => {
    const store = setup();
    expect(store.consumeEnrollmentToken(sha256Hex("unknown"), Date.now())).toBe(false);
  });
});
