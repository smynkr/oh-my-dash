import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSnapshotter, snapshotSettings } from "../src/snapshot.ts";

const HOUR = 3_600_000;
const MINUTE = 60_000;
let dir = "";
let dbPath = "";
let clock = 0;
let source: Database;
let reports: [string, unknown][] = [];

const snapDir = (base = dir) => join(base, "snapshots");
const names = (base = dir) => (existsSync(snapDir(base)) ? readdirSync(snapDir(base)).sort() : []);
const areas = () => reports.map(([area]) => area);
function start(options: Partial<Parameters<typeof createSnapshotter>[0]> = {}, sqlite: Database = source, path = dbPath) {
  return createSnapshotter({ sqlite, dbPath: path, now: () => clock, hours: 24, keep: 7,
    report: (area, error) => { reports.push([area, error]); }, ...options });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dash-snapshot-"));
  dbPath = join(dir, "dash.sqlite");
  clock = Date.UTC(2026, 0, 1, 3);
  reports = [];
  // WAL mode, so the rows below are still in the -wal file when the snapshot is taken.
  source = new Database(dbPath);
  source.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(id INTEGER PRIMARY KEY, text TEXT)");
  source.exec("INSERT INTO messages(text) VALUES ('first'), ('second')");
});

afterEach(() => {
  source.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the first sweep writes one verified snapshot named for the clock, private, with the rows written before it", () => {
  const snap = start();
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260101T030000Z.sqlite"]);
  const file = join(snapDir(), "dash-20260101T030000Z.sqlite");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(snapDir()).mode & 0o777).toBe(0o700);
  const copy = new Database(file, { readonly: true });
  try { expect(copy.query("SELECT text FROM messages ORDER BY id").all()).toEqual([{ text: "first" }, { text: "second" }]); }
  finally { copy.close(); }
  expect(snap.status()).toEqual({ enabled: true, last: "2026-01-01T03:00:00.000Z", count: 1 });
  expect(reports).toEqual([]);
});

test("a sweep before the interval writes nothing, and one after it writes the next snapshot", () => {
  const snap = start();
  snap.maybeRun();
  clock += 23 * HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260101T030000Z.sqlite"]);
  clock += HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260101T030000Z.sqlite", "dash-20260102T030000Z.sqlite"]);
  expect(snap.status().count).toBe(2);
});

test("a restarted hub sees the recent snapshot on disk and writes nothing", () => {
  start().maybeRun();
  clock += 2 * HOUR;
  const restarted = start();
  expect(restarted.status()).toEqual({ enabled: true, last: "2026-01-01T03:00:00.000Z", count: 1 });
  restarted.maybeRun();
  expect(names()).toEqual(["dash-20260101T030000Z.sqlite"]);
});

test("retention keeps the newest snapshots and never touches other files in the directory", () => {
  const snap = start({ keep: 2 });
  snap.maybeRun();
  writeFileSync(join(snapDir(), "notes.txt"), "keep me");
  writeFileSync(join(snapDir(), "dash-old.sqlite"), "keep me too");
  clock += 24 * HOUR;
  snap.maybeRun();
  clock += 24 * HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260102T030000Z.sqlite", "dash-20260103T030000Z.sqlite", "dash-old.sqlite", "notes.txt"]);
  expect(readFileSync(join(snapDir(), "notes.txt"), "utf8")).toBe("keep me");
  expect(readFileSync(join(snapDir(), "dash-old.sqlite"), "utf8")).toBe("keep me too");
  expect(snap.status().count).toBe(2);
});

test("leftover temporary files stamped more than an hour away are removed, while nearer ones and other dotfiles stay", () => {
  mkdirSync(snapDir());
  writeFileSync(join(snapDir(), ".dash-20251231T230000Z.sqlite.tmp"), "stale");
  writeFileSync(join(snapDir(), ".dash-20260101T023000Z.sqlite.tmp"), "fresh");
  // Left while the clock was wrong: one far in the future goes, one within the hour stays.
  writeFileSync(join(snapDir(), ".dash-20270101T000000Z.sqlite.tmp"), "future");
  writeFileSync(join(snapDir(), ".dash-20260101T033000Z.sqlite.tmp"), "near future");
  writeFileSync(join(snapDir(), ".dash-20261301T000000Z.sqlite.tmp"), "impossible date");
  writeFileSync(join(snapDir(), ".other.tmp"), "not ours");
  start().maybeRun();
  expect(names()).toEqual([".dash-20260101T023000Z.sqlite.tmp", ".dash-20260101T033000Z.sqlite.tmp", ".dash-20261301T000000Z.sqlite.tmp",
    ".other.tmp", "dash-20260101T030000Z.sqlite"]);
});

test("stale temporary files that cannot be deleted are reported once, and the other stale ones are still removed", () => {
  // Directories with a temporary file's name: deleting one as a file fails. They hold the oldest and the newest stamp,
  // so one of them is reached before the file whichever end the directory listing starts from.
  mkdirSync(join(snapDir(), ".dash-20251231T210000Z.sqlite.tmp", "inside"), { recursive: true });
  writeFileSync(join(snapDir(), ".dash-20251231T220000Z.sqlite.tmp"), "stale");
  mkdirSync(join(snapDir(), ".dash-20251231T230000Z.sqlite.tmp", "inside"), { recursive: true });
  start().maybeRun();
  expect(names()).toEqual([".dash-20251231T210000Z.sqlite.tmp", ".dash-20251231T230000Z.sqlite.tmp", "dash-20260101T030000Z.sqlite"]);
  expect(areas()).toEqual(["snapshot"]);
});

test("a reporter that throws does not escape a sweep, and the failed snapshot still waits for the retry delay", () => {
  writeFileSync(snapDir(), "not a directory");
  let calls = 0;
  const snap = start({ report: () => { calls++; throw new Error("reporter down"); } });
  expect(() => snap.maybeRun()).not.toThrow();
  expect(calls).toBe(1);
  clock += MINUTE;
  expect(() => snap.maybeRun()).not.toThrow();
  expect(calls).toBe(1);
  clock += 9 * MINUTE;
  expect(() => snap.maybeRun()).not.toThrow();
  expect(calls).toBe(2);
});

test("hours 0 or an in-memory database disables the feature and creates nothing", () => {
  const off = start({ hours: 0 });
  off.maybeRun();
  clock += 100 * HOUR;
  off.maybeRun();
  expect(off.status()).toEqual({ enabled: false, last: null, count: 0 });
  expect(existsSync(snapDir())).toBe(false);
  const memory = start({}, source, ":memory:");
  memory.maybeRun();
  expect(memory.status()).toEqual({ enabled: false, last: null, count: 0 });
  expect(existsSync(snapDir())).toBe(false);
});

test("with snapshots turned off, health still reports the snapshots on disk, and none is added or removed", () => {
  start().maybeRun();
  clock += 100 * HOUR;
  const off = start({ hours: 0 });
  off.maybeRun();
  expect(off.status()).toEqual({ enabled: false, last: "2026-01-01T03:00:00.000Z", count: 1 });
  expect(names()).toEqual(["dash-20260101T030000Z.sqlite"]);
});

test("a file named like a snapshot with an impossible date is never counted, used for the schedule or deleted", () => {
  mkdirSync(snapDir());
  // Month 99 parses to nothing. 31 February parses to 3 March, a real time that is not the one in the name.
  const impossible = ["dash-20260231T120000Z.sqlite", "dash-99999999T999999Z.sqlite"];
  for (const name of impossible) writeFileSync(join(snapDir(), name), "not a snapshot");
  const snap = start({ keep: 1 });
  expect(snap.status()).toEqual({ enabled: true, last: null, count: 0 });
  snap.maybeRun();
  clock += 24 * HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260102T030000Z.sqlite", ...impossible]);
  expect(snap.status()).toEqual({ enabled: true, last: "2026-01-02T03:00:00.000Z", count: 1 });
  for (const name of impossible) expect(readFileSync(join(snapDir(), name), "utf8")).toBe("not a snapshot");
  expect(reports).toEqual([]);
});

test("the copy is owner-only from the moment SQLite creates it, and the process umask is put back", () => {
  const before = process.umask();
  // Stands in for the database: runs the real statement, then looks at the file before the snapshotter touches it.
  let created = -1;
  const watched = {
    query: (sql: string) => ({ run: (path: string) => { source.query(sql).run(path); created = statSync(path).mode & 0o777; } }),
    exec: (sql: string) => source.exec(sql),
  } as unknown as Database;
  start({}, watched).maybeRun();
  expect(created).toBe(0o600);
  expect(process.umask()).toBe(before);
  expect(names()).toEqual(["dash-20260101T030000Z.sqlite"]);
  expect(reports).toEqual([]);
  // A copy that fails also leaves the umask as it was.
  const failing = {
    query: () => ({ run: () => { throw new Error("synthetic copy failure"); } }),
    exec: (sql: string) => source.exec(sql),
  } as unknown as Database;
  clock += 24 * HOUR;
  start({}, failing).maybeRun();
  expect(areas()).toEqual(["snapshot"]);
  expect(process.umask()).toBe(before);
});

test("an old snapshot that cannot be deleted is reported and still counted, and the other old ones are deleted", () => {
  // A directory with a snapshot name: deleting it as a file fails.
  mkdirSync(join(snapDir(), "dash-20250101T000000Z.sqlite", "inside"), { recursive: true });
  writeFileSync(join(snapDir(), "dash-20250102T000000Z.sqlite"), "old");
  const snap = start({ keep: 1 });
  snap.maybeRun();
  expect(areas()).toEqual(["snapshot"]);
  expect(names()).toEqual(["dash-20250101T000000Z.sqlite", "dash-20260101T030000Z.sqlite"]);
  expect(snap.status()).toEqual({ enabled: true, last: "2026-01-01T03:00:00.000Z", count: 2 });
});

test("the snapshot just written is kept when files stamped in the future hold every kept place", () => {
  mkdirSync(snapDir());
  const future = ["dash-20990101T000000Z.sqlite", "dash-20990102T000000Z.sqlite"];
  for (const name of future) writeFileSync(join(snapDir(), name), "taken while the clock was wrong");
  const snap = start({ keep: 2 });
  snap.maybeRun();
  clock += 24 * HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260102T030000Z.sqlite", ...future]);
  clock += 24 * HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260103T030000Z.sqlite", ...future]);
  expect(snap.status().count).toBe(3);
  expect(reports).toEqual([]);
});

test("a snapshot stamped in the future delays the next one by one interval at most", () => {
  mkdirSync(snapDir());
  writeFileSync(join(snapDir(), "dash-20990101T000000Z.sqlite"), "taken while the clock was wrong");
  const snap = start();
  snap.maybeRun();
  clock += 23 * HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20990101T000000Z.sqlite"]);
  clock += HOUR;
  snap.maybeRun();
  expect(names()).toEqual(["dash-20260102T030000Z.sqlite", "dash-20990101T000000Z.sqlite"]);
  expect(reports).toEqual([]);
});

test("a snapshots path that is a regular file is reported once, retried only after the delay, and recovers", () => {
  writeFileSync(snapDir(), "not a directory");
  const snap = start();
  expect(() => snap.maybeRun()).not.toThrow();
  expect(areas()).toEqual(["snapshot"]);
  clock += MINUTE;
  snap.maybeRun();
  expect(areas()).toEqual(["snapshot"]);
  clock += 9 * MINUTE;
  snap.maybeRun();
  expect(areas()).toEqual(["snapshot", "snapshot"]);
  expect(readFileSync(snapDir(), "utf8")).toBe("not a directory");
  expect(snap.status()).toEqual({ enabled: true, last: null, count: 0 });
  rmSync(snapDir());
  clock += 10 * MINUTE;
  snap.maybeRun();
  expect(areas()).toEqual(["snapshot", "snapshot"]);
  expect(names()).toEqual(["dash-20260101T032000Z.sqlite"]);
});

test("a snapshot whose final rename fails is reported with no temporary file left behind", () => {
  const snap = start();
  const blocked = join(snapDir(), "dash-20260101T030000Z.sqlite");
  mkdirSync(blocked, { recursive: true });
  snap.maybeRun();
  expect(areas()).toEqual(["snapshot"]);
  expect((reports[0][1] as NodeJS.ErrnoException).code).toBe("EISDIR");
  expect(readdirSync(snapDir())).toEqual(["dash-20260101T030000Z.sqlite"]);
  expect(statSync(blocked).isDirectory()).toBe(true);
});

test("a copy that fails its check is never kept: the error is reported, older snapshots stay, and the retry waits ten minutes", () => {
  start().maybeRun();
  const healthy = "dash-20260101T030000Z.sqlite";
  expect(names()).toEqual([healthy]);
  // Two copies as a failing disk could leave them. In the first, one byte of a row differs, so the table and its
  // index disagree; SQLite opens it and reads it without complaint. The second is cut off in the middle.
  source.exec("CREATE INDEX messages_text ON messages(text)");
  const clean = join(dir, "clean.sqlite");
  source.query("VACUUM INTO ?").run(clean);
  const bytes = readFileSync(clean), pageSize = bytes.readUInt16BE(16);
  const inTable = [...bytes.keys()].find(at => bytes.subarray(at, at + 6).toString("latin1") === "second" && bytes[at - at % pageSize] === 0x0d)!;
  const flipped = Buffer.from(bytes);
  flipped[inTable] = 0x53;
  const reader = new Database(clean, { readonly: true });
  expect(reader.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  reader.close();
  // Stands in for the hub's connection: where VACUUM INTO would write the copy, it writes the damaged one.
  const writes = (copy: Uint8Array) => ({ query: () => ({ run: (temp: string) => writeFileSync(temp, copy) }), exec: () => {} }) as unknown as Database;
  for (const [copy, message] of [[flipped, /^snapshot integrity_check failed$/], [bytes.subarray(0, pageSize + 100), /malformed|not a database/]] as const) {
    reports = [];
    clock = Date.UTC(2026, 0, 2, 3);
    const snap = start({}, writes(copy));
    snap.maybeRun();
    expect(areas()).toEqual(["snapshot"]);
    expect((reports[0][1] as Error).message).toMatch(message);
    expect(names()).toEqual([healthy]);
    expect(snap.status()).toEqual({ enabled: true, last: "2026-01-01T03:00:00.000Z", count: 1 });
    clock += 9 * MINUTE;
    snap.maybeRun();
    expect(areas()).toEqual(["snapshot"]);
    clock += MINUTE;
    snap.maybeRun();
    expect(areas()).toEqual(["snapshot", "snapshot"]);
    expect(names()).toEqual([healthy]);
  }
  // The same schedule with the real connection writes the snapshot, so the stand-in was the only thing in the way.
  reports = [];
  start().maybeRun();
  expect(reports).toEqual([]);
  expect(names()).toEqual([healthy, "dash-20260102T031000Z.sqlite"]);
});

test("a read-only snapshots directory is reported, not thrown, and nothing is written", () => {
  mkdirSync(snapDir());
  chmodSync(snapDir(), 0o500);
  try {
    const snap = start();
    expect(() => snap.maybeRun()).not.toThrow();
    expect(areas()).toEqual(["snapshot"]);
    expect(readdirSync(snapDir())).toEqual([]);
  } finally { chmodSync(snapDir(), 0o700); }
});

test("maintenance checkpoints the WAL even when one statement fails, and that failure is reported", () => {
  expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
  const wrapped = {
    query: (sql: string) => source.query(sql),
    exec: (sql: string) => {
      if (sql === "PRAGMA optimize") throw new Error("optimize refused");
      source.exec(sql);
    },
  } as unknown as Database;
  start({}, wrapped).maybeRun();
  expect(names()).toEqual(["dash-20260101T030000Z.sqlite"]);
  expect(areas()).toEqual(["maintenance"]);
  expect(statSync(`${dbPath}-wal`).size).toBe(0);
});

test("a database path with a space and a single quote is snapshotted", () => {
  const odd = join(dir, "my dir's");
  mkdirSync(odd);
  const oddPath = join(odd, "dash it's.sqlite");
  const db = new Database(oddPath);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(id INTEGER PRIMARY KEY, text TEXT); INSERT INTO messages(text) VALUES ('quoted')");
    start({}, db, oddPath).maybeRun();
    expect(names(odd)).toEqual(["dash-20260101T030000Z.sqlite"]);
    const copy = new Database(join(snapDir(odd), "dash-20260101T030000Z.sqlite"), { readonly: true });
    try { expect(copy.query("SELECT text FROM messages").all()).toEqual([{ text: "quoted" }]); }
    finally { copy.close(); }
    expect(reports).toEqual([]);
  } finally { db.close(); }
});

test("invalid DASH_SNAPSHOT settings fall back to the defaults", () => {
  expect(snapshotSettings({})).toEqual({ hours: 24, keep: 7 });
  expect(snapshotSettings({ DASH_SNAPSHOT_HOURS: "6", DASH_SNAPSHOT_KEEP: "3" })).toEqual({ hours: 6, keep: 3 });
  expect(snapshotSettings({ DASH_SNAPSHOT_HOURS: "0" })).toEqual({ hours: 0, keep: 7 });
  for (const hours of ["", "  ", "-1", "soon", "Infinity", "NaN"]) expect(snapshotSettings({ DASH_SNAPSHOT_HOURS: hours }).hours).toBe(24);
  for (const keep of ["", "2.5", "many"]) expect(snapshotSettings({ DASH_SNAPSHOT_KEEP: keep }).keep).toBe(7);
  expect(snapshotSettings({ DASH_SNAPSHOT_KEEP: "0" }).keep).toBe(1);
});
