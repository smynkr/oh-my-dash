import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// Scheduled, verified copies of the hub database. Each copy is written with VACUUM INTO, checked with
// integrity_check, and only then gets its final name. The copy and the check are synchronous (bun:sqlite),
// so the hub pauses while one runs.
const HOUR = 3_600_000;
const RETRY_MS = 10 * 60_000;
const STALE_TEMP_MS = 60 * 60_000;
const SNAPSHOT = /^dash-\d{8}T\d{6}Z\.sqlite$/;
const TEMP = /^\.dash-\d{8}T\d{6}Z\.sqlite\.tmp$/;
const STAMP = /(\d{8}T\d{6}Z)/;

// Ages come from the UTC time in the name, not from file mtimes.
const toStamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";
const fromStamp = (stamp: string) => Date.parse(stamp.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
const stampOf = (name: string) => fromStamp(STAMP.exec(name)![1]);

// Same reading as the other DASH_ settings: an invalid value falls back to the default. Keep never drops below one.
export function snapshotSettings(env: Record<string, string | undefined>) {
  const hours = Number(env.DASH_SNAPSHOT_HOURS?.trim() || 24);
  const keep = Number(env.DASH_SNAPSHOT_KEEP?.trim() || 7);
  return { hours: Number.isFinite(hours) && hours >= 0 ? hours : 24, keep: Number.isInteger(keep) ? Math.max(1, keep) : 7 };
}

export interface SnapshotOptions {
  sqlite: Database; dbPath: string; now: () => number; hours: number; keep: number;
  report: (area: string, error: unknown) => void;
}

export function createSnapshotter({ sqlite, dbPath, now, hours, keep, report: reporter }: SnapshotOptions) {
  // A reporter that throws must not turn a reported failure into a thrown one.
  const report = (area: string, error: unknown) => { try { reporter(area, error); } catch {} };
  const file = dbPath && dbPath !== ":memory:" ? resolve(dbPath) : "";
  const enabled = file !== "" && hours > 0;
  const dir = file ? join(dirname(file), "snapshots") : "";
  const kept = Math.max(1, keep);
  // A missing directory, or a path that is a regular file, holds no snapshots.
  const entries = (): string[] => {
    try { return readdirSync(dir); }
    catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return []; throw error; }
  };
  // A name is a snapshot only when its digits are exactly the stamp of a real time. Month 13 parses to nothing and
  // 31 February parses to 3 March: neither is counted, used or deleted.
  const realStamp = (name: string) => {
    const stamp = STAMP.exec(name)![1], at = fromStamp(stamp);
    return Number.isFinite(at) && toStamp(at) === stamp;
  };
  const snapshotNames = () => entries().filter(name => SNAPSHOT.test(name) && realStamp(name)).sort();
  // The directory is listed once here and after each attempt. Sweeps only compare against the cached due time.
  // Snapshots already on disk are listed even when the feature is off, so health still reports them.
  let names: string[] = [];
  let nextDue = Number.NEGATIVE_INFINITY;
  if (file) {
    try { names = snapshotNames(); }
    catch (error) { report("snapshot", error); }
    if (enabled && names.length) nextDue = stampOf(names.at(-1)!) + hours * HOUR;
  }

  // Writes the copy under a temporary name, checks it, then renames it. Removes the temporary file on any failure.
  // Returns the snapshot's name.
  const write = (at: number) => {
    const stamp = toStamp(at), name = `dash-${stamp}.sqlite`, temp = join(dir, `.${name}.tmp`), final = join(dir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // VACUUM INTO refuses an existing file, so a leftover with this name is cleared first. The path is a bound parameter.
    rmSync(temp, { force: true });
    try {
      // SQLite creates the copy under the process umask. The mask is tightened for this one synchronous statement
      // and then put back, so the copy is owner-only from the moment it exists.
      const mask = process.umask(0o077);
      try { sqlite.query("VACUUM INTO ?").run(temp); }
      finally { process.umask(mask); }
      chmodSync(temp, 0o600);
      const copy = new Database(temp, { readonly: true });
      let verdict: Record<string, unknown>[];
      try { verdict = copy.query("PRAGMA integrity_check").all() as Record<string, unknown>[]; }
      finally { copy.close(); }
      if (verdict.length !== 1 || verdict[0].integrity_check !== "ok") throw new Error("snapshot integrity_check failed");
      renameSync(temp, final);
    } catch (error) {
      // A cleanup that fails must not replace the error that caused it. The hourly rule below removes the file later.
      try { rmSync(temp, { force: true }); } catch {}
      throw error;
    }
    return name;
  };
  // The newest `kept` snapshots stay, and so does the one just written, whatever its stamp. Only exact snapshot names
  // are candidates. A deletion that fails does not stop the others, and the list keeps every file still on disk.
  const retain = (written: string) => {
    const all = snapshotNames();
    names = all;
    let failure: unknown;
    for (const old of all.slice(0, -kept)) {
      if (old === written) continue;
      try { rmSync(join(dir, old), { force: true }); names = names.filter(name => name !== old); }
      catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  };
  // Temporary files this feature left behind (for example after a crash) go once their stamp is more than an hour
  // from now, in either direction: one stamped in the future was left while the clock was wrong.
  // One that cannot be deleted does not stop the others.
  const sweepTemp = (at: number) => {
    let failure: unknown;
    for (const name of entries()) {
      if (!TEMP.test(name) || !(Math.abs(at - stampOf(name)) > STALE_TEMP_MS)) continue;
      try { rmSync(join(dir, name), { force: true }); } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  };
  // Light maintenance on the same occasion. Each statement is guarded on its own.
  const maintain = () => {
    for (const sql of ["PRAGMA optimize", "PRAGMA wal_checkpoint(TRUNCATE)"]) {
      try { sqlite.exec(sql); } catch (error) { report("maintenance", error); }
    }
  };

  // Called from the hub's sweep. Does nothing unless a snapshot is due, and never throws.
  const maybeRun = (): void => {
    if (!enabled) return;
    const at = now();
    // A due time further away than this comes from a snapshot stamped in the future, taken while the clock was wrong.
    // The wait is cut to one interval, so one bad stamp cannot stop snapshots. It is never cut below the retry delay.
    const longest = Math.max(hours * HOUR, RETRY_MS);
    if (nextDue > at + longest) nextDue = at + longest;
    if (at < nextDue) return;
    let written = "";
    try { written = write(at); nextDue = fromStamp(toStamp(at)) + hours * HOUR; }
    catch (error) { nextDue = at + RETRY_MS; report("snapshot", error); }
    if (written) try { retain(written); } catch (error) { report("snapshot", error); }
    try { sweepTemp(at); } catch (error) { report("snapshot", error); }
    maintain();
  };
  const status = () => ({
    enabled,
    last: names.length ? new Date(stampOf(names.at(-1)!)).toISOString() : null,
    count: names.length,
  });
  return { maybeRun, status };
}
