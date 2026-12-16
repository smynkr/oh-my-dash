import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createDashServer } from "../src/server.ts";
import { localHost } from "../src/normalize.ts";
import type { SessionWithCapabilities } from "../src/capabilities.ts";

type App = ReturnType<typeof createDashServer>;
let app: App | undefined;
let base = "";
let tailnetBase = "";
let nowMs = 1_000_000;
let originalEnv: Record<string, string | undefined>;
const sid = "synthetic_session";
const envNames = ["DASH_REPLIES", "DASH_APPROVALS", "DASH_ALLOWED_HOSTS", "DASH_ALLOWED_PEERS", "DASH_TAILNET_PORT",
  "DASH_TELEGRAM", "DASH_TG_TOPICS", "DASH_JUDGE", "DASH_HOST"];
const remoteHeaders = { Host: "dash.tailnet.test", "X-Forwarded-For": "192.0.2.10" };
const hookHeaders = { "Content-Type": "application/json", "X-Dash-Entrypoint": "cli" };
const toolInput = JSON.stringify({ command: "rm -rf build", description: "Clean the build" });
const inputHash = createHash("sha256").update(toolInput, "utf8").digest("hex");
const approvalId = (n = 0) => `${"a".repeat(42)}${"ABCDEFGHIJ"[n]}`;
const registration = (overrides: Record<string, unknown> = {}) => ({
  sessionId: sid, invocationId: approvalId(), toolName: "Bash", toolInput, inputHash,
  cwd: "/synthetic/project", permissionMode: "default", timeoutMs: 60_000, ...overrides,
});

beforeEach(() => {
  originalEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  for (const name of envNames) process.env[name] = "";
  nowMs = 1_000_000;
});

afterEach(() => {
  app?.close();
  app = undefined;
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

function setup(options: { approvals?: boolean; replies?: boolean; tailnet?: boolean; peers?: string } = {}) {
  process.env.DASH_REPLIES = options.replies === false ? "" : "1";
  process.env.DASH_APPROVALS = options.approvals === false ? "" : "1";
  process.env.DASH_ALLOWED_HOSTS = options.tailnet ? "dash.tailnet.test" : "";
  process.env.DASH_ALLOWED_PEERS = options.peers ?? (options.tailnet ? "192.0.2.10" : "");
  app = createDashServer({ port: 0, tailnetPort: options.tailnet ? 0 : undefined, dataPath: ":memory:", backfill: false,
    liveness: false, now: () => nowMs });
  base = `http://127.0.0.1:${app.server.port}`;
  tailnetBase = options.tailnet ? `http://127.0.0.1:${app.tailnetServer!.port}` : "";
}

const seed = (host = localHost()) =>
  app!.db.applyEvent({ host, harness: "claude", sessionId: sid, kind: "session_start", ts: nowMs, interactive: true });
const localKey = () => `${localHost()}|claude|${sid}`;
const register = (body: unknown = registration(), headers: Record<string, string> = hookHeaders, root = base) =>
  fetch(root + "/approval/register", { method: "POST", headers, body: JSON.stringify(body) });
const waitFor = (id = approvalId(), headers: Record<string, string> = hookHeaders, root = base) =>
  fetch(root + `/approval/wait?session=${sid}&approval=${id}&wait=1`, { headers });
const cancel = (id = approvalId(), session = sid, headers: Record<string, string> = hookHeaders, root = base) =>
  fetch(root + `/approval/cancel?session=${session}&approval=${id}`, { method: "DELETE", headers });
const decide = (key: string, body: unknown, options: { release?: boolean; root?: string; origin?: string; headers?: Record<string, string> } = {}) =>
  fetch((options.root ?? base) + `/api/sessions/${encodeURIComponent(key)}/approval${options.release ? "/release" : ""}`, {
    method: "POST", headers: { Origin: options.origin ?? base, "Content-Type": "application/json", ...options.headers },
    body: JSON.stringify(body),
  });
const ingestClaude = (body: Record<string, unknown>) => fetch(base + "/ingest/claude", {
  method: "POST", headers: hookHeaders, body: JSON.stringify({ session_id: sid, cwd: "/synthetic/project", ...body }),
});
const sessionApprovals = async () => {
  const listed = await (await fetch(base + "/api/sessions")).json() as { sessions: SessionWithCapabilities[] };
  return listed.sessions.find(session => session.key === localKey())?.approvals;
};
const approveCapability = async () => {
  const listed = await (await fetch(base + "/api/sessions")).json() as { sessions: SessionWithCapabilities[] };
  return listed.sessions.find(session => session.key === localKey())?.capabilities.actions.approve;
};
const health = async () => (await (await fetch(base + "/healthz")).json() as { approvals: Record<string, unknown> }).approvals;
const auditRows = () => app!.db.sqlite.query(
  "SELECT source,actor,listener,outcome,text_redacted AS text FROM reply_audit ORDER BY id").all() as Record<string, string>[];

test("remote approvals stay off unless both DASH_APPROVALS and DASH_REPLIES are on", async () => {
  for (const options of [{ approvals: false }, { replies: false }]) {
    setup(options);
    seed();
    expect((await register()).status).toBe(404);
    expect((await waitFor()).status).toBe(404);
    expect((await cancel()).status).toBe(404);
    expect((await decide(localKey(), { approvalId: approvalId(), decision: "allow", inputHash })).status).toBe(404);
    expect((await decide(localKey(), { approvalId: approvalId() }, { release: true })).status).toBe(404);
    expect(await health()).toEqual({ enabled: false });
    expect(await sessionApprovals()).toBeUndefined();
    expect(await approveCapability()).toMatchObject({ status: "unavailable" });
    app!.close(); app = undefined;
  }
});

test("hook registration requires the CLI entrypoint, this host, a Claude session and an exact body", async () => {
  setup();
  expect((await register(registration(), { ...hookHeaders, "X-Dash-Entrypoint": "sdk" })).status).toBe(403);
  expect((await register(registration(), { "Content-Type": "application/json" })).status).toBe(403);
  expect((await register(registration(), { ...hookHeaders, "X-Dash-Host": "other-host" })).status).toBe(403);
  expect((await register(registration(), { ...hookHeaders, "X-Dash-Harness": "omp" })).status).toBe(400);
  expect((await register(registration(), { ...hookHeaders, "Content-Type": "text/plain" })).status).toBe(415);
  expect((await register())).toMatchObject({ status: 404 });
  seed();
  for (const body of [
    { ...registration(), extra: true },
    registration({ invocationId: "short" }),
    registration({ sessionId: "bad session" }),
    registration({ toolName: "Bash tool" }),
    registration({ toolInput: { command: "ls" } }),
    registration({ permissionMode: "plan-mode" }),
    registration({ cwd: "x".repeat(4097) }),
    registration({ timeoutMs: "60000" }),
    registration({ timeoutMs: 9_999 }),
    registration({ timeoutMs: 3_600_001 }),
    registration({ inputHash: "0".repeat(64) }),
  ]) expect((await register(body)).status).toBe(400);
  const created = await register(registration({ cwd: null, permissionMode: null }));
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ approvalId: approvalId(), expiresAt: nowMs + 55_000 });
  expect((await register()).status).toBe(409);
  expect(await sessionApprovals()).toEqual([{ id: approvalId(), toolName: "Bash", toolInput, inputHash, cwd: null,
    permissionMode: null, createdAt: nowMs, expiresAt: nowMs + 55_000 }]);
  // The hub cannot see which hosts installed the hook, so the control reports the opt-in, not support.
  expect(await approveCapability()).toMatchObject({ status: "unknown", code: "claude_approval_opt_in" });
});

test("ended and non-Claude sessions cannot register approvals", async () => {
  setup();
  app!.db.applyEvent({ host: localHost(), harness: "omp", sessionId: sid, kind: "session_start", ts: nowMs, interactive: true });
  expect((await register()).status).toBe(404);
  seed();
  app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: sid, kind: "session_end", ts: ++nowMs, interactive: true });
  expect((await register()).status).toBe(404);
});

test("a console decision is exact, audited first, delivered once and cannot be replayed", async () => {
  setup();
  seed();
  expect((await register()).status).toBe(201);
  const key = localKey();
  expect((await waitFor()).status).toBe(204);
  for (const body of [
    { approvalId: approvalId(), decision: "allow" },
    { approvalId: approvalId(), decision: "always", inputHash },
    { approvalId: approvalId(), decision: "allow", inputHash: inputHash.toUpperCase() },
    { approvalId: approvalId(), decision: "allow", inputHash, extra: 1 },
    { approvalId: "short", decision: "allow", inputHash },
  ]) expect((await decide(key, body)).status).toBe(400);
  expect((await decide(key, { approvalId: approvalId(), decision: "allow", inputHash }, { origin: "http://evil.test" })).status).toBe(403);
  expect((await decide(`${localHost()}|claude|other`, { approvalId: approvalId(), decision: "allow", inputHash })).status).toBe(404);
  expect((await decide(key, { approvalId: approvalId(1), decision: "allow", inputHash })).status).toBe(404);
  const stale = await decide(key, { approvalId: approvalId(), decision: "allow", inputHash: "0".repeat(64) });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: "hash_mismatch" });
  expect(auditRows()).toEqual([]);
  const allowed = await decide(key, { approvalId: approvalId(), decision: "allow", inputHash });
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toEqual({ ok: true });
  expect((await decide(key, { approvalId: approvalId(), decision: "deny", inputHash })).status).toBe(409);
  const delivered = await waitFor();
  expect(delivered.status).toBe(200);
  expect(delivered.headers.get("cache-control")).toBe("no-store");
  expect(await delivered.json()).toEqual({ decision: "allow", inputHash });
  expect((await waitFor()).status).toBe(410);
  expect(auditRows()).toEqual([{ source: "web", actor: "web:loopback", listener: "loopback", outcome: "approval_allow",
    text: `approval:allow:Bash:sha256:${inputHash.slice(0, 16)}` }]);
  expect(JSON.stringify(auditRows())).not.toContain("rm -rf");
  expect(await sessionApprovals()).toEqual([]);
  expect(await health()).toMatchObject({ enabled: true, pending: 0, registered: 1, decided: 1, delivered: 1, refused: 0 });
});

test("deny is delivered, and release or cancel leave the prompt to the terminal", async () => {
  setup();
  seed();
  const key = localKey();
  expect((await register()).status).toBe(201);
  expect((await decide(key, { approvalId: approvalId(), decision: "deny", inputHash })).status).toBe(200);
  expect(await (await waitFor()).json()).toEqual({ decision: "deny", inputHash });

  expect((await register(registration({ invocationId: approvalId(1) }))).status).toBe(201);
  expect((await decide(key, { approvalId: approvalId(1) }, { release: true })).status).toBe(200);
  expect((await decide(key, { approvalId: approvalId(1) }, { release: true })).status).toBe(409);
  expect((await waitFor(approvalId(1))).status).toBe(410);

  expect((await register(registration({ invocationId: approvalId(2) }))).status).toBe(201);
  expect((await cancel(approvalId(2), "other_session")).status).toBe(409);
  expect((await cancel(approvalId(3))).status).toBe(409);
  expect((await cancel(approvalId(2))).status).toBe(200);
  expect((await waitFor(approvalId(2))).status).toBe(410);
  expect((await decide(key, { approvalId: approvalId(2), decision: "allow", inputHash })).status).toBe(409);
  expect(auditRows().map(row => row.outcome)).toEqual(["approval_deny", "approval_release"]);
  expect(await health()).toMatchObject({ pending: 0, registered: 3, decided: 1, released: 1, cancelled: 1, delivered: 1 });
});

test("an audit failure applies nothing and leaves the approval pending", async () => {
  setup();
  seed();
  expect((await register()).status).toBe(201);
  const db = app!.db as unknown as { insertAudit: (...args: unknown[]) => number };
  const insertAudit = db.insertAudit;
  db.insertAudit = () => { throw new Error("synthetic full disk"); };
  const refused = await decide(localKey(), { approvalId: approvalId(), decision: "allow", inputHash });
  expect(refused.status).toBe(503);
  expect(await refused.json()).toEqual({ error: "audit_failed" });
  expect((await waitFor()).status).toBe(204);
  db.insertAudit = insertAudit;
  expect((await decide(localKey(), { approvalId: approvalId(), decision: "allow", inputHash })).status).toBe(200);
});

test("per-session and expiry limits hold", async () => {
  setup();
  seed();
  for (let n = 0; n < 8; n++) expect((await register(registration({ invocationId: approvalId(n) }))).status).toBe(201);
  const limited = await register(registration({ invocationId: approvalId(8) }));
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: "session_limit" });
  nowMs += 55_000;
  expect((await decide(localKey(), { approvalId: approvalId(), decision: "allow", inputHash })).status).toBe(409);
  // The refused decision ended the expired request at once instead of waiting for the heartbeat sweep.
  expect(await health()).toMatchObject({ pending: 0, expired: 8 });
  expect(await sessionApprovals()).toEqual([]);
  expect((await waitFor()).status).toBe(410);
  expect((await register(registration({ invocationId: approvalId(8) }))).status).toBe(201);
});

test("a turn boundary resolves earlier approvals after a short grace, and an ended session resolves all", async () => {
  setup();
  seed();
  expect((await register()).status).toBe(201);
  nowMs += 1_000;
  expect((await ingestClaude({ hook_event_name: "Stop", last_assistant_message: "synthetic response" })).status).toBe(200);
  expect((await sessionApprovals())?.map(approval => approval.id)).toEqual([approvalId()]);
  nowMs += 2_000;
  expect((await ingestClaude({ hook_event_name: "UserPromptSubmit", prompt: "synthetic prompt" })).status).toBe(200);
  expect(await sessionApprovals()).toEqual([]);
  expect((await waitFor()).status).toBe(410);
  expect((await decide(localKey(), { approvalId: approvalId(), decision: "allow", inputHash })).status).toBe(409);

  expect((await register(registration({ invocationId: approvalId(1) }))).status).toBe(201);
  expect((await ingestClaude({ hook_event_name: "SessionEnd", reason: "exit" })).status).toBe(200);
  expect((await waitFor(approvalId(1))).status).toBe(410);
  expect(await health()).toMatchObject({ pending: 0, resolved: 2 });
});

test("tailnet approvals bind the peer's host label and record the peer as the actor", async () => {
  setup({ tailnet: true, peers: "peer-a=192.0.2.10,peer-b=192.0.2.11" });
  seed("peer-a");
  const peerA = { ...hookHeaders, ...remoteHeaders, "X-Dash-Host": "peer-a" };
  const peerB = { ...peerA, "X-Forwarded-For": "192.0.2.11", "X-Dash-Host": "peer-b" };
  expect((await register(registration(), { ...peerA, "X-Dash-Host": "peer-b" }, tailnetBase)).status).toBe(403);
  expect((await register(registration(), { ...peerA, "X-Dash-Host": localHost() }, tailnetBase)).status).toBe(403);
  expect((await register(registration(), peerA, tailnetBase)).status).toBe(201);
  expect((await waitFor(approvalId(), peerB, tailnetBase)).status).toBe(410);
  expect((await cancel(approvalId(), sid, peerB, tailnetBase)).status).toBe(409);
  const key = `peer-a|claude|${sid}`;
  const remote = { root: tailnetBase, origin: "https://dash.tailnet.test", headers: remoteHeaders };
  expect((await decide(key, { approvalId: approvalId(), decision: "allow", inputHash }, { ...remote, origin: base })).status).toBe(403);
  expect((await decide(key, { approvalId: approvalId(), decision: "allow", inputHash }, remote)).status).toBe(200);
  expect(await (await waitFor(approvalId(), peerA, tailnetBase)).json()).toEqual({ decision: "allow", inputHash });
  expect(auditRows()).toEqual([{ source: "web", actor: "web:peer-a", listener: "tailnet", outcome: "approval_allow",
    text: `approval:allow:Bash:sha256:${inputHash.slice(0, 16)}` }]);
});
