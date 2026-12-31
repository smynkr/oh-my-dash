// Usage receiver, step 1 of docs/spec/design-usage-cost.md (section 6). All values are synthetic.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashServer, type ServerOptions } from "../src/server.ts";
import { DashDB, USAGE_MAX_KEYS, USAGE_MAX_UNKNOWN_SESSIONS } from "../src/db.ts";
import { localHost } from "../src/normalize.ts";

type App = ReturnType<typeof createDashServer>;
type UsageHealth = { requests: number; stored: number; refused: number; invalid: number; failed: number;
  records: number; repeats: number; skipped: number; pruned: number; lastAt: number | null };
type UsageRow = { session_key: string; model: string; requests: number; input_tokens: number; output_tokens: number;
  cache_read_tokens: number; cache_creation_tokens: number; cost_micros: number; first_at: number; last_at: number };

const envNames = ["DASH_TAILNET_PORT", "DASH_ALLOWED_HOSTS", "DASH_ALLOWED_PEERS", "DASH_TG_TOPICS", "DASH_TELEGRAM",
  "DASH_TELEGRAM_API_BASE", "DASH_REPLIES", "DASH_JUDGE", "DASH_CODEX", "DASH_HOST", "DASH_AUTOPILOT"];
const DAY = 24 * 60 * 60 * 1000;
const ROUTE = "/ingest/otel/v1/logs";
const remote = { Host: "dash.tailnet.test", "X-Forwarded-For": "192.0.2.10" };
let app: App;
let base = "";
let tailnetBase = "";
let dir = "";
let dbPath = "";
let clock = 1_765_900_000_000;
let originalEnv: Record<string, string | undefined>;

function start(options: ServerOptions = {}) {
  app = createDashServer({ port: 0, dataPath: dbPath, backfill: false, liveness: false,
    now: () => clock, pollClaude: async () => [], pollOmp: async () => null, ...options });
  base = `http://127.0.0.1:${app.server.port}`;
  tailnetBase = app.tailnetServer ? `http://127.0.0.1:${app.tailnetServer.port}` : "";
}
function startTailnet(peers = "remote-box=192.0.2.10") {
  app.close();
  process.env.DASH_ALLOWED_HOSTS = "dash.tailnet.test";
  process.env.DASH_ALLOWED_PEERS = peers;
  start({ tailnetPort: 0 });
}

beforeEach(() => {
  originalEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  for (const name of envNames) process.env[name] = "";
  clock = 1_765_900_000_000;
  dir = mkdtempSync(join(tmpdir(), "dash-usage-"));
  dbPath = join(dir, "dash.sqlite");
  start();
});
afterEach(() => {
  app.close();
  rmSync(dir, { recursive: true, force: true });
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

type Attr = { key: string; value: Record<string, unknown> };
const s = (key: string, value: string): Attr => ({ key, value: { stringValue: value } });
const i = (key: string, value: number | string): Attr => ({ key, value: { intValue: value } });
const d = (key: string, value: number): Attr => ({ key, value: { doubleValue: value } });
function apiAttrs(over: Record<string, Attr | null> = {}): Attr[] {
  const defaults: Record<string, Attr> = {
    "session.id": s("session.id", "sess-test-1"), model: s("model", "claude-test-model"),
    "event.timestamp": s("event.timestamp", "2026-12-15T10:00:00.000Z"), "event.sequence": i("event.sequence", 12),
    input_tokens: i("input_tokens", 3), output_tokens: i("output_tokens", 120),
    cache_read_tokens: i("cache_read_tokens", 20000), cache_creation_tokens: i("cache_creation_tokens", 500),
    cost_usd: d("cost_usd", 0.00172306), cost_usd_micros: i("cost_usd_micros", 1723),
    request_id: s("request_id", "req_test_1"), client_request_id: s("client_request_id", "client-test-1"),
    duration_ms: i("duration_ms", 900),
  };
  const merged = { ...defaults, ...over };
  return Object.values(merged).filter((attr): attr is Attr => attr !== null);
}
const record = (attributes: Attr[], body = "claude_code.api_request") => ({
  timeUnixNano: "1765900000000000000", observedTimeUnixNano: "1765900000000000001",
  body: { stringValue: body }, attributes, droppedAttributesCount: 0 });
const envelope = (records: unknown[], resource: Attr[] = [s("service.name", "claude-code"), s("host.arch", "arm64")]) => ({
  resourceLogs: [{ resource: { attributes: resource },
    scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events", version: "2.1.0" }, logRecords: records }] }] });

const post = (body: unknown, headers: Record<string, string> = {}, url = base) => fetch(`${url}${ROUTE}`, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: typeof body === "string" ? body : JSON.stringify(body) });
const postRemote = (body: unknown, headers: Record<string, string> = {}) => post(body, { ...remote, ...headers }, tailnetBase);
const health = async () => (await (await fetch(`${base}/healthz`)).json()) as { rejected: number; usage: UsageHealth };
const rows = (): UsageRow[] => app.db["sqlite"].query("SELECT * FROM session_usage ORDER BY session_key, model").all() as UsageRow[];
const seenCount = () => (app.db["sqlite"].query("SELECT COUNT(*) AS n FROM usage_seen").get() as { n: number }).n;
const tableCounts = () => ({
  sessions: (app.db["sqlite"].query("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n,
  events: (app.db["sqlite"].query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n,
});
const localKey = (id = "sess-test-1") => `${localHost()}|claude|${id}`;

test("1: a real-shaped payload adds exactly its api_request tokens and cost to its session", async () => {
  const response = await post(envelope([
    record([s("prompt", "synthetic prompt text"), s("session.id", "sess-test-1")], "claude_code.user_prompt"),
    record(apiAttrs()),
    record([s("tool_name", "Read"), s("session.id", "sess-test-1")], "claude_code.tool_result"),
  ]));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("{}");
  expect(rows()).toEqual([{ session_key: localKey(), model: "claude-test-model", requests: 1, input_tokens: 3, output_tokens: 120,
    cache_read_tokens: 20000, cache_creation_tokens: 500, cost_micros: 1723, first_at: clock, last_at: clock }]);
  expect((await health()).usage).toMatchObject({ requests: 1, stored: 1, records: 1, repeats: 0, skipped: 0, lastAt: clock });
});

test("2: the same payload posted twice counts once, with and without request ids", async () => {
  expect((await post(envelope([record(apiAttrs())]))).status).toBe(200);
  expect((await post(envelope([record(apiAttrs())]))).status).toBe(200);
  const noIds = apiAttrs({ request_id: null, client_request_id: null, "session.id": s("session.id", "sess-test-2") });
  expect((await post(envelope([record(noIds)]))).status).toBe(200);
  clock += 1000;
  expect((await post(envelope([record(noIds)]))).status).toBe(200);
  // Only client_request_id: keyed on it.
  const clientOnly = apiAttrs({ request_id: null, "session.id": s("session.id", "sess-test-3") });
  await post(envelope([record(clientOnly), record(clientOnly)]));
  expect(rows().map(row => [row.session_key, row.requests])).toEqual([
    [localKey("sess-test-1"), 1], [localKey("sess-test-2"), 1], [localKey("sess-test-3"), 1]]);
  expect((await health()).usage).toMatchObject({ records: 3, repeats: 3 });
  // A different sequence without ids is a different request.
  await post(envelope([record(apiAttrs({ request_id: null, client_request_id: null, "session.id": s("session.id", "sess-test-2"),
    "event.sequence": i("event.sequence", 13) }))]));
  expect(rows().find(row => row.session_key === localKey("sess-test-2"))!.requests).toBe(2);
});

test("3: value rules — strings accepted, bad records skipped, others counted", async () => {
  const id = (n: number) => s("request_id", `req_test_${n}`);
  const good = [
    record(apiAttrs({ request_id: id(1), input_tokens: i("input_tokens", "7"), output_tokens: s("output_tokens", "8"),
      cache_read_tokens: d("cache_read_tokens", 9), cache_creation_tokens: i("cache_creation_tokens", "10"), cost_usd_micros: s("cost_usd_micros", "11") })),
    record(apiAttrs({ request_id: id(2), cost_usd_micros: null, cost_usd: d("cost_usd", 0.0123) })),
    record(apiAttrs({ request_id: id(3), cost_usd_micros: null, cost_usd: s("cost_usd", "0.0123") })),
    record(apiAttrs({ request_id: id(4), cost_usd_micros: null, cost_usd: null })),
    record(apiAttrs({ request_id: id(5), model: null, "session.id": s("session.id", "sess-test-model") })),
    record(apiAttrs({ request_id: id(6), model: s("model", "m".repeat(101)), "session.id": s("session.id", "sess-test-model") })),
  ];
  const bad = [
    record(apiAttrs({ request_id: id(10), input_tokens: i("input_tokens", -1) })),
    record(apiAttrs({ request_id: id(11), input_tokens: d("input_tokens", 1.5) })),
    record(apiAttrs({ request_id: id(12), input_tokens: s("input_tokens", "9007199254740993") })),
    record(apiAttrs({ request_id: id(13), input_tokens: s("input_tokens", "abc") })),
    record(apiAttrs({ request_id: id(14), output_tokens: null })),
    record(apiAttrs({ request_id: id(15), "session.id": null })),
    record(apiAttrs({ request_id: id(16), "session.id": s("session.id", "bad id/with spaces") })),
    record(apiAttrs({ request_id: id(17), cost_usd_micros: null, cost_usd: d("cost_usd", -0.5) })),
    record(apiAttrs({ request_id: id(18), cost_usd_micros: null, cost_usd: s("cost_usd", "lots") })),
    record(apiAttrs({ request_id: id(19), cost_usd_micros: d("cost_usd_micros", 2.5) })),
  ];
  expect((await post(envelope([...bad.slice(0, 5), ...good, ...bad.slice(5)]))).status).toBe(200);
  const main = rows().filter(row => row.session_key === localKey());
  expect(main).toHaveLength(1);
  expect(main[0]).toMatchObject({ requests: 4, input_tokens: 7 + 3 * 3, output_tokens: 8 + 3 * 120,
    cache_read_tokens: 9 + 3 * 20000, cache_creation_tokens: 10 + 3 * 500, cost_micros: 11 + 12300 + 12300 });
  expect(rows().filter(row => row.session_key === localKey("sess-test-model")).map(row => [row.model, row.requests]))
    .toEqual([["unknown", 2]]);
  expect((await health()).usage).toMatchObject({ records: 6, skipped: 10, stored: 1 });
});

test("4: privacy — no identifier or prompt text reaches the database, health or logs", async () => {
  const sentinels = ["sentinel-user@example.invalid", "sentinel-user-id-0001", "sentinel-org-id-0002", "sentinel-account-uuid-0003",
    "sentinel-account-id-0004", "sentinel-prompt-attr-0005", "sentinel-resource-0006", "sentinel-user-prompt-0007"];
  const logged: string[] = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info };
  for (const name of ["log", "error", "warn", "info"] as const) console[name] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    const payload = envelope([
      record([...apiAttrs(), s("user.email", sentinels[0]), s("user.id", sentinels[1]), s("organization.id", sentinels[2]),
        s("user.account_uuid", sentinels[3]), s("user.account_id", sentinels[4]), s("prompt", sentinels[5])]),
      record([s("session.id", "sess-test-1"), s("prompt", sentinels[7]), s("user.email", sentinels[0])], "claude_code.user_prompt"),
    ], [s("service.name", "claude-code"), s("host.name", sentinels[6]), s("user.email", sentinels[0])]);
    expect((await post(payload)).status).toBe(200);
    // A failing post must not echo the body either.
    const broken = JSON.stringify(payload).slice(0, -3);
    const failed = await post(broken);
    expect(failed.status).toBe(400);
    const failedText = await failed.text();
    const healthText = await (await fetch(`${base}/healthz`)).text();
    app.db["sqlite"].exec("PRAGMA wal_checkpoint(PASSIVE)");
    const files = [dbPath, `${dbPath}-wal`].filter(existsSync).map(path => readFileSync(path).toString("latin1"));
    for (const sentinel of sentinels) {
      for (const file of files) expect(file.includes(sentinel)).toBe(false);
      expect(healthText.includes(sentinel)).toBe(false);
      expect(failedText.includes(sentinel)).toBe(false);
      for (const line of logged) expect(line.includes(sentinel)).toBe(false);
    }
    expect(rows()).toHaveLength(1);
  } finally {
    Object.assign(console, saved);
  }
});

test("5: gate refusals get the empty 200; a wrong bound label gets 403; neither stores", async () => {
  const refusedHost = await fetch(`${base}${ROUTE}`, { method: "POST",
    headers: { "Content-Type": "application/json", Host: "evil.example" }, body: JSON.stringify(envelope([record(apiAttrs())])) });
  expect(refusedHost.status).toBe(200);
  expect(await refusedHost.text()).toBe("{}");
  startTailnet();
  const unknownPeer = await postRemote(envelope([record(apiAttrs())]), { "X-Forwarded-For": "198.51.100.7", "X-Dash-Host": "remote-box" });
  expect(unknownPeer.status).toBe(200);
  expect(await unknownPeer.text()).toBe("{}");
  const wrongLabel = await postRemote(envelope([record(apiAttrs())]), { "X-Dash-Host": "other-box" });
  expect(wrongLabel.status).toBe(403);
  const noLabel = await postRemote(envelope([record(apiAttrs())]));
  expect(noLabel.status).toBe(403);
  const badLabel = await post(envelope([record(apiAttrs())]), { "X-Dash-Host": "bad label!" });
  expect(badLabel.status).toBe(403);
  expect(rows()).toHaveLength(0);
  expect(seenCount()).toBe(0);
  const ok = await postRemote(envelope([record(apiAttrs())]), { "X-Dash-Host": "remote-box" });
  expect(ok.status).toBe(200);
  expect(rows().map(row => row.session_key)).toEqual(["remote-box|claude|sess-test-1"]);
  expect((await health()).usage).toMatchObject({ requests: 4, refused: 3, stored: 1 });
  expect((await health()).rejected).toBe(1);
});

test("6: a storage failure answers 503 and commits nothing; a repost counts once", async () => {
  const other = new Database(dbPath);
  other.exec("PRAGMA busy_timeout=2000");
  other.exec("CREATE TRIGGER usage_test_fail BEFORE INSERT ON session_usage BEGIN SELECT RAISE(ABORT,'test'); END");
  const payload = envelope([record(apiAttrs()), record(apiAttrs({ request_id: s("request_id", "req_test_2") }))]);
  const failed = await post(payload);
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: "unavailable" });
  expect(seenCount()).toBe(0);
  expect(rows()).toHaveLength(0);
  other.exec("DROP TRIGGER usage_test_fail");
  other.close();
  expect((await post(payload)).status).toBe(200);
  expect((await post(payload)).status).toBe(200);
  expect(rows()[0].requests).toBe(2);
  const body = await (await fetch(`${base}/healthz`)).json() as { usage: UsageHealth; errors: Record<string, unknown> };
  expect(body.usage).toMatchObject({ requests: 3, failed: 1, stored: 2, records: 2, repeats: 2 });
  expect(Object.keys(body.errors).some(key => key.startsWith("usage store:"))).toBe(true);
});

test("7: usage for an unknown session creates no session, is kept, and expires after 7 days", async () => {
  const before = tableCounts();
  expect((await post(envelope([record(apiAttrs({ "session.id": s("session.id", "sess-test-unknown") }))]))).status).toBe(200);
  expect(tableCounts()).toEqual(before);
  expect(app.db.getSession(localKey("sess-test-unknown"))).toBeFalsy();
  expect(app.db.pruneUsage(clock + DAY)).toBe(0);
  expect(rows()).toHaveLength(1);
  expect(seenCount()).toBe(1);
  expect(app.db.pruneUsage(clock + 7 * DAY + 1)).toBe(0);
  expect(rows()).toHaveLength(0);
  expect(seenCount()).toBe(0);
});

test("7: usage for a known session is not expired", async () => {
  app.db.applyEvent({ host: localHost(), harness: "claude", sessionId: "sess-test-known", kind: "session_start", ts: clock, interactive: true });
  await post(envelope([record(apiAttrs({ "session.id": s("session.id", "sess-test-known") }))]));
  app.db.pruneUsage(clock + 30 * DAY);
  expect(rows().map(row => row.session_key)).toEqual([localKey("sess-test-known")]);
});

test("7: the sweep prunes usage through runLiveness", async () => {
  await post(envelope([record(apiAttrs({ "session.id": s("session.id", "sess-test-sweep") }))]));
  clock += 8 * DAY;
  await app.runLiveness();
  expect(rows()).toHaveLength(0);
});

test("9: truncated, oversized and non-envelope bodies are 400 and store nothing; thousands of records all count", async () => {
  const full = JSON.stringify(envelope([record(apiAttrs())]));
  for (const body of [full.slice(0, full.length - 5), "x".repeat(3 * 1024 * 1024), "[]", "null", '"text"',
    JSON.stringify({ resourceLogs: {} }), JSON.stringify({ resourceLogs: [{ scopeLogs: [1] }] }),
    JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [record(apiAttrs()), "x"] }] }] }),
    JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [{ ...record(apiAttrs()), attributes: { key: "a" } }] }] }] }),
  ]) {
    // keepalive off: the hub answers an oversized body unread, and that connection must not be reused.
    const response = await fetch(`${base}${ROUTE}`, { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: false });
    expect(response.status).toBe(400);
  }
  expect(rows()).toHaveLength(0);
  expect(seenCount()).toBe(0);
  expect((await post({})).status).toBe(200);
  expect((await post(full, { "Content-Type": "text/plain" })).status).toBe(415);
  expect((await post(full, { "Content-Encoding": "gzip" })).status).toBe(415);
  expect((await post(full, { "Content-Encoding": "identity" })).status).toBe(200);
  const many = Array.from({ length: 3000 }, (_, n) => record(apiAttrs({ request_id: s("request_id", `req_test_bulk_${n}`),
    "event.timestamp": null, cost_usd: null, client_request_id: null, duration_ms: null })));
  expect(JSON.stringify(envelope(many)).length).toBeLessThan(2 * 1024 * 1024);
  expect((await post(envelope(many))).status).toBe(200);
  expect(rows()[0].requests).toBe(3001);
  expect((await health()).usage).toMatchObject({ invalid: 11, records: 3001 });
});

test("11: the same request id under two hosts counts once for each", async () => {
  startTailnet("remote-box=192.0.2.10");
  await post(envelope([record(apiAttrs())]));
  await postRemote(envelope([record(apiAttrs())]), { "X-Dash-Host": "remote-box" });
  await postRemote(envelope([record(apiAttrs())]), { "X-Dash-Host": "remote-box" });
  expect(rows().map(row => [row.session_key, row.requests])).toEqual([
    [localKey(), 1], ["remote-box|claude|sess-test-1", 1]].sort((a, b) => a[0]! < b[0]! ? -1 : 1)); // by code unit, as SQLite orders the keys: the host name may be capitalised
});

test("12: usage sends nothing to Telegram and leaves sessions and events unchanged", async () => {
  const calls: string[] = [];
  const bot = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: async request => {
    const method = new URL(request.url).pathname.split("/").at(-1)!;
    calls.push(method);
    if (method === "getMe") return Response.json({ ok: true, result: { id: 1, is_bot: true, username: "dash_test_bot" } });
    if (method === "getWebhookInfo") return Response.json({ ok: true, result: { url: "" } });
    if (method === "getUpdates") { await Bun.sleep(20); return Response.json({ ok: true, result: [] }); }
    return Response.json({ ok: true, result: { message_id: 1 } });
  } });
  try {
    app.close();
    const seeded = new DashDB(dbPath);
    seeded.setSetting("telegram.chat_id", "712345");
    seeded.setSetting("telegram.user_id", "712345");
    seeded.applyEvent({ host: localHost(), harness: "claude", sessionId: "sess-test-1", kind: "session_start", ts: clock, interactive: true });
    seeded.close();
    process.env.DASH_TELEGRAM = "1";
    start({ telegram: { apiBase: `http://127.0.0.1:${bot.port}`, readToken: async () => "123456:tokenaaaa_tokenbbbb_tokencccc_test",
      sleep: async ms => Bun.sleep(Math.min(ms, 10)) } });
    for (let n = 0; n < 200 && !calls.includes("getUpdates"); n++) await Bun.sleep(5);
    const before = tableCounts();
    const withoutUsage = () => { const { usage: _usage, ...rest } = app.db.getSession(localKey())!; return JSON.stringify(rest); };
    const sessionBefore = withoutUsage();
    calls.length = 0;
    expect((await post(envelope([record(apiAttrs())]))).status).toBe(200);
    await Bun.sleep(100);
    expect(calls.filter(method => method !== "getUpdates")).toEqual([]);
    expect(tableCounts()).toEqual(before);
    expect(withoutUsage()).toBe(sessionBefore);
    expect(rows()).toHaveLength(1);
  } finally {
    app.close();
    bot.stop(true);
    start();
  }
});

test("13: a seventeenth model goes to other", async () => {
  const records = Array.from({ length: 18 }, (_, n) => record(apiAttrs({ request_id: s("request_id", `req_test_m${n}`),
    model: s("model", `claude-test-model-${n}`) })));
  await post(envelope(records));
  const models = rows().map(row => row.model);
  expect(models).toHaveLength(17);
  expect(models).toContain("other");
  expect(rows().find(row => row.model === "other")!.requests).toBe(2);
  // A model that already has a row keeps it.
  await post(envelope([record(apiAttrs({ request_id: s("request_id", "req_test_m0b"), model: s("model", "claude-test-model-0") }))]));
  expect(rows().find(row => row.model === "claude-test-model-0")!.requests).toBe(2);
});

test("totals saturate at 2^53 and stay integers", async () => {
  const big = String(2 ** 53);
  const records = Array.from({ length: 3 }, (_, n) => record(apiAttrs({ request_id: s("request_id", `req_test_big${n}`),
    input_tokens: i("input_tokens", big), cost_usd_micros: i("cost_usd_micros", big) })));
  expect((await post(envelope(records))).status).toBe(200);
  expect((await post(envelope([record(apiAttrs({ request_id: s("request_id", "req_test_big_last"), input_tokens: i("input_tokens", 1) }))]))).status).toBe(200);
  const row = rows()[0]!;
  expect(row.requests).toBe(4);
  expect(row.input_tokens).toBe(2 ** 53);
  expect(row.cost_micros).toBe(2 ** 53);
  expect(row.output_tokens).toBe(480);
  const types = app.db["sqlite"].query("SELECT typeof(input_tokens) AS a, typeof(cost_micros) AS b FROM session_usage").get() as { a: string; b: string };
  expect(types).toEqual({ a: "integer", b: "integer" });
});

test("a session's usage sums its models and saturates at 2^53", () => {
  app.db.applyEvent({ host: localHost(), harness: "claude", sessionId: "sess-test-sum", kind: "session_start", ts: clock, interactive: true });
  const insert = app.db["sqlite"].query(`INSERT INTO session_usage (session_key,model,requests,input_tokens,output_tokens,cache_read_tokens,
    cache_creation_tokens,cost_micros,first_at,last_at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const key = localKey("sess-test-sum"), max = 2 ** 53;
  insert.run(key, "claude-test-model-a", 2, max, 3, 2 ** 52, 5, max, clock, clock);
  insert.run(key, "claude-test-model-b", 4, max, 4, 2 ** 52, 6, 1, clock, clock + 1);
  insert.run(key, "claude-test-model-c", 1, 1, 0, 0, 0, max, clock, clock);
  const usage = app.db.getSession(key)!.usage!;
  // Below the limit the sum is exact; at or past it the sum is the limit, never an inexact larger number.
  expect(usage).toMatchObject({ requests: 7, outputTokens: 7, cacheCreationTokens: 11, cacheReadTokens: max,
    inputTokens: max, costMicros: max, lastAt: clock + 1 });
  expect(usage.models.map(model => [model.model, model.inputTokens, model.costMicros])).toEqual([
    ["claude-test-model-a", max, max], ["claude-test-model-c", 1, max], ["claude-test-model-b", max, 1]]);
});

test("13: the key bound deletes the oldest keys but never one younger than a minute", async () => {
  const sqlite = app.db["sqlite"];
  const insert = sqlite.query("INSERT INTO usage_seen (session_key,dedupe_key,seen_at) VALUES (?,?,?)");
  sqlite.transaction(() => { for (let n = 0; n < USAGE_MAX_KEYS; n++) insert.run("old|claude|x", `h:${n}`, clock - 120_000 + (n % 1000)); })();
  // Fresh posts push the table over the bound.
  const payload = envelope([record(apiAttrs()), record(apiAttrs({ request_id: s("request_id", "req_test_2") }))]);
  expect((await post(payload)).status).toBe(200);
  expect(seenCount()).toBe(USAGE_MAX_KEYS + 2);
  expect(app.db.pruneUsage(clock + 30_000)).toBe(2);
  expect(seenCount()).toBe(USAGE_MAX_KEYS);
  expect((sqlite.query("SELECT COUNT(*) AS n FROM usage_seen WHERE session_key=?").get(localKey()) as { n: number }).n).toBe(2);
  // All remaining keys young: an over-bound table keeps them.
  sqlite.exec("UPDATE usage_seen SET seen_at=" + clock);
  sqlite.query("INSERT INTO usage_seen (session_key,dedupe_key,seen_at) VALUES (?,?,?)").run("old|claude|x", "h:extra", clock);
  expect(app.db.pruneUsage(clock + 30_000)).toBe(0);
  expect(seenCount()).toBe(USAGE_MAX_KEYS + 1);
  clock += 30_000;
  expect((await post(payload)).status).toBe(200);
  expect(rows().find(row => row.session_key === localKey())!.requests).toBe(2);
  const body = await health();
  expect(body.usage.repeats).toBe(2);
});

test("13: the unknown-session bound deletes the least recently updated sessions' usage", async () => {
  const sqlite = app.db["sqlite"];
  app.db.applyEvent({ host: localHost(), harness: "claude", sessionId: "sess-test-known", kind: "session_start", ts: clock, interactive: true });
  const insert = sqlite.query(`INSERT INTO session_usage (session_key,model,requests,input_tokens,output_tokens,cache_read_tokens,
    cache_creation_tokens,cost_micros,first_at,last_at) VALUES (?,?,1,1,1,1,1,1,?,?)`);
  sqlite.transaction(() => {
    insert.run(localKey("sess-test-known"), "claude-test-model", clock - 10 * DAY, clock - 10 * DAY);
    for (let n = 0; n < USAGE_MAX_UNKNOWN_SESSIONS + 3; n++) {
      insert.run(`ghost|claude|sess-${n}`, "claude-test-model", clock - n, clock - n);
      insert.run(`ghost|claude|sess-${n}`, "claude-test-model-b", clock - n, clock - n);
    }
  })();
  app.close();
  start();
  clock += 1000;
  await app.runLiveness();
  expect((await health()).usage.pruned).toBe(6);
  const left = (sqlite: Database) => (sqlite.query("SELECT COUNT(DISTINCT session_key) AS n FROM session_usage").get() as { n: number }).n;
  expect(left(app.db["sqlite"])).toBe(USAGE_MAX_UNKNOWN_SESSIONS + 1);
  const keys = new Set(rows().map(row => row.session_key));
  expect(keys.has(localKey("sess-test-known"))).toBe(true);
  expect(keys.has("ghost|claude|sess-0")).toBe(true);
  expect(keys.has(`ghost|claude|sess-${USAGE_MAX_UNKNOWN_SESSIONS + 2}`)).toBe(false);
});

test("14: each answer moves its own counter; a gate refusal moves only rejected", async () => {
  const counters = async () => { const body = await health(); return { ...body.usage, rejected: body.rejected }; };
  const start0 = await counters();
  await fetch(`${base}${ROUTE}`, { method: "POST", headers: { "Content-Type": "application/json", Host: "evil.example" }, body: "{}" });
  expect(await counters()).toEqual({ ...start0, rejected: start0.rejected + 1 });
  const cases: [() => Promise<Response>, keyof UsageHealth, number][] = [
    [() => post({}), "stored", 200],
    [() => post({}, { "X-Dash-Host": "bad label!" }), "refused", 403],
    [() => post("{", {}), "invalid", 400],
    [() => post("{}", { "Content-Type": "text/plain" }), "invalid", 415],
  ];
  for (const [send, counter, status] of cases) {
    const before = await counters();
    expect((await send()).status).toBe(status);
    const after = await counters();
    expect(after[counter]).toBe((before[counter] as number) + 1);
    expect(after.requests).toBe(before.requests + 1);
    expect(after.rejected).toBe(before.rejected);
    const others = (["stored", "refused", "invalid", "failed"] as const).filter(key => key !== counter);
    for (const key of others) expect(after[key]).toBe(before[key]);
  }
  expect((await counters()).lastAt).toBe(clock);
});

test("a failing usage prune is reported and does not stop the sweep", async () => {
  app.db.pruneUsage = () => { throw new Error("synthetic prune failure"); };
  await expect(app.runLiveness()).resolves.toBeUndefined();
  const body = await (await fetch(`${base}/healthz`)).json() as { errors: Record<string, unknown> };
  expect(Object.keys(body.errors)).toContain("usage prune:Error:unknown");
});

// Step 2: usage on the session DTO, the console-only broadcast, and change detection.
class SessionEvents {
  readonly events: Record<string, any>[] = [];
  private buffer = "";
  private readonly decoder = new TextDecoder();
  private constructor(private readonly reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read" | "cancel">) { void this.pump(); }
  static async open() { return new SessionEvents((await fetch(`${base}/api/stream`)).body!.getReader()); }
  private async pump() {
    try {
      while (true) {
        const { value, done } = await this.reader.read();
        if (done) return;
        this.buffer += this.decoder.decode(value, { stream: true });
        let end;
        while ((end = this.buffer.indexOf("\n\n")) >= 0) {
          const frame = this.buffer.slice(0, end); this.buffer = this.buffer.slice(end + 2);
          if (frame.startsWith("event: session\n")) this.events.push(JSON.parse(frame.slice(frame.indexOf("data: ") + 6)));
        }
      }
    } catch { /* closed */ }
  }
  async settle(ms = 150) { await Bun.sleep(ms); return this.events.splice(0); }
  async close() { await this.reader.cancel().catch(() => {}); }
}
const claudeEvent = (sessionId: string, hook = "SessionStart") => fetch(`${base}/ingest/claude`, { method: "POST",
  headers: { "Content-Type": "application/json", "X-Dash-Entrypoint": "cli" },
  body: JSON.stringify({ hook_event_name: hook, session_id: sessionId, cwd: "/synthetic/project" }) });
const sessionsApi = async () => ((await (await fetch(`${base}/api/sessions`)).json()) as { sessions: Record<string, any>[] }).sessions;

test("8: usage appears in /api/sessions and getSession, and is absent for a session with none", async () => {
  await claudeEvent("sess-test-1");
  await claudeEvent("sess-test-none");
  const empty = (await sessionsApi()).find(row => row.sessionId === "sess-test-1")!;
  expect("usage" in empty).toBe(false);
  await post(envelope([record(apiAttrs()),
    record(apiAttrs({ request_id: s("request_id", "req_test_2"), model: s("model", "claude-test-model-b"), cost_usd_micros: i("cost_usd_micros", 5000) }))]));
  const list = await sessionsApi();
  expect("usage" in list.find(row => row.sessionId === "sess-test-none")!).toBe(false);
  const usage = list.find(row => row.sessionId === "sess-test-1")!.usage;
  expect(usage).toEqual({ requests: 2, inputTokens: 6, outputTokens: 240, cacheReadTokens: 40000, cacheCreationTokens: 1000,
    costMicros: 6723, lastAt: clock, models: [
      { model: "claude-test-model-b", requests: 1, inputTokens: 3, outputTokens: 120, cacheReadTokens: 20000, cacheCreationTokens: 500, costMicros: 5000 },
      { model: "claude-test-model", requests: 1, inputTokens: 3, outputTokens: 120, cacheReadTokens: 20000, cacheCreationTokens: 500, costMicros: 1723 }] });
  expect(app.db.getSession(localKey())!.usage).toEqual(usage);
});

test("8: the list issues one usage query however many sessions there are", async () => {
  for (let n = 0; n < 12; n++) {
    await claudeEvent(`sess-test-many-${n}`);
    await post(envelope([record(apiAttrs({ "session.id": s("session.id", `sess-test-many-${n}`) }))]));
  }
  const sqlite = app.db["sqlite"];
  const original = sqlite.query.bind(sqlite);
  let usageQueries = 0;
  sqlite.query = ((sql: string) => { if (sql.includes("session_usage")) usageQueries++; return original(sql); }) as typeof sqlite.query;
  try {
    const list = app.db.listSessions();
    expect(list).toHaveLength(12);
    expect(list.every(session => session.usage?.requests === 1)).toBe(true);
    expect(usageQueries).toBe(1);
  } finally { sqlite.query = original; }
});

test("3/12: a usage post emits one forced console event per touched known session, none for unknown sessions or repeats", async () => {
  await claudeEvent("sess-test-1");
  await claudeEvent("sess-test-2");
  const stream = await SessionEvents.open();
  try {
    await stream.settle();
    await post(envelope([record(apiAttrs()), record(apiAttrs({ request_id: s("request_id", "req_test_2") })),
      record(apiAttrs({ "session.id": s("session.id", "sess-test-2"), request_id: s("request_id", "req_test_3") })),
      record(apiAttrs({ "session.id": s("session.id", "sess-test-unknown"), request_id: s("request_id", "req_test_4") }))]));
    const sent = await stream.settle();
    expect(sent.map(event => event.sessionId).sort()).toEqual(["sess-test-1", "sess-test-2"]);
    expect(sent.find(event => event.sessionId === "sess-test-1")!.usage.requests).toBe(2);
    await post(envelope([record(apiAttrs())]));
    expect(await stream.settle()).toEqual([]);
    // An ordinary event that changes nothing else is not re-sent because usage changed.
    await post(envelope([record(apiAttrs({ request_id: s("request_id", "req_test_5") }))]));
    expect((await stream.settle()).length).toBe(1);
    app.db["sqlite"].query("UPDATE session_usage SET requests=requests+10 WHERE session_key=?").run(localKey());
    expect((await claudeEvent("sess-test-1", "Notification")).status).toBe(200);
    const after = await stream.settle();
    for (const event of after) expect(event.usage.requests).toBe(13);
    const again = await claudeEvent("sess-test-1", "Notification");
    expect(again.status).toBe(200);
    app.db["sqlite"].query("UPDATE session_usage SET requests=requests+1 WHERE session_key=?").run(localKey());
    expect((await claudeEvent("sess-test-1", "Notification")).status).toBe(200);
    expect(await stream.settle()).toEqual([]);
  } finally { await stream.close(); }
});

test("7: usage for an unknown session shows once that session is created", async () => {
  const stream = await SessionEvents.open();
  try {
    await stream.settle();
    await post(envelope([record(apiAttrs({ "session.id": s("session.id", "sess-test-later") }))]));
    expect(await stream.settle()).toEqual([]);
    expect(app.db.getSession(localKey("sess-test-later"))).toBeFalsy();
    await claudeEvent("sess-test-later");
    const created = (await stream.settle()).find(event => event.sessionId === "sess-test-later")!;
    expect(created.usage).toMatchObject({ requests: 1, costMicros: 1723 });
    expect((await sessionsApi()).find(row => row.sessionId === "sess-test-later")!.usage.requests).toBe(1);
  } finally { await stream.close(); }
});
