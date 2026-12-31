import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DashDB } from "../src/db.ts";
import { createDashServer } from "../src/server.ts";
import { localHost, type NormalizedEvent } from "../src/normalize.ts";

// Dormancy, short references and their routes, against a real hub. Time comes from the injected `now`.
type App = ReturnType<typeof createDashServer>;
type Listing = { sessions: Array<Record<string, any>>; dormantHidden: number };

const DAY = 86_400_000;
const QUIET_MS = 8 * DAY;
const START_MS = 1_800_000_000_000;
const HOST = "synthetic-host";
const envNames = ["DASH_REPLIES", "DASH_APPROVALS", "DASH_ALLOWED_HOSTS", "DASH_ALLOWED_PEERS", "DASH_TAILNET_PORT",
  "DASH_TELEGRAM", "DASH_TG_TOPICS", "DASH_JUDGE", "DASH_HOST"];
const hookHeaders = { "Content-Type": "application/json", "X-Dash-Entrypoint": "cli" };
const toolInput = JSON.stringify({ command: "rm -rf build", description: "Clean the build" });
const inputHash = createHash("sha256").update(toolInput, "utf8").digest("hex");
const approvalSession = "approval-session";
const approvalId = "a".repeat(42) + "A";

let app: App | undefined;
let base = "";
let nowMs = START_MS;
let originalEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  originalEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  for (const name of envNames) process.env[name] = "";
  nowMs = START_MS;
});

afterEach(() => {
  app?.close();
  app = undefined;
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

function setup(options: { approvals?: boolean } = {}) {
  process.env.DASH_REPLIES = "1";
  process.env.DASH_APPROVALS = options.approvals ? "1" : "";
  app = createDashServer({ port: 0, dataPath: ":memory:", backfill: false, liveness: false, now: () => nowMs });
  base = `http://127.0.0.1:${app.server.port}`;
}

const keyOf = (sessionId: string, host = HOST) => `${host}|claude|${sessionId}`;
const enc = (value: string) => encodeURIComponent(value);

function record(target: DashDB, sessionId: string, ts: number, kind: NormalizedEvent["kind"],
  extra: Partial<NormalizedEvent> = {}, host = HOST) {
  return target.applyEvent({ host, harness: "claude", sessionId, kind, ts, interactive: true, ...extra } as NormalizedEvent);
}
// An event `offset` ms after the quiet point, which is exactly QUIET_MS before now.
const at = (sessionId: string, offset: number, kind: NormalizedEvent["kind"], extra: Partial<NormalizedEvent> = {}, host = HOST) =>
  record(app!.db, sessionId, nowMs - QUIET_MS + offset, kind, extra, host);

// A session whose only answer is quiet for longer than seven days. Its response is unread unless the test reads it.
function quietSession(sessionId: string, options: { host?: string; interactive?: boolean } = {}) {
  const host = options.host ?? HOST, interactive = options.interactive ?? true;
  at(sessionId, 0, "session_start", { interactive }, host);
  at(sessionId, 1, "response", { text: `synthetic answer from ${sessionId}`, interactive }, host);
  return keyOf(sessionId, host);
}

async function getJson<T = any>(path: string, status = 200): Promise<T> {
  const response = await fetch(base + path);
  expect(response.status).toBe(status);
  return await response.json() as T;
}
const list = (query = "") => getJson<Listing>(`/api/sessions${query}`);
const keysOf = (listing: Listing) => listing.sessions.map(session => session.key as string);
const post = (path: string, body: unknown = {}) => fetch(base + path, {
  method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify(body),
});
const markSeen = async (key: string) => expect((await post(`/api/sessions/${enc(key)}/seen`)).status).toBe(200);
const storedRow = (key: string) => app!.db.sqlite.query("SELECT * FROM sessions WHERE key=?").get(key);
// Removes the clock-dependent `evaluatedAt` fields so two reads of the same state compare equal.
const withoutClock = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (name, field) => name === "evaluatedAt" ? undefined : field));

// Hook registration and cancellation, as server-approvals.test.ts does them. A pending request keeps its session out of the dormant set.
const registerApproval = () => fetch(base + "/approval/register", {
  method: "POST", headers: hookHeaders,
  body: JSON.stringify({ sessionId: approvalSession, invocationId: approvalId, toolName: "Bash", toolInput, inputHash,
    cwd: "/synthetic/project", permissionMode: "default", timeoutMs: 60_000 }),
});
const cancelApproval = () => fetch(base + `/approval/cancel?session=${approvalSession}&approval=${approvalId}`,
  { method: "DELETE", headers: hookHeaders });

test("a session quiet for more than seven days, with its response read, is hidden by default and listed with dormant=1", async () => {
  setup();
  const key = quietSession("quiet");
  await markSeen(key);
  const hidden = await list();
  expect(keysOf(hidden)).not.toContain(key);
  expect(hidden.dormantHidden).toBe(1);
  const shown = await list("?dormant=1");
  expect(keysOf(shown)).toContain(key);
  expect(shown.dormantHidden).toBe(0);
  expect(shown.sessions.find(session => session.key === key)).toMatchObject({ dormant: true, status: "your_turn" });
});

test("a session exactly seven days quiet is not dormant, and one millisecond older is", async () => {
  setup();
  const edge = keyOf("edge"), older = keyOf("older");
  record(app!.db, "edge", nowMs - 7 * DAY, "session_start");
  record(app!.db, "edge", nowMs - 7 * DAY, "response", { text: "synthetic edge answer" });
  record(app!.db, "older", nowMs - 7 * DAY - 1, "session_start");
  record(app!.db, "older", nowMs - 7 * DAY - 1, "response", { text: "synthetic older answer" });
  await markSeen(edge);
  await markSeen(older);
  const listing = await list();
  expect(keysOf(listing)).toContain(edge);
  expect(keysOf(listing)).not.toContain(older);
  expect(listing.dormantHidden).toBe(1);
  expect(listing.sessions.find(session => session.key === edge)).toMatchObject({ dormant: false });
});

// Each row is one reason a quiet session stays listed. `arrange` builds it and returns the key; `lift` removes that one
// reason, and the same session must then be hidden, so the row proves the reason is what kept it.
const neverHidden: Array<[string, { approvals?: boolean }, () => Promise<string>, (key: string) => Promise<void>]> = [
  ["an unread response",
    {}, async () => quietSession("unread"),
    async key => markSeen(key)],
  ["a question waiting for an answer",
    {}, async () => {
      at("waiting", 0, "session_start");
      at("waiting", 1, "question", { text: "synthetic question" });
      return keyOf("waiting");
    },
    async () => { at("waiting", 2, "session_start"); }],
  ["a session still working",
    {}, async () => {
      const key = quietSession("working");
      await markSeen(key);
      at("working", 2, "prompt", { text: "synthetic prompt" });
      return key;
    },
    async key => { at("working", 3, "response", { text: "synthetic answer" }); await markSeen(key); }],
  ["background work still pending",
    {}, async () => {
      at("background", 0, "session_start");
      at("background", 1, "response", { text: "synthetic answer", backgroundTasks: 1 });
      await markSeen(keyOf("background"));
      return keyOf("background");
    },
    async key => { at("background", 2, "response", { text: "synthetic answer" }); await markSeen(key); }],
  ["a queued reply",
    {}, async () => {
      const key = quietSession("queued");
      await markSeen(key);
      expect((await post(`/api/sessions/${enc(key)}/reply`, { text: "synthetic reply" })).ok).toBe(true);
      expect(app!.db.queuedReplies().map(reply => reply.sessionKey)).toEqual([key]);
      return key;
    },
    async key => { app!.db.sqlite.query("UPDATE replies SET state='cancelled' WHERE session_key=?").run(key); }],
  ["a pinned session",
    {}, async () => {
      const key = quietSession("pinned");
      await markSeen(key);
      expect((await post("/api/console/preferences", { action: "pin", key, pinned: true })).status).toBe(200);
      return key;
    },
    async key => { expect((await post("/api/console/preferences", { action: "pin", key, pinned: false })).status).toBe(200); }],
  ["a pending permission approval on a your_turn session",
    { approvals: true }, async () => {
      const key = keyOf(approvalSession, localHost());
      record(app!.db, approvalSession, nowMs - QUIET_MS, "session_start", {}, localHost());
      expect(keysOf(await list())).not.toContain(key);
      expect((await registerApproval()).status).toBe(201);
      return key;
    },
    async () => { expect((await cancelApproval()).status).toBe(200); }],
  ["a pending permission approval on an unknown-status session",
    { approvals: true }, async () => {
      const key = keyOf(approvalSession, localHost());
      record(app!.db, approvalSession, nowMs - QUIET_MS, "notification", {}, localHost());
      expect(keysOf(await list())).not.toContain(key);
      expect((await registerApproval()).status).toBe(201);
      return key;
    },
    async () => { expect((await cancelApproval()).status).toBe(200); }],
];

test.each(neverHidden)("never hidden however old: %s", async (name, options, arrange, lift) => {
  setup(options);
  const key = await arrange();
  const listing = await list();
  expect(keysOf(listing)).toContain(key);
  // The page hides any row flagged dormant unless it is pinned, so only a pin may leave the flag on.
  expect(listing.sessions.find(session => session.key === key)!.dormant).toBe(name.includes("pinned"));
  const brief = await list("?brief=1");
  expect(brief.sessions.find(session => session.key === key)!.dormant).toBe(name.includes("pinned"));
  expect(listing.dormantHidden).toBe(0);
  await lift(key);
  const lifted = await list();
  expect(keysOf(lifted)).not.toContain(key);
  expect(lifted.dormantHidden).toBe(1);
});

test("listing writes nothing, and new activity brings a hidden session back into the default list", async () => {
  setup();
  const key = quietSession("writes");
  await markSeen(key);
  const before = storedRow(key);
  expect(keysOf(await list())).not.toContain(key);
  expect(keysOf(await list("?dormant=1"))).toContain(key);
  expect(storedRow(key)).toEqual(before);
  record(app!.db, "writes", nowMs, "prompt", { text: "synthetic prompt" });
  record(app!.db, "writes", nowMs + 1, "response", { text: "synthetic reply after a pause" });
  const after = await list();
  expect(keysOf(after)).toContain(key);
  expect(after.dormantHidden).toBe(0);
});

test("an old ended session is not counted as dormant and is listed with ended=1", async () => {
  setup();
  at("ended", 0, "session_start");
  at("ended", 1, "session_end");
  const key = keyOf("ended");
  const plain = await list();
  expect(keysOf(plain)).not.toContain(key);
  expect(plain.dormantHidden).toBe(0);
  const ended = await list("?ended=1");
  expect(ended.dormantHidden).toBe(0);
  expect(ended.sessions.find(session => session.key === key)).toMatchObject({ status: "ended", dormant: false });
});

test("an old headless session is counted in dormantHidden only when headless sessions are listed", async () => {
  setup();
  const key = quietSession("headless", { interactive: false });
  await markSeen(key);
  const plain = await list();
  expect(keysOf(plain)).not.toContain(key);
  expect(plain.dormantHidden).toBe(0);
  const headless = await list("?headless=1");
  expect(keysOf(headless)).not.toContain(key);
  expect(headless.dormantHidden).toBe(1);
  expect(keysOf(await list("?headless=1&dormant=1"))).toContain(key);
});

test("corrupt saved console preferences do not stop the session list from answering", async () => {
  setup();
  const quiet = quietSession("corrupt");
  await markSeen(quiet);
  const active = keyOf("active");
  record(app!.db, "active", nowMs - 1000, "session_start");
  record(app!.db, "active", nowMs - 500, "response", { text: "synthetic answer" });
  app!.db.setSetting("console.preferences", "{not json");
  const listing = await list();
  expect(keysOf(listing)).toContain(active);
  expect(keysOf(listing)).not.toContain(quiet);
  expect(listing.dormantHidden).toBe(1);
});

test("every session gets a short reference in the order it was created", async () => {
  setup();
  for (const name of ["alpha", "bravo", "charlie"]) record(app!.db, name, nowMs - 1000, "session_start");
  const everything = await list("?headless=1&ended=1&dormant=1");
  expect(Object.fromEntries(everything.sessions.map(session => [session.key, session.ref]))).toEqual({
    [keyOf("alpha")]: "s1", [keyOf("bravo")]: "s2", [keyOf("charlie")]: "s3",
  });
});

test("a database from before references numbers its sessions oldest created first when reopened", () => {
  const dir = mkdtempSync(join(tmpdir(), "dash-session-refs-")), path = join(dir, "dash.sqlite");
  try {
    let db = new DashDB(path);
    record(db, "late", 3_000, "session_start");
    record(db, "early", 1_000, "session_start");
    record(db, "middle", 2_000, "session_start");
    db.sqlite.exec("DROP TRIGGER session_refs_assign; DROP TABLE session_refs;");
    db.close();
    db = new DashDB(path);
    try {
      expect([db.keyForRef("s1"), db.keyForRef("s2"), db.keyForRef("s3")]).toEqual([keyOf("early"), keyOf("middle"), keyOf("late")]);
      expect(db.getSession(keyOf("late"))?.ref).toBe("s3");
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("references survive a reopen, and the next new session takes the next number", () => {
  const dir = mkdtempSync(join(tmpdir(), "dash-session-refs-")), path = join(dir, "dash.sqlite");
  try {
    let db = new DashDB(path);
    for (const name of ["alpha", "bravo", "charlie"]) record(db, name, 1_000, "session_start");
    db.close();
    db = new DashDB(path);
    try {
      expect([db.keyForRef("s1"), db.keyForRef("s2"), db.keyForRef("s3")]).toEqual([keyOf("alpha"), keyOf("bravo"), keyOf("charlie")]);
      record(db, "delta", 4_000, "session_start");
      expect(db.getSession(keyOf("delta"))?.ref).toBe("s4");
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a number is never given out again after its session row is deleted", () => {
  const db = new DashDB(":memory:");
  try {
    record(db, "alpha", 1_000, "session_start");
    record(db, "bravo", 2_000, "session_start");
    record(db, "charlie", 3_000, "session_start");
    db.sqlite.query("DELETE FROM sessions WHERE key=?").run(keyOf("charlie"));
    expect(db.keyForRef("s3")).toBeNull();
    record(db, "delta", 4_000, "session_start");
    expect(db.getSession(keyOf("delta"))?.ref).toBe("s4");
  } finally { db.close(); }
});

test("re-ingesting a session keeps its number", () => {
  const db = new DashDB(":memory:");
  try {
    record(db, "alpha", 1_000, "session_start");
    record(db, "bravo", 2_000, "session_start");
    record(db, "alpha", 3_000, "prompt", { text: "synthetic prompt" });
    expect(db.getSession(keyOf("alpha"))?.ref).toBe("s1");
    expect(db.getSession(keyOf("bravo"))?.ref).toBe("s2");
    expect(db.sqlite.query("SELECT COUNT(*) AS n FROM session_refs").get()).toEqual({ n: 2 });
  } finally { db.close(); }
});

test("keyForRef accepts a reference in either letter case", () => {
  const db = new DashDB(":memory:");
  try {
    record(db, "alpha", 1_000, "session_start");
    record(db, "bravo", 2_000, "session_start");
    expect(db.keyForRef("s1")).toBe(keyOf("alpha"));
    expect(db.keyForRef("S1")).toBe(keyOf("alpha"));
    expect(db.keyForRef("S2")).toBe(keyOf("bravo"));
  } finally { db.close(); }
});

test("keyForRef returns null for anything that is not a reference, and for an unassigned number", () => {
  const db = new DashDB(":memory:");
  try {
    record(db, "alpha", 1_000, "session_start");
    for (const value of ["s0", "s", "1", "s01", "s1x", " s1", "s99999999999999999999", "s2"]) {
      expect(db.keyForRef(value)).toBeNull();
    }
  } finally { db.close(); }
});

test("read routes answer a short reference exactly as the session key, and POST routes do not take one", async () => {
  setup();
  const key = keyOf("reader");
  record(app!.db, "reader", nowMs - 1000, "prompt", { text: "synthetic prompt" });
  record(app!.db, "reader", nowMs - 500, "response", { text: "synthetic answer" });
  expect(app!.db.getSession(key)?.ref).toBe("s1");
  const responses = await getJson<{ responses: Array<{ id: number }> }>(`/api/sessions/${enc(key)}/responses`);
  const responseId = responses.responses[0]!.id;
  const routes = (token: string) => [
    `/api/sessions/${token}`, `/api/sessions/${token}/responses`, `/api/sessions/${token}/responses/${responseId}`,
    `/api/sessions/${token}/read-position`, `/api/sessions/${token}/capabilities`,
  ];
  const byKey = routes(enc(key)), byRef = routes("s1");
  for (const [index, path] of byRef.entries()) {
    expect(withoutClock(await getJson(path))).toEqual(withoutClock(await getJson(byKey[index]!)));
  }
  for (const path of routes("s99")) expect((await fetch(base + path)).status).toBe(404);
  expect((await post("/api/sessions/s1/seen")).status).toBe(404);
  expect(app!.db.getSession(key)?.unreadCount).toBe(1);
  // The reply route checks the key's shape before any lookup, so a reference is refused as an invalid key (a well-formed unknown key gets 404).
  const reply = await post("/api/sessions/s1/reply", { text: "synthetic reply" });
  expect(reply.status).toBe(400);
  expect(await reply.json()).toEqual({ refused: true, reason: "invalid_key" });
  expect(app!.db.queuedReplies()).toEqual([]);
});

test("brief rows have exactly the short fields and never carry prompt or response text", async () => {
  setup();
  const key = keyOf("brief");
  record(app!.db, "brief", nowMs - 1000, "prompt", { text: "synthetic prompt about the zephyr plan" });
  record(app!.db, "brief", nowMs - 500, "response", { text: "synthetic answer with the quartz result" });
  const response = await fetch(`${base}/api/sessions?brief=1`);
  expect(response.status).toBe(200);
  const text = await response.text();
  const listing = JSON.parse(text) as Listing;
  expect(listing.sessions.map(session => Object.keys(session).sort())).toEqual([[
    "accountAlias", "cwd", "displayName", "dormant", "harness", "host", "key", "lastActivity",
    "needsReason", "project", "ref", "status", "unreadCount",
  ]]);
  expect(listing.sessions[0]).toMatchObject({ ref: "s1", key, status: "your_turn", unreadCount: 1, dormant: false });
  expect(text).not.toContain("zephyr plan");
  expect(text).not.toContain("quartz result");
});

test("search finds a session by its whole reference and not by part of one", async () => {
  setup();
  for (let number = 1; number <= 11; number++) {
    record(app!.db, `alpha-${number}`, nowMs - 1000 * (12 - number), "session_start");
  }
  const found = await getJson<{ results: Array<Record<string, any>> }>("/api/search?q=s1");
  expect(found.results.map(result => result.key)).toEqual([keyOf("alpha-1")]);
  expect(found.results[0]).toMatchObject({ ref: "s1", match: "identity" });
  expect(found.results[0]!.excerpt.startsWith("Reference: ")).toBe(true);
  const upper = await getJson<{ results: Array<Record<string, any>> }>("/api/search?q=S1");
  expect(upper.results.map(result => result.key)).toEqual([keyOf("alpha-1")]);
});

test("search finds a dormant session's response without any extra flag", async () => {
  setup();
  const key = keyOf("needle");
  at("needle", 0, "session_start");
  at("needle", 1, "response", { text: "synthetic dormant-needle answer" });
  await markSeen(key);
  expect(keysOf(await list())).not.toContain(key);
  const found = await getJson<{ results: Array<Record<string, any>> }>("/api/search?q=dormant-needle");
  expect(found.results.map(result => result.key)).toEqual([key]);
  expect(found.results[0]).toMatchObject({ ref: "s1", match: "response" });
});

const validConfig = {
  search: "", host: "", project: null, account: null, harness: "", status: "", headless: false, ended: false,
  group: "", density: "compact", columns: ["project"],
};
const createView = (name: string, config: Record<string, unknown>) =>
  post("/api/console/preferences", { action: "create", name, config });

test("a saved view with dormant true round-trips through the preferences", async () => {
  setup();
  const created = await createView("Quiet", { ...validConfig, dormant: true });
  expect(created.status).toBe(200);
  const stored = await getJson<{ views: Array<{ config: Record<string, unknown> }> }>("/api/console/preferences");
  expect(stored.views[0]!.config.dormant).toBe(true);
});

test("a saved view with dormant false is accepted and stored without the key", async () => {
  setup();
  expect((await createView("Not quiet", { ...validConfig, dormant: false })).status).toBe(200);
  const stored = await getJson<{ views: Array<{ config: Record<string, unknown> }> }>("/api/console/preferences");
  expect(Object.hasOwn(stored.views[0]!.config, "dormant")).toBe(false);
});

test("a saved view with a non-boolean dormant is rejected", async () => {
  setup();
  expect((await createView("Yes", { ...validConfig, dormant: "yes" })).status).toBe(400);
});

test("a saved view without the dormant key is still valid", async () => {
  setup();
  expect((await createView("Plain", validConfig)).status).toBe(200);
});

test("a storage failure while reading a short name answers 503, not an invalid key", async () => {
  setup();
  quietSession("storage");
  const quiet = console.error;
  console.error = () => {};
  try {
    app!.db.keyForRef = () => { throw Object.assign(new Error("synthetic busy"), { name: "SQLiteError", code: "SQLITE_BUSY" }); };
    for (const path of ["", "/responses", "/responses/1", "/read-position", "/capabilities"]) {
      expect((await fetch(`${base}/api/sessions/s1${path}`)).status).toBe(503);
    }
  } finally { console.error = quiet; }
});

test("Brief me leaves out dormant sessions, but not a pinned one or one with a permission request pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dash-brief-")), autopilot = process.env.DASH_AUTOPILOT;
  const bin = join(dir, "fake-codex"), seen = join(dir, "input");
  writeFileSync(bin, `#!/bin/sh\ncat > '${seen}'\nexit 3\n`, { mode: 0o700 });
  const quiet = console.error;
  console.error = () => {};
  try {
    process.env.DASH_REPLIES = "1"; process.env.DASH_APPROVALS = "1"; process.env.DASH_AUTOPILOT = "1";
    app = createDashServer({ port: 0, dataPath: ":memory:", backfill: false, liveness: false, now: () => nowMs, judge: { bin, dataDir: dir } });
    base = `http://127.0.0.1:${app.server.port}`;
    const dormant = quietSession("brief-dormant"), pinned = quietSession("brief-pinned");
    await markSeen(dormant); await markSeen(pinned);
    expect((await post("/api/console/preferences", { action: "pin", key: pinned, pinned: true })).status).toBe(200);
    record(app.db, approvalSession, nowMs - QUIET_MS, "session_start", {}, localHost());
    expect((await registerApproval()).status).toBe(201);
    // The stand-in judge keeps what it was sent and then fails, so the route reports the brief as unavailable.
    expect((await post("/api/autopilot/brief", {})).status).toBe(503);
    const sent = readFileSync(seen, "utf8");
    expect(sent).toContain(pinned);
    expect(sent).toContain(keyOf(approvalSession, localHost()));
    expect(sent).not.toContain(dormant);
  } finally {
    console.error = quiet;
    if (autopilot === undefined) delete process.env.DASH_AUTOPILOT; else process.env.DASH_AUTOPILOT = autopilot;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the list says which session and response were newest when it was read, whether or not they are in it", async () => {
  setup();
  expect(await getJson("/api/sessions")).toMatchObject({ newest: { session: 0, response: 0 } });
  const key = quietSession("newest");
  await markSeen(key);
  const before = await getJson("/api/sessions");
  expect(before.sessions).toEqual([]);
  const { session } = await getJson(`/api/sessions/${enc(key)}`);
  expect(before.newest).toEqual({ session: Number(session.ref.slice(1)), response: session.lastResponses[0].id });
  // What arrives later is numbered higher, even with an earlier timestamp.
  record(app!.db, "newest", nowMs - 1, "response", { text: "synthetic later reply" });
  expect((await getJson(`/api/sessions/${enc(key)}`)).session.lastResponses[0].id).toBeGreaterThan(before.newest.response);
});
