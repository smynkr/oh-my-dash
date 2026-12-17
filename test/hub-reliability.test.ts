import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findAgyTranscript, parseClaudeTranscript, readAgySummaryDb, scanAgyBackfill } from "../src/backfill.ts";
import { DashDB } from "../src/db.ts";
import { pollAgySessions } from "../src/liveness.ts";
import { extractDecisions } from "../src/decisions.ts";
import type { AskQuestion, NormalizedEvent } from "../src/normalize.ts";

let scratch: string;

beforeEach(() => { scratch = mkdtempSync(join(tmpdir(), "dash-hub-reliability-")); });
afterEach(() => { rmSync(scratch, { recursive: true, force: true }); });

// Holds an exclusive flock on each path from a separate process, the way a live agy session does.
const HOLDER_SCRIPT = [
  "import fcntl, os, sys, time",
  "fds = [os.open(p, os.O_RDWR) for p in sys.argv[1:]]",
  "for fd in fds: fcntl.flock(fd, fcntl.LOCK_EX)",
  "sys.stdout.write('locked\\n')",
  "sys.stdout.flush()",
  "time.sleep(30)",
].join("\n");

async function holdLocks(paths: string[]): Promise<{ stop: () => void }> {
  const holder = Bun.spawn(["python3", "-c", HOLDER_SCRIPT, ...paths], { stdout: "pipe", stderr: "pipe" });
  const reader = holder.stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  if (!new TextDecoder().decode(first.value).includes("locked")) {
    holder.kill();
    throw new Error("synthetic lock holder did not start");
  }
  return { stop: () => holder.kill() };
}

function createAgyRoot(root: string, columns: "full" | "no-not-fully-idle" | "no-parent", rows: Array<{
  id: string; title?: string; nestingDepth?: number; parentId?: string;
}>) {
  mkdirSync(root, { recursive: true });
  const sqlite = new Database(join(root, "conversation_summaries.db"));
  const extra = columns === "full" ? ", status TEXT DEFAULT 'IDLE', not_fully_idle INTEGER DEFAULT 0, parent_conversation_id TEXT DEFAULT ''"
    : columns === "no-parent" ? ", status TEXT DEFAULT 'IDLE', not_fully_idle INTEGER DEFAULT 0"
      : ", status TEXT DEFAULT 'IDLE', parent_conversation_id TEXT DEFAULT ''";
  sqlite.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, last_modified_time TEXT,
    killed INTEGER DEFAULT 0, nesting_depth INTEGER DEFAULT 0${extra}
  );`);
  const stmt = sqlite.query(`INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, last_modified_time, nesting_depth${columns === "no-parent" ? "" : ", parent_conversation_id"})
    VALUES (?, ?, ?, ?, ?${columns === "no-parent" ? "" : ", ?"})`);
  for (const row of rows) {
    const values: SQLQueryBindings[] = [row.id, row.title ?? "Synthetic conversation", JSON.stringify(["file:///work/synthetic-repo"]),
      "2026-11-14 03:27:24.475484+00:00", row.nestingDepth ?? 0];
    if (columns !== "no-parent") values.push(row.parentId ?? "");
    stmt.run(...values);
  }
  sqlite.close();
}

describe("agy liveness: an unreadable summary DB is unknown, not a flat list", () => {
  test("a summary DB missing not_fully_idle returns null, and a complete DB still filters children", async () => {
    const broken = join(scratch, "broken-root");
    createAgyRoot(broken, "no-not-fully-idle", [
      { id: "parent-conv", title: "Parent" },
      { id: "child-conv", title: "Child", nestingDepth: 1, parentId: "parent-conv" },
    ]);
    mkdirSync(join(broken, "presence"));
    writeFileSync(join(broken, "presence", "parent-conv.lock"), "");
    writeFileSync(join(broken, "presence", "child-conv.lock"), "");

    const healthy = join(scratch, "healthy-root");
    createAgyRoot(healthy, "full", [
      { id: "parent-conv", title: "Parent" },
      { id: "child-conv", title: "Child", nestingDepth: 1, parentId: "parent-conv" },
    ]);
    mkdirSync(join(healthy, "presence"));
    writeFileSync(join(healthy, "presence", "parent-conv.lock"), "");
    writeFileSync(join(healthy, "presence", "child-conv.lock"), "");

    const holder = await holdLocks([
      join(broken, "presence", "parent-conv.lock"), join(broken, "presence", "child-conv.lock"),
      join(healthy, "presence", "parent-conv.lock"), join(healthy, "presence", "child-conv.lock"),
    ]);
    try {
      expect(await pollAgySessions({ roots: [broken], host: "synthetic-host" })).toBeNull();
      const live = await pollAgySessions({ roots: [healthy], host: "synthetic-host" });
      expect(live?.map(r => r.sessionId)).toEqual(["parent-conv"]);
    } finally { holder.stop(); }
  });
});

describe("agy probe failures are reported", () => {
  test("a failing probe returns null and calls onError once; no presence roots returns null without calling onError", async () => {
    const root = join(scratch, "probe-root");
    mkdirSync(join(root, "presence"), { recursive: true });

    const errors: unknown[] = [];
    const onError = (error: unknown) => { errors.push(error); };
    expect(await pollAgySessions({ roots: [root], host: "synthetic-host", pythonBin: "/usr/bin/false", onError })).toBeNull();
    expect(errors).toHaveLength(1);

    expect(await pollAgySessions({ roots: [root], host: "synthetic-host", pythonBin: "/synthetic/nonexistent-python3", onError })).toBeNull();
    expect(errors).toHaveLength(2);

    const quiet: unknown[] = [];
    expect(await pollAgySessions({ roots: [join(scratch, "no-presence")], host: "synthetic-host", onError: e => quiet.push(e) })).toBeNull();
    expect(quiet).toHaveLength(0);
  });
});

describe("agy startup backfill reports a failed summary query", () => {
  test("a summary DB missing parent_conversation_id reports the error once and imports nothing from that root", async () => {
    const root = join(scratch, "agy-root");
    createAgyRoot(root, "no-parent", [{ id: "brain-conv", title: "Brain conversation" }]);
    const logDir = join(root, "brain", "brain-conv", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nSynthetic brain prompt\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Synthetic brain response" },
    ].map(r => JSON.stringify(r)).join("\n") + "\n", "utf8");

    // Without the summary rows, a killed or child conversation with a user envelope looks like this root one, so nothing is guessed from transcripts.
    const errors: unknown[] = [];
    const scanned = await scanAgyBackfill(0, [root], error => errors.push(error));
    expect(scanned).toEqual([]);
    expect(errors.length).toBe(1);
    expect(errors[0]).toBeInstanceOf(Error);
  });

  test("a readable summary DB reports nothing and still imports its root conversation", async () => {
    const root = join(scratch, "agy-root-ok");
    createAgyRoot(root, "full", [{ id: "root-conv", title: "Root conversation" }]);
    const logDir = join(root, "brain", "root-conv", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, "transcript.jsonl"), [
      { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>\nSynthetic root prompt\n</USER_REQUEST>" },
      { step_index: 1, type: "PLANNER_RESPONSE", content: "Synthetic root response" },
    ].map(r => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const errors: unknown[] = [];
    const scanned = await scanAgyBackfill(0, [root], error => errors.push(error));
    expect(errors).toEqual([]);
    expect(scanned.map(s => s.sessionId)).toEqual(["root-conv"]);
  });
});

// Leaves the summary DB as Antigravity does once it closes it: WAL mode on disk, no -wal or -shm file beside it.
function makeWalWithoutShm(root: string) {
  const dbPath = join(root, "conversation_summaries.db");
  const writer = new Database(dbPath);
  writer.exec("PRAGMA journal_mode=WAL;");
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  writer.close();
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  // The precondition the fix exists for: a plain read-only connection cannot read this file.
  const plain = new Database(dbPath, { readonly: true });
  try { expect(() => plain.query("SELECT 1").get()).toThrow(); } finally { plain.close(); }
  return dbPath;
}

function writeAgyTranscript(root: string, id: string, prompt: string) {
  const logDir = join(root, "brain", id, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  writeFileSync(join(logDir, "transcript.jsonl"), [
    { step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` },
    { step_index: 1, type: "PLANNER_RESPONSE", content: `Response to ${prompt}` },
  ].map(r => JSON.stringify(r)).join("\n") + "\n", "utf8");
}

describe("an agy summary DB left in WAL mode with no -shm file is still read", () => {
  test("startup backfill imports the root conversation, skips the child, and reports nothing", async () => {
    // Spaces, '#' and '?' in the path must survive the file: URI used for the fallback connection.
    const root = join(scratch, "agy root #1 ?wal");
    createAgyRoot(root, "full", [
      { id: "root-conv", title: "Root conversation" },
      { id: "child-conv", title: "Child", nestingDepth: 1, parentId: "root-conv" },
    ]);
    makeWalWithoutShm(root);
    writeAgyTranscript(root, "root-conv", "Synthetic root prompt");
    writeAgyTranscript(root, "child-conv", "Synthetic child prompt");

    const errors: unknown[] = [];
    const scanned = await scanAgyBackfill(0, [root], error => errors.push(error));
    expect(errors).toEqual([]);
    expect(scanned.map(s => s.sessionId)).toEqual(["root-conv"]);
    expect(scanned[0]?.title).toBe("Root conversation");
  });

  test("a transcript lookup takes its title and folder from the summary row", async () => {
    const root = join(scratch, "agy-lookup");
    createAgyRoot(root, "full", [{ id: "root-conv", title: "Looked-up conversation" }]);
    makeWalWithoutShm(root);
    writeAgyTranscript(root, "root-conv", "Synthetic lookup prompt");

    const found = await findAgyTranscript("root-conv", [root]);
    expect(found?.title).toBe("Looked-up conversation");
    expect(found?.cwd).toBe("/work/synthetic-repo");
  });

  test("liveness lists the held root conversation, not its child, and reports nothing", async () => {
    const root = join(scratch, "agy-live");
    createAgyRoot(root, "full", [
      { id: "parent-conv", title: "Parent" },
      { id: "child-conv", title: "Child", nestingDepth: 1, parentId: "parent-conv" },
    ]);
    makeWalWithoutShm(root);
    mkdirSync(join(root, "presence"));
    writeFileSync(join(root, "presence", "parent-conv.lock"), "");
    writeFileSync(join(root, "presence", "child-conv.lock"), "");

    const errors: unknown[] = [];
    const holder = await holdLocks([join(root, "presence", "parent-conv.lock"), join(root, "presence", "child-conv.lock")]);
    try {
      const live = await pollAgySessions({ roots: [root], host: "synthetic-host", onError: e => errors.push(e) });
      expect(errors).toEqual([]);
      expect(live?.map(r => r.sessionId)).toEqual(["parent-conv"]);
    } finally { holder.stop(); }
  });

  test("an error other than a missing -shm is still reported", async () => {
    const root = join(scratch, "agy-wal-broken");
    createAgyRoot(root, "no-parent", [{ id: "brain-conv", title: "Brain conversation" }]);
    makeWalWithoutShm(root);
    writeAgyTranscript(root, "brain-conv", "Synthetic brain prompt");

    const errors: unknown[] = [];
    expect(await scanAgyBackfill(0, [root], error => errors.push(error))).toEqual([]);
    expect(errors).toHaveLength(1);
  });

  test("a -wal that still holds rows is never skipped: the read fails or sees them, never stale data", () => {
    // A writer's committed rows sit only in the -wal; the copy has no -shm and its folder is read-only, so a
    // read-only connection cannot build one and fails with SQLITE_CANTOPEN.
    const source = join(scratch, "wal-source.db");
    const writer = new Database(source);
    writer.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE t(x); PRAGMA wal_checkpoint(TRUNCATE);");
    writer.exec("INSERT INTO t VALUES (1),(2),(3);");
    const dir = join(scratch, "agy-wal-frames");
    mkdirSync(dir);
    const dbPath = join(dir, "conversation_summaries.db");
    copyFileSync(source, dbPath);
    copyFileSync(`${source}-wal`, `${dbPath}-wal`);
    writer.close();
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
    chmodSync(dir, 0o555);
    let rows: number | undefined, code: unknown;
    try {
      rows = readAgySummaryDb(dbPath, db => (db.query("SELECT count(*) AS c FROM t").get() as { c: number }).c);
    } catch (error) { code = (error as { code?: unknown }).code; }
    finally { chmodSync(dir, 0o755); }
    // Root can create the -shm despite the mode and reads all three rows; anyone else gets the original error.
    if (process.getuid?.() === 0) expect(rows).toBe(3);
    else { expect(rows).toBeUndefined(); expect(code).toBe("SQLITE_CANTOPEN"); }
  });
});

describe("a transcript whose newest line exceeds the initial tail", () => {
  test("a Claude transcript with a ~5.5 MB final assistant line still yields its response", () => {
    const dir = mkdtempSync(join(scratch, "claude-"));
    const path = join(dir, "large-final-line.jsonl");
    const line = (entry: unknown) => `${JSON.stringify(entry)}\n`;
    const stamp = new Date(2026, 0, 1, 0, 0, 1).toISOString();
    const big = `synthetic-large-response ${"y".repeat(Math.round(5.5 * 1024 * 1024))}`;
    try {
      writeFileSync(path, [
        line({ type: "progress", entrypoint: "cli" }),
        line({ type: "user", sessionId: "synthetic-claude", cwd: "/synthetic/project", timestamp: stamp, message: { content: "synthetic prompt" } }),
        line({ type: "assistant", sessionId: "synthetic-claude", timestamp: stamp, message: { id: "big", content: [{ type: "text", text: big }] } }),
      ].join(""));
      expect(statSync(path).size).toBeLessThan(8 * 1024 * 1024);

      const result = parseClaudeTranscript(path);
      expect(result).not.toBeNull();
      expect(result?.responses).toHaveLength(1);
      expect(result?.responses[0]?.text.length).toBe(big.length);
      expect(result?.responses[0]?.text.startsWith("synthetic-large-response")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("registerQuestion is atomic", () => {
  const key = "synthetic-host|claude|synthetic-session";
  const questions: AskQuestion[] = [{ id: "Which route?", question: "Which route?", options: [{ label: "Keep" }, { label: "Replace" }] }];
  const questionEvent = (ts: number): NormalizedEvent => ({
    host: "synthetic-host", harness: "claude", sessionId: "synthetic-session", kind: "question", ts, interactive: true,
    toolUseId: "toolu_synthetic", questionData: questions,
  });

  test("a failing question_invocations INSERT leaves the session unchanged, and a later registration works", () => {
    const db = new DashDB(":memory:");
    try {
      db.applyEvent({ host: "synthetic-host", harness: "claude", sessionId: "synthetic-session", kind: "prompt", ts: 1, interactive: true, text: "synthetic" });
      const before = db.getSession(key);
      expect(before).toBeDefined();

      db.sqlite.exec("CREATE TRIGGER synthetic_fail_question BEFORE INSERT ON question_invocations BEGIN SELECT RAISE(ABORT, 'synthetic insert failure'); END;");
      expect(() => db.registerQuestion(questionEvent(2), "synthetic-question-one", "toolu_synthetic", questions, 2, 60_000))
        .toThrow("synthetic insert failure");
      expect(db.getSession(key)).toEqual(before);
      expect(db.getQuestionInvocation("synthetic-question-one")).toBeUndefined();

      db.sqlite.exec("DROP TRIGGER synthetic_fail_question");
      const registered = db.registerQuestion(questionEvent(3), "synthetic-question-one", "toolu_synthetic", questions, 3, 60_000);
      expect(registered).toMatchObject({ ok: true, replaced: [] });
      expect(db.getSession(key)).toMatchObject({ status: "needs_input", pendingQuestionId: "synthetic-question-one" });
      expect(db.getQuestionInvocation("synthetic-question-one")).toMatchObject({ state: "pending" });
    } finally { db.close(); }
  });
});

describe("decisions: more than 26 prose alternatives", () => {
  test("a 28-alternative prose decision is dropped while the two valid decisions around it survive", () => {
    const items = Array.from({ length: 28 }, (_, i) => `alpha${i + 1}`);
    const prose = `**Pick one:** ${items.slice(0, -1).join(", ")}, or ${items.at(-1)}? I'd go with alpha1.`;
    const valid = "Which DB?\nA) Postgres\nB) SQLite\n\nWhich cache?\nA) Redis\nB) Memcached";
    const { decisions } = extractDecisions(`${prose}\n\n${valid}`);
    expect(decisions.map(d => d.title)).toEqual(["Which DB?", "Which cache?"]);
    expect(decisions.map(d => d.options.map(o => o.label))).toEqual([["Postgres", "SQLite"], ["Redis", "Memcached"]]);
  });
});
