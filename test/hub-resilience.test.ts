import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashServer, type ServerOptions } from "../src/server.ts";
import { localHost } from "../src/normalize.ts";
import { SseReader } from "./sse.ts";

type App = ReturnType<typeof createDashServer>;
type Health = {
  ok: boolean; sessions?: number; rejected: number; malformed: number; ingestFailed: number;
  errors: Record<string, { count: number; lastAgoSec: number }>;
};
const envNames = ["DASH_TAILNET_PORT", "DASH_ALLOWED_HOSTS", "DASH_ALLOWED_PEERS", "DASH_TG_TOPICS", "DASH_TELEGRAM",
  "DASH_TELEGRAM_API_BASE", "DASH_REPLIES", "DASH_JUDGE", "DASH_CODEX", "DASH_CODEX_BIN", "DASH_CODEX_IDENTITIES", "DASH_HOST",
  "DASH_SNAPSHOT_HOURS", "DASH_SNAPSHOT_KEEP"];
let app: App;
let base = "";
let dir = "";
let clock = 1_000_000;
let blocker: Database | undefined;
let originalEnv: Record<string, string | undefined>;

function start(options: ServerOptions = {}) {
  app = createDashServer({ port: 0, dataPath: join(dir, "dash.sqlite"), backfill: false, liveness: false,
    now: () => clock, pollClaude: async () => [], pollOmp: async () => null, ...options });
  base = `http://127.0.0.1:${app.server.port}`;
}

beforeEach(() => {
  originalEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  for (const name of envNames) process.env[name] = "";
  process.env.DASH_CODEX = "1";
  clock = 1_000_000;
  dir = mkdtempSync(join(tmpdir(), "dash-resilience-"));
  start();
});

afterEach(() => {
  try { blocker?.close(); } catch { /* already released */ }
  blocker = undefined;
  app.close();
  rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

// Another process holding the database's write lock: the hub's own writes wait out its busy timeout, then fail.
function holdWriteLock() {
  blocker = new Database(join(dir, "dash.sqlite"));
  blocker.exec("PRAGMA busy_timeout=2000");
  blocker.exec("BEGIN IMMEDIATE");
  return () => { blocker!.exec("ROLLBACK"); blocker!.close(); blocker = undefined; };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}${path}`, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const health = async () => (await fetch(`${base}/healthz`)).json() as Promise<Health>;
const ompEvent = (sessionId: string, kind: string) =>
  post("/ingest/omp", { host: localHost(), harness: "omp", sessionId, kind, interactive: true });

test("an event the database cannot store is refused, then applied once when the sender retries", async () => {
  const host = localHost(), sessionId = "codex_retry", key = `${host}|codex|${sessionId}`, eventId = "b".repeat(64);
  const send = () => post("/ingest/codex", { host, harness: "codex", sessionId, kind: "response", ts: clock,
    interactive: true, prompt: "synthetic prompt", text: "synthetic answer" },
  { "X-Dash-Host": host, "X-Dash-Event-Id": eventId });

  const release = holdWriteLock();
  const refused = await send();
  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({ error: "unavailable" });
  expect(app.db.getSession(key)).toBeNull();
  expect(app.ingestFailedCount).toBe(1);
  expect(app.malformedCount).toBe(0);
  expect(await health()).toMatchObject({ ok: true, malformed: 0, ingestFailed: 1,
    errors: { "ingest store:SQLiteError:SQLITE_BUSY": { count: 1 } } });

  release();
  expect((await send()).status).toBe(200);
  expect((await send()).status).toBe(200);
  expect(app.db.getSession(key)).toMatchObject({ status: "your_turn", turnSeq: 1 });
  expect(app.db.sqlite.query("SELECT COUNT(*) AS n FROM events WHERE session_key=? AND event_id=?").get(key, eventId))
    .toEqual({ n: 1 });
  expect(app.db.sqlite.query("SELECT COUNT(*) AS n FROM responses WHERE session_key=?").get(key)).toEqual({ n: 1 });
  expect(app.ingestFailedCount).toBe(1);
});

test("a storage failure is counted apart from malformed posts, and a liveness post is still acknowledged", async () => {
  const claudeHeaders = { "X-Dash-Host": "synthetic-host", "X-Dash-Entrypoint": "cli", "X-Dash-Attended": "1" };
  const release = holdWriteLock();
  const event = await post("/ingest/claude", { hook_event_name: "UserPromptSubmit", session_id: "claude_locked",
    cwd: "/synthetic/project", prompt: "synthetic prompt" }, claudeHeaders);
  expect(event.status).toBe(503);
  // Liveness is sent again on its own schedule, so its senders keep getting the plain acknowledgement.
  const beat = await post("/ingest/liveness/omp", { sessionId: "omp_locked" }, { "X-Dash-Host": localHost() });
  expect(beat.status).toBe(200);
  release();

  expect((await post("/ingest/claude", "{not json", claudeHeaders)).status).toBe(200);
  expect(app.ingestFailedCount).toBe(2);
  expect(app.malformedCount).toBe(1);
  expect(app.db.countSessions()).toBe(0);
  expect((await health()).errors).toEqual({ "ingest store:SQLiteError:SQLITE_BUSY": { count: 2, lastAgoSec: 0 } });
});

test("a liveness pass that cannot write reports it and completes, and the next pass does the work", async () => {
  const key = `${localHost()}|omp|omp_gone`;
  expect((await ompEvent("omp_gone", "session_start")).status).toBe(200);
  clock += 121_000;

  const release = holdWriteLock();
  await expect(app.runLiveness()).resolves.toBeUndefined();
  expect(app.db.getSession(key)).toMatchObject({ status: "your_turn" });
  expect((await health()).errors).toMatchObject({
    "claude liveness:SQLiteError:SQLITE_BUSY": { count: 1 },
    "omp sweep:SQLiteError:SQLITE_BUSY": { count: 1 },
  });

  release();
  await app.runLiveness();
  expect(app.db.getSession(key)).toMatchObject({ stale: true, status: "ended", alive: false });
});

test("a failing Claude sweep does not stop the OMP sweep in the same pass", async () => {
  const key = `${localHost()}|omp|omp_gone`;
  await ompEvent("omp_gone", "session_start");
  clock += 121_000;
  app.db.sweepDeadClaude = () => { throw new Error("synthetic sweep failure"); };

  await expect(app.runLiveness()).resolves.toBeUndefined();
  expect(app.db.getSession(key)).toMatchObject({ stale: true, status: "ended", alive: false });
  // Marking Claude liveness runs the same sweep, so that step reports the failure as well.
  expect((await health()).errors).toEqual({
    "claude liveness:Error:unknown": { count: 1, lastAgoSec: 0 },
    "claude sweep:Error:unknown": { count: 1, lastAgoSec: 0 },
  });
});

test("a repeated failure is counted, with a log line on its first occurrence and at each doubling", async () => {
  app.close();
  // The shape execFile gives a probe killed on timeout: no exit code, only the signal that ended it.
  start({ pollClaude: async () => { throw Object.assign(new Error("Command failed"), { code: null, signal: "SIGTERM", killed: true }); } });
  const lines: string[] = [];
  const oldError = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  clock = Date.UTC(2026, 0, 1, 3);
  try {
    for (let pass = 0; pass < 5; pass++) { if (pass) clock += 15_000; await app.runLiveness(); }
  } finally { console.error = oldError; }

  // Each line carries the collector's UTC time, so the log alone says when a failure happened.
  expect(lines).toEqual([
    "2026-01-01T03:00:00.000Z dash claude liveness: Error:timeout",
    "2026-01-01T03:00:15.000Z dash claude liveness: Error:timeout (x2)",
    "2026-01-01T03:00:45.000Z dash claude liveness: Error:timeout (x4)",
  ]);
  clock += 7_000;
  expect((await health()).errors).toEqual({ "claude liveness:Error:timeout": { count: 5, lastAgoSec: 7 } });
});

// Shapes measured from Bun's execFile: the Claude CLI traps SIGTERM and exits 143, an output overflow is a
// RangeError with its own code, and a probe that fails on its own reports its exit code.
test("a probe killed on timeout is labelled timeout whatever it exits with; other failures keep their code", async () => {
  const failures = [
    Object.assign(new Error("Command failed"), { code: 143, signal: null, killed: true }),
    Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
    Object.assign(new Error("Command failed"), { code: 3, signal: null, killed: false }),
  ];
  app.close();
  start({ pollClaude: async () => { throw failures.shift(); } });
  const oldError = console.error;
  console.error = () => {};
  try {
    for (let pass = 0; pass < 3; pass++) await app.runLiveness();
  } finally { console.error = oldError; }

  expect((await health()).errors).toEqual({
    "claude liveness:Error:timeout": { count: 1, lastAgoSec: 0 },
    "claude liveness:RangeError:ERR_CHILD_PROCESS_STDIO_MAXBUFFER": { count: 1, lastAgoSec: 0 },
    "claude liveness:Error:3": { count: 1, lastAgoSec: 0 },
  });
});

test("an event is still broadcast when recording its source report fails", async () => {
  const key = `${localHost()}|omp|omp_live`;
  const stream = new SseReader((await fetch(`${base}/api/stream`)).body!.getReader());
  try {
    await stream.nextFrame();
    app.db.recordSourceReport = () => { throw new Error("synthetic bookkeeping failure"); };
    expect((await ompEvent("omp_live", "session_start")).status).toBe(200);
    expect(await stream.nextEvent("session")).toMatchObject({ key, status: "your_turn" });
    expect(app.malformedCount).toBe(0);
    expect(app.ingestFailedCount).toBe(0);
    expect((await health()).errors).toEqual({ "source report:Error:unknown": { count: 1, lastAgoSec: 0 } });
  } finally { await stream.close(); }
});

test("a heartbeat that brings a session back is still broadcast when recording its source report fails", async () => {
  const key = `${localHost()}|omp|omp_back`;
  const beat = () => post("/ingest/liveness/omp", { sessionId: "omp_back" }, { "X-Dash-Host": localHost() });
  await ompEvent("omp_back", "session_start");
  // More than two minutes without a heartbeat: the sweep hides the session until its terminal reports again.
  clock += 121_000;
  await app.runLiveness();
  expect(app.db.getSession(key)).toMatchObject({ alive: false });
  const stream = new SseReader((await fetch(`${base}/api/stream`)).body!.getReader());
  try {
    await stream.nextFrame();
    app.db.recordSourceReport = () => { throw new Error("synthetic bookkeeping failure"); };
    expect((await beat()).status).toBe(200);
    expect(await stream.nextEvent("session")).toMatchObject({ key, alive: true });
    expect(app.malformedCount).toBe(0);
    expect(app.ingestFailedCount).toBe(0);
    expect((await health()).errors).toEqual({ "source report:Error:unknown": { count: 1, lastAgoSec: 0 } });
  } finally { await stream.close(); }
});

test("a repeated identical report of an ended session is not broadcast again", async () => {
  const key = `${localHost()}|omp|omp_ended`;
  const stream = new SseReader((await fetch(`${base}/api/stream`)).body!.getReader());
  try {
    await stream.nextFrame();
    await ompEvent("omp_ended", "session_start");
    expect(await stream.nextEvent("session")).toMatchObject({ key, status: "your_turn" });
    await ompEvent("omp_ended", "session_end");
    expect(await stream.nextEvent("session")).toMatchObject({ key, status: "ended" });
    // One pending read serves the quiet check: a second read would consume a later frame.
    const next = stream.nextEvent("session");
    expect(await ompEvent("omp_ended", "session_end")).toMatchObject({ status: 200 });
    const second = await Promise.race([next.then(() => "event"), new Promise<string>(resolve => setTimeout(() => resolve("quiet"), 250))]);
    expect(second).toBe("quiet");
    expect(app.db.getSession(key)).toMatchObject({ status: "ended" });
  } finally { await stream.close(); }
});

test("a route that throws answers with a plain status, counts the failure and sends no error detail", async () => {
  const quiet = console.error;
  console.error = () => {};
  try {
    app.db.currentSessions = () => { throw new Error("synthetic route failure /synthetic/source/path"); };
    const failed = await fetch(`${base}/api/sessions`);
    expect(failed.status).toBe(500);
    expect(failed.headers.get("content-type")).toContain("application/json");
    const failedBody = await failed.text();
    expect(JSON.parse(failedBody)).toEqual({ error: "internal error" });
    expect(failedBody).not.toContain("synthetic");

    app.db.currentSessions = () => { throw Object.assign(new Error("synthetic disk full"), { name: "SQLiteError", code: "SQLITE_FULL" }); };
    const full = await fetch(`${base}/api/sessions`);
    expect(full.status).toBe(503);
    expect(await full.json()).toEqual({ error: "unavailable" });

    expect((await health()).errors).toEqual({
      "request:Error:unknown": { count: 1, lastAgoSec: 0 },
      "request:SQLiteError:SQLITE_FULL": { count: 1, lastAgoSec: 0 },
    });
  } finally { console.error = quiet; }
});

test("health answers with its counters when the database cannot be read", async () => {
  await post("/ingest/claude", "{not json", { "X-Dash-Host": "synthetic-host" });
  app.db.countSessions = () => { throw new Error("synthetic read failure"); };

  const response = await fetch(`${base}/healthz`);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ ok: false, rejected: 0, malformed: 1, ingestFailed: 0, uptimeSec: 0,
    usage: { requests: 0, stored: 0, refused: 0, invalid: 0, failed: 0, records: 0, repeats: 0, skipped: 0, pruned: 0, lastAt: null },
    errors: { "health:Error:unknown": { count: 1, lastAgoSec: 0 } } });
});

test("healthz reports the scheduled snapshot, and the first sweep writes one", async () => {
  expect(await health()).toMatchObject({ snapshot: { enabled: true, count: 0, last: null } });
  clock = Date.UTC(2026, 0, 1, 3);
  await app.runLiveness();
  expect(await health()).toMatchObject({ snapshot: { enabled: true, count: 1, last: "2026-01-01T03:00:00.000Z" } });
  expect(readdirSync(join(dir, "snapshots"))).toEqual(["dash-20260101T030000Z.sqlite"]);
});

test("DASH_SNAPSHOT_HOURS=0 disables the snapshot: health says so and no directory is created", async () => {
  process.env.DASH_SNAPSHOT_HOURS = "0";
  app.close();
  start();
  clock = Date.UTC(2026, 0, 1, 3);
  await app.runLiveness();
  expect(await health()).toMatchObject({ snapshot: { enabled: false, count: 0, last: null } });
  expect(existsSync(join(dir, "snapshots"))).toBe(false);
});
