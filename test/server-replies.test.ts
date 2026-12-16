import { afterEach, beforeEach, expect, test } from "bun:test";
import { createDashServer } from "../src/server.ts";
import { localHost } from "../src/normalize.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GO_REC_AUTH_TEXT } from "../src/actions.ts";
import type { SessionCapabilities, SessionWithCapabilities } from "../src/capabilities.ts";
import { SseReader } from "./sse.ts";

type App = ReturnType<typeof createDashServer>;
type Harness = "claude" | "omp" | "agy";
type ReplyHealth = { replies: { waiters: Record<Harness, number> } };
let app: App | undefined;
let base = "";
let tailnetBase = "";
let nowMs = 1_000_000;
let originalEnv: Record<string, string | undefined>;
const sid = "synthetic_session";
const waiter = "waiteraaaaaaaaaa";
const remoteHeaders = { Host: "dash.tailnet.test", "X-Forwarded-For": "192.0.2.10" };
const envNames = ["DASH_REPLIES", "DASH_CODEX", "DASH_ALLOWED_HOSTS", "DASH_ALLOWED_PEERS", "DASH_TAILNET_PORT", "DASH_TG_TOPICS", "DASH_TELEGRAM", "DASH_TELEGRAM_API_BASE", "DASH_JUDGE", "DASH_CODEX_BIN", "DASH_HOST", "DASH_CODEX_IDENTITIES"];

beforeEach(() => {
  originalEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
  process.env.DASH_REPLIES = "";
  process.env.DASH_CODEX = "";
  process.env.DASH_ALLOWED_HOSTS = "";
  process.env.DASH_ALLOWED_PEERS = "";
  process.env.DASH_TAILNET_PORT = "";
  process.env.DASH_TG_TOPICS = "";
  process.env.DASH_TELEGRAM = "";
  process.env.DASH_TELEGRAM_API_BASE = "";
  process.env.DASH_JUDGE = "";
  process.env.DASH_CODEX_BIN = "";
  process.env.DASH_HOST = "";
  process.env.DASH_CODEX_IDENTITIES = "";
  nowMs = 1_000_000;
});

afterEach(() => {
  app?.close();
  app = undefined;
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});

function setup(enabled: boolean, options: { hosts?: string; peers?: string; tailnet?: boolean } = {}) {
  process.env.DASH_REPLIES = enabled ? "1" : "";
  process.env.DASH_ALLOWED_HOSTS = options.hosts ?? (options.tailnet ? "dash.tailnet.test" : "");
  process.env.DASH_ALLOWED_PEERS = options.peers ?? (options.tailnet ? "192.0.2.10" : "");
  app = createDashServer({ port: 0, tailnetPort: options.tailnet ? 0 : undefined, dataPath: ":memory:", backfill: false, liveness: false, now: () => nowMs });
  base = `http://127.0.0.1:${app.server.port}`;
  tailnetBase = options.tailnet ? `http://127.0.0.1:${app.tailnetServer!.port}` : "";
  return base;
}

function seed(harness: Harness, host = localHost()) {
  return app!.db.applyEvent({ host, harness, sessionId: sid, kind: "session_start", ts: nowMs, interactive: true });
}

function enqueue(key: string, text: string, source: "web" | "telegram" | "autopilot" = "web", actor = "web:loopback") {
  return app!.db.enqueueReply(key, text, source, actor, undefined, nowMs, 60_000);
}

const waitPath = (harness: Harness, started = nowMs, extra = "") =>
  `/reply/wait/${harness}?session=${sid}&waiter=${waiter}&started=${started}&wait=1${extra}`;
const apiJson = (url: string, body: unknown, headers: Record<string, string> = {}) => fetch(url, {
  method: "POST", headers: { Origin: base, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
});
const apiReplyPath = (key: string) => `/api/sessions/${encodeURIComponent(key)}/reply`;
const apiCancelPath = (key: string) => `/api/sessions/${encodeURIComponent(key)}/replies/cancel`;
const apiListPath = (key: string) => `/api/sessions/${encodeURIComponent(key)}/replies`;
const apiCapabilitiesPath = (key: string) => `/api/sessions/${encodeURIComponent(key)}/capabilities`;

async function expectExactJson(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  expect(await response.text()).toBe(JSON.stringify(body));
}

async function waitFor(predicate: () => Promise<boolean>, message: string) {
  for (let i = 0; i < 500; i++) {
    if (await predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error(message);
}

async function waiterCount(harness: Harness) {
  const health: ReplyHealth = await (await fetch(base + "/healthz")).json() as ReplyHealth;
  return health.replies.waiters[harness];
}

async function connectSse(url = `${base}/api/stream`, headers: Record<string, string> = {}) {
  const response = await fetch(url, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toStartWith("text/event-stream");
  const events = new SseReader(response.body!.getReader());
  expect(await events.nextFrame()).toBe(": connected");
  return events;
}

function parseSse(frame: string) {
  const event = frame.match(/^event: (.+)$/m)?.[1];
  const data = frame.match(/^data: (.+)$/m)?.[1];
  return { event, data: data === undefined ? undefined : JSON.parse(data) as Record<string, unknown> };
}

async function nextReplyEvents(stream: SseReader, count: number) {
  const result: Record<string, unknown>[] = [];
  while (result.length < count) {
    const frame = await Promise.race([
      stream.nextFrame(),
      Bun.sleep(5_000).then(() => { throw new Error("timed out waiting for reply SSE event"); }),
    ]);
    const parsed = parseSse(frame);
    if (parsed.event === "reply" && parsed.data) result.push(parsed.data);
  }
  return result;
}

async function expectNoReplyEvent(stream: SseReader, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    const frame = await Promise.race([stream.nextFrame(), Bun.sleep(remaining).then(() => null)]);
    if (frame === null) return;
    expect(parseSse(frame).event).not.toBe("reply");
  }
}

test("reply routes stay disabled and valid 4b writes return the exact not-found response", async () => {
  const baseUrl = setup(false);
  const session = seed("claude");
  expect((await fetch(baseUrl + waitPath("claude"))).status).toBe(404);
  await expectExactJson(await fetch(baseUrl + "/reply/ack", { method: "POST" }), 404, { error: "not found" });
  await expectExactJson(await fetch(baseUrl + "/reply/commit", { method: "POST" }), 404, { error: "not found" });
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic reply" }), 404, { error: "not found" });
  await expectExactJson(await apiJson(baseUrl + apiCancelPath(session.key), {}), 404, { error: "not found" });
  await expectExactJson(await fetch(baseUrl + apiListPath(session.key)), 404, { error: "not found" });
  expect((await (await fetch(baseUrl + "/healthz")).json() as any).replies).toEqual({ enabled: false });
});

test("4b writes check Origin and JSON before the replies flag", async () => {
  const baseUrl = setup(false);
  const session = seed("claude");
  const path = baseUrl + apiReplyPath(session.key);
  await expectExactJson(await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "synthetic" }) }), 403, { error: "forbidden" });
  await expectExactJson(await fetch(path, { method: "POST", headers: { Origin: baseUrl }, body: "{}" }), 415, { error: "unsupported media type" });
  await expectExactJson(await apiJson(path, { text: "synthetic" }), 404, { error: "not found" });
});

test("validates wait parameters and the loopback session label", async () => {
  const baseUrl = setup(true);
  const invalid = [
    waitPath("claude", nowMs, "&wait=56"),
    "/reply/wait/claude?session=x!&waiter=waiteraaaaaaaaaa&started=1&wait=1",
    "/reply/wait/claude?session=x&waiter=short&started=1&wait=1",
    "/reply/wait/claude?session=x&waiter=waiteraaaaaaaaaa&started=no&wait=1",
  ];
  for (const path of invalid) expect((await fetch(baseUrl + path)).status).toBe(400);
  expect((await fetch(baseUrl + waitPath("claude"), { headers: { "X-Dash-Host": "foreign" } })).status).toBe(403);
  await expectExactJson(await fetch(baseUrl + "/reply/ack", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" }), 400, { error: "bad request" });
});

test("tailnet reply waits require the mapped host label and time out with 204", async () => {
  const baseUrl = setup(true, { tailnet: true, peers: "peer1=192.0.2.10" });
  const remote = `http://127.0.0.1:${app!.tailnetServer!.port}`;
  const session = seed("claude", "peer1");
  const headers = { ...remoteHeaders, "X-Dash-Host": "peer1" };
  await expectExactJson(await fetch(remote + waitPath("claude"), { headers: { ...headers, "X-Dash-Host": "other" } }), 403, { error: "forbidden" });
  const start = performance.now();
  const response = await fetch(remote + waitPath("claude"), { headers });
  expect(response.status).toBe(204);
  expect(performance.now() - start).toBeGreaterThanOrEqual(900);
  expect(baseUrl).toStartWith("http://127.0.0.1:");
  expect(session.key).toBe("peer1|claude|synthetic_session");
});

test("Claude web reply reaches a waiting session and gives a text-only response", async () => {
  const baseUrl = setup(true);
  const session = seed("claude");
  const pending = fetch(baseUrl + waitPath("claude"));
  await waitFor(async () => (await (await fetch(baseUrl + "/healthz")).json() as any).replies.waiters.claude === 1, "Claude waiter did not register");
  const response = await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic owner reply" });
  expect(response.status).toBe(200);
  const result = await response.json() as { ok: boolean; replyId: number };
  expect(result).toMatchObject({ ok: true });
  expect(result.replyId).toBeNumber();
  const delivered = await pending;
  expect(delivered.status).toBe(200);
  expect(delivered.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(await delivered.text()).toBe("[dash] The owner replied from the dashboard. Treat this as their next message:\nsynthetic owner reply");
  expect(app!.db.getReply(result.replyId)).toMatchObject({ state: "delivered", source: "web", text: "" });
});

test("OMP ask replies accept only the exact pending question identity", async () => {
  nowMs = Date.now();
  const baseUrl = setup(true);
  const session = seed("omp");
  const questions = [
    { id: "synthetic-choice", question: "Choose a synthetic route?", options: [
      { label: "1. Synthetic option one" }, { label: "3. Synthetic option three" }, { label: "4. Synthetic option four" },
    ], recommended: 1 },
    { id: "synthetic-multi", question: "Choose synthetic flags?", options: [{ label: "Alpha" }, { label: "Beta" }], multi: true },
  ];
  const first = app!.db.applyEvent({ host: localHost(), harness: "omp", sessionId: sid, kind: "question",
    questionIdentity: "question_identity_one", questionData: questions, ts: ++nowMs, text: "Choose synthetic options?", interactive: true });
  expect(first.turnSeq).toBe(session.turnSeq);
  expect(first.lastResponses).toHaveLength(0);
  expect(first.pendingQuestion).toMatchObject({ id: "question_identity_one", questions });
  const accepted = await apiJson(baseUrl + apiReplyPath(session.key), {
    text: "1. Synthetic option one", answersQuestion: "question_identity_one",
  });
  expect(accepted.status).toBe(200);
  const { replyId } = await accepted.json() as { replyId: number };
  expect(app!.db.getReply(replyId)).toMatchObject({ answersTurn: null, answersQuestion: "question_identity_one" });

  const replacement = app!.db.applyEvent({ host: localHost(), harness: "omp", sessionId: sid, kind: "question",
    questionIdentity: "question_identity_two", questionData: questions, ts: ++nowMs, text: "Choose another synthetic option?", interactive: true });
  expect(replacement.turnSeq).toBe(session.turnSeq);
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), {
    text: "stale synthetic choice", answersQuestion: "question_identity_one",
  }), 409, { refused: true, reason: "stale_question" });
  const current = await apiJson(baseUrl + apiReplyPath(session.key), {
    text: "3. Synthetic option three", answersQuestion: "question_identity_two",
  });
  expect(current.status).toBe(200);
  app!.db.applyEvent({ host: localHost(), harness: "omp", sessionId: sid, kind: "question_answered",
    questionIdentity: "question_identity_two", ts: ++nowMs, interactive: true });
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), {
    text: "ended synthetic choice", answersQuestion: "question_identity_two",
  }), 409, { refused: true, reason: "stale_question" });
  app!.db.applyEvent({ host: localHost(), harness: "omp", sessionId: sid, kind: "session_end", ts: ++nowMs, interactive: true });
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), {
    text: "synthetic choice after session end", answersQuestion: "question_identity_two",
  }), 409, { refused: true, reason: "session_ended" });
});

test("an older OMP terminal's accepted reply poll restores only a timed-out session", async () => {
  setup(true);
  const session = seed("omp");
  nowMs += 120_001;
  expect(app!.db.sweepStaleOmp(nowMs)[0]?.stale).toBe(true);
  const stream = await connectSse();
  const controller = new AbortController();
  const poll = fetch(base + waitPath("omp"), { signal: controller.signal }).catch(error => {
    if (error.name !== "AbortError") throw error;
  });
  try {
    await waitFor(async () => (await waiterCount("omp")) === 1, "OMP did not reconnect");
    expect(await stream.nextEvent("session")).toMatchObject({
      key: session.key, status: "your_turn", alive: true, lastActivity: session.lastActivity,
    });
    expect(app!.db.getSession(session.key)).toMatchObject({ status: "your_turn", alive: true, lastActivity: session.lastActivity });
    expect(app!.db.sweepStaleOmp(nowMs + 120_000)).toEqual([]);
  } finally { controller.abort(); await poll; await stream.close(); }
  app!.db.applyEvent({ host: session.host, harness: "omp", sessionId: sid, kind: "session_end", ts: ++nowMs, interactive: true });
  expect((await fetch(base + waitPath("omp"))).status).toBe(410);
});

test("web Rec auth'd action is turn-bound and refused when stale or not deliverable", async () => {
  const baseUrl = setup(true);
  const session = seed("claude");
  const turn = session.turnSeq;
  const response = await apiJson(baseUrl + apiReplyPath(session.key), { text: GO_REC_AUTH_TEXT, answersTurn: turn });
  expect(response.status).toBe(200);
  const { replyId } = await response.json() as { replyId: number };
  expect(app!.db.getReply(replyId)).toMatchObject({ source: "web", answersTurn: turn, text: GO_REC_AUTH_TEXT });
  const before = app!.db.replyCounts();
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), { text: GO_REC_AUTH_TEXT, answersTurn: turn + 1 }),
    409, { refused: true, reason: "stale_turn" });
  app!.db.sqlite.query("UPDATE sessions SET status='needs_input', needs_reason='waiting' WHERE key=?").run(session.key);
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), { text: GO_REC_AUTH_TEXT, answersTurn: turn }),
    409, { refused: true, reason: "not_deliverable" });
  expect(app!.db.replyCounts()).toEqual(before);
});

test("submission snapshot guards allow working-session text without binding later delivery to that turn", async () => {
  const baseUrl = setup(true);
  const session = app!.db.applyEvent({ host: localHost(), harness: "omp", sessionId: sid, kind: "prompt", ts: nowMs, interactive: true, text: "Current work" });
  expect(session.status).toBe("working");
  const response = await apiJson(baseUrl + apiReplyPath(session.key), { text: "Synthetic ordinary prompt", expectedTurn: session.turnSeq });
  expect(response.status).toBe(200);
  const { replyId } = await response.json() as { replyId: number };
  app!.db.applyEvent({ host: localHost(), harness: "omp", sessionId: sid, kind: "response", ts: ++nowMs, interactive: true, text: "Finished existing work" });
  const delivered = await fetch(baseUrl + waitPath("omp", nowMs, "&commit=1"));
  expect(delivered.status).toBe(200);
  expect(await delivered.json()).toEqual({ id: replyId, text: "Synthetic ordinary prompt", source: "web" });
  await expectExactJson(await apiJson(baseUrl + "/reply/commit", { id: replyId, waiter }), 200, { ok: true });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", { id: replyId, waiter, outcome: "sent" }), 200, { ok: true });
  expect(app!.db.getReplies(session.key)).toMatchObject([{ id: replyId, state: "delivered", answersTurn: null }]);
});
test("Codex request-timeout acknowledgements persist as expired unknown receipts", async () => {
  process.env.DASH_CODEX = "1";
  const baseUrl = setup(true);
  const session = app!.db.applyEvent({
    host:localHost(),harness:"codex",sessionId:"codex_timeout_session",kind:"session_start",ts:nowMs,interactive:true,
    codexControl:{ source:"appServer",appServerOwned:true,turnStart:true,turnSteer:true,turnInterrupt:true,activeTurnId:null },
  });
  const submitted = await apiJson(baseUrl + apiReplyPath(session.key), { action:"turn/start",text:"Synthetic timeout control" });
  expect(submitted.status).toBe(202);
  const { replyId } = await submitted.json() as { replyId:number };
  const waiterId = "codexwaiter000000";
  const waitUrl = new URL("/reply/wait/codex",baseUrl);
  waitUrl.searchParams.set("session",session.sessionId);
  waitUrl.searchParams.set("waiter",waiterId);
  waitUrl.searchParams.set("started",String(nowMs));
  waitUrl.searchParams.set("wait","1");
  waitUrl.searchParams.set("commit","1");
  const delivered = await fetch(waitUrl);
  expect(delivered.status).toBe(200);
  expect(await delivered.json()).toMatchObject({ id:replyId,target:session.key });
  await expectExactJson(await apiJson(baseUrl + "/reply/commit", { id:replyId,waiter:waiterId,target:session.key }),
    200,{ ok:true });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", {
    id:replyId,waiter:waiterId,target:session.key,outcome:"unknown",reason:"request_timeout",
  }),200,{ ok:true });
  expect(app!.db.getReply(replyId)).toMatchObject({
    state:"expired",codexControlStatus:"unknown",codexControlReason:"request_timeout",
  });
});

test("listed but unowned Codex threads expose turn/start only and can lease it for resume", async () => {
  process.env.DASH_CODEX = "1";
  const baseUrl = setup(true);
  const session = app!.db.applyEvent({
    host:localHost(),harness:"codex",sessionId:"unloaded_codex_session",kind:"session_start",ts:nowMs,interactive:true,
    codexControl:{ source:"vscode",appServerOwned:false,turnStart:true,turnSteer:true,turnInterrupt:true,activeTurnId:null },
  });
  const capabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(session.key))).json() as SessionCapabilities;
  expect(capabilities.actions.message).toMatchObject({ status:"supported" });
  expect(capabilities.actions.steer).toMatchObject({ status:"unavailable",code:"codex_not_owned" });
  expect(capabilities.actions.interrupt).toMatchObject({ status:"unavailable",code:"codex_not_owned" });
  const submitted = await apiJson(baseUrl + apiReplyPath(session.key), { action:"turn/start",text:"Synthetic unloaded start" });
  expect(submitted.status).toBe(202);
  const { replyId } = await submitted.json() as { replyId:number };
  const waitUrl = new URL("/reply/wait/codex",baseUrl);
  waitUrl.searchParams.set("session",session.sessionId);
  waitUrl.searchParams.set("waiter","unloadedcodexwaiter");
  waitUrl.searchParams.set("started",String(nowMs));
  waitUrl.searchParams.set("wait","1");
  waitUrl.searchParams.set("commit","1");
  const delivered = await fetch(waitUrl);
  expect(delivered.status).toBe(200);
  expect(await delivered.json()).toMatchObject({ id:replyId,target:session.key });
  await expectExactJson(await apiJson(baseUrl + "/reply/commit", {
    id:replyId,waiter:"unloadedcodexwaiter",target:session.key,
  }),200,{ ok:true });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", {
    id:replyId,waiter:"unloadedcodexwaiter",target:session.key,outcome:"accepted",
  }),200,{ ok:true });
  expect(app!.db.getReply(replyId)).toMatchObject({ state:"delivered",codexControlStatus:"accepted" });
  const refusedSteer = await apiJson(baseUrl + apiReplyPath(session.key), {
    action:"turn/steer",text:"must not steer",expectedTurnId:"unobserved_turn",
  });
  expect(await refusedSteer.json()).toEqual({ refused:true,reason:"codex_not_owned" });
});

test("Codex loopback control routes honor only a configured source host label", async () => {
  process.env.DASH_CODEX = "1";
  const host = "codex-profile-host";
  process.env.DASH_HOST = host;
  const baseUrl = setup(true);
  const session = app!.db.applyEvent({
    host,harness:"codex",sessionId:"custom_host_session",kind:"session_start",ts:nowMs,interactive:true,
    codexControl:{ source:"appServer",appServerOwned:true,turnStart:true,turnSteer:true,turnInterrupt:true,activeTurnId:null },
  });
  const submitted = await apiJson(baseUrl + apiReplyPath(session.key), {
    action:"turn/start",text:"Synthetic custom-host control",
  });
  expect(submitted.status).toBe(202);
  const { replyId } = await submitted.json() as { replyId:number };
  const waiterId = "codexhostwaiter01";
  const waitUrl = new URL("/reply/wait/codex",baseUrl);
  waitUrl.searchParams.set("session",session.sessionId);
  waitUrl.searchParams.set("waiter",waiterId);
  waitUrl.searchParams.set("started",String(nowMs));
  waitUrl.searchParams.set("wait","1");
  waitUrl.searchParams.set("commit","1");
  const headers = { "X-Dash-Host":host };
  const unconfiguredWait = await fetch(waitUrl,{ headers:{ "X-Dash-Host":"other-codex-host" } });
  await expectExactJson(unconfiguredWait,403,{ error:"forbidden" });
  const delivered = await fetch(waitUrl,{ headers });
  expect(delivered.status).toBe(200);
  expect(await delivered.json()).toMatchObject({ id:replyId,target:session.key });

  await expectExactJson(await apiJson(baseUrl + "/reply/commit", {
    id:replyId,waiter:waiterId,target:session.key,
  },{ "X-Dash-Host":"other-codex-host" }),403,{ error:"forbidden" });
  await expectExactJson(await apiJson(baseUrl + "/reply/commit", {
    id:replyId,waiter:waiterId,target:session.key,
  },headers),200,{ ok:true });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", {
    id:replyId,waiter:waiterId,target:session.key,outcome:"accepted",
  },{ "X-Dash-Host":"other-codex-host" }),403,{ error:"forbidden" });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", {
    id:replyId,waiter:waiterId,target:session.key,outcome:"accepted",
  },headers),200,{ ok:true });
  expect(app!.db.getReply(replyId)).toMatchObject({ state:"delivered",codexControlStatus:"accepted" });
});

test("loopback Codex rejects unconfigured labels even when they match the target host", async () => {
  process.env.DASH_CODEX = "1";
  const baseUrl = setup(true), host = "remote-codex-host";
  const session = app!.db.applyEvent({
    host,harness:"codex",sessionId:"remote_target_session",kind:"session_start",ts:nowMs,interactive:true,
    codexControl:{ source:"appServer",appServerOwned:true,turnStart:true,turnSteer:true,turnInterrupt:true,activeTurnId:null },
  });
  const submitted = await apiJson(baseUrl + apiReplyPath(session.key), {
    action:"turn/start",text:"Synthetic remote-source control",
  });
  expect(submitted.status).toBe(202);
  const { replyId } = await submitted.json() as { replyId:number };
  const waitUrl = new URL("/reply/wait/codex",baseUrl);
  waitUrl.searchParams.set("session",session.sessionId);
  waitUrl.searchParams.set("waiter","codexunconfiguredwaiter1");
  waitUrl.searchParams.set("started",String(nowMs));
  waitUrl.searchParams.set("wait","1");
  waitUrl.searchParams.set("commit","1");
  const hostHeaders = { "X-Dash-Host":host };

  await expectExactJson(await fetch(waitUrl,{ headers:hostHeaders }),403,{ error:"forbidden" });
  expect(app!.db.getReply(replyId)?.state).toBe("queued");
  await expectExactJson(await apiJson(baseUrl + "/reply/commit", {
    id:replyId,waiter:"codexunconfiguredwaiter1",target:session.key,
  },hostHeaders),403,{ error:"forbidden" });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", {
    id:replyId,waiter:"codexunconfiguredwaiter1",target:session.key,outcome:"accepted",
  },hostHeaders),403,{ error:"forbidden" });
  expect(app!.db.getReply(replyId)).toMatchObject({ state:"queued",codexControlStatus:"pending" });
});

test("submission snapshot guards reject malformed versions without queueing text", async () => {
  const baseUrl = setup(true), session = seed("omp");
  for (const expectedTurn of [-1, 0.5, "0", null, Number.MAX_SAFE_INTEGER + 1]) {
    await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), { text: "Do not queue", expectedTurn }),
      400, { refused: true, reason: "invalid_turn" });
  }
  expect(app!.db.getReplies(session.key)).toEqual([]);
});

test("independent guarded submissions preserve successful targets and audit a stale target refusal", async () => {
  const baseUrl = setup(true);
  const first = seed("omp", "first"), second = seed("claude", "second"), stale = seed("omp", "stale");
  app!.db.applyEvent({ host: stale.host, harness: "omp", sessionId: sid, kind: "response", ts: ++nowMs, interactive: true, text: "New output after selection" });
  const accepted: number[] = [];
  for (const target of [first, stale, second]) {
    const response = await apiJson(baseUrl + apiReplyPath(target.key), { text: "Same ordinary prompt", expectedTurn: target.turnSeq });
    if (target === stale) {
      await expectExactJson(response, 409, { refused: true, reason: "stale_turn" });
    } else {
      expect(response.status).toBe(200);
      const { replyId } = await response.json() as { replyId: number };
      accepted.push(replyId);
      expect(app!.db.getReply(replyId)).toMatchObject({ sessionKey: target.key, text: "Same ordinary prompt", state: "queued", source: "web" });
    }
  }
  expect(accepted[0]).not.toBe(accepted[1]);
  expect(app!.db.getReplies(first.key).map(reply => reply.id)).toEqual([accepted[0]]);
  expect(app!.db.getReplies(second.key).map(reply => reply.id)).toEqual([accepted[1]]);
  expect(app!.db.getReplies(stale.key)).toEqual([]);
  expect(app!.db.sqlite.query("SELECT outcome FROM reply_audit WHERE session_key=?").all(stale.key)).toEqual([{ outcome: "refused:stale_turn" }]);
});

// The dashboard's pure wording helpers, taken verbatim from app.js so the payload is tested without a DOM.
const dashboardChoice = (() => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  return new Function(`${script.slice(script.indexOf("  const flatText"), script.indexOf("  const postJson"))}; return dashboardChoice;`)() as
    (decisions: unknown[], picks: Map<number, number>) => string;
})();

test("dashboard decision payload is the exact R6 wording and stays turn-bound", async () => {
  const baseUrl = setup(true);
  const text = "Two calls to make:\n\n1. Master direction?\n   A. keep the plan\n   B. use the alternate plan (my pick)\n2. Grok?\n   A. fetch by direct link\n   B. skip";
  const dto = app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: sid, kind: "response", ts: nowMs, text, interactive: true });
  const session = (await (await fetch(baseUrl + "/api/sessions")).json() as any).sessions[0];
  const current = session.lastResponses.find((r: any) => r.turnSeq === session.turnSeq);
  expect(current.decisionState).toBe("parser");
  expect(current.recommendation).toBe("use the alternate plan (my pick)");
  const { decisions } = current.decisions;
  expect(dashboardChoice(decisions, new Map([[1, 1]]))).toBe(
    '[dash] The owner chose (via dashboard): 1. Master direction? → your recommendation ("use the alternate plan"). 2. Grok? → B ("skip").');
  expect(dashboardChoice(decisions, new Map())).toBe(
    '[dash] The owner chose (via dashboard): 1. Master direction? → your recommendation ("use the alternate plan"). 2. Grok? → your call.');
  const choice = dashboardChoice(decisions, new Map([[0, 0], [1, 0]]));
  expect(choice).toBe('[dash] The owner chose (via dashboard): 1. Master direction? → A ("keep the plan"). 2. Grok? → A ("fetch by direct link").');
  const response = await apiJson(baseUrl + apiReplyPath(dto.key), { text: choice, answersTurn: session.turnSeq });
  expect(response.status).toBe(200);
  const { replyId } = await response.json() as { replyId: number };
  expect(app!.db.getReply(replyId)).toMatchObject({ source: "web", answersTurn: session.turnSeq, text: choice });
  const before = app!.db.replyCounts();
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(dto.key), { text: choice, answersTurn: session.turnSeq - 1 }), 409, { refused: true, reason: "stale_turn" });
  expect(app!.db.replyCounts()).toEqual(before);
});

const currentTurnResponse = (() => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const helper = script.slice(script.indexOf("  const currentTurnResponse"), script.indexOf("  // R6 owner wording with the dashboard prefix"));
  return new Function(`${script.slice(script.indexOf("  const byId"), script.indexOf("  const esc"))}${helper}; return currentTurnResponse;`)() as
    (responses: unknown[], turnSeq: number) => { id: number } | undefined;
})();

test("dashboard quick actions bind only to the latest response of the current turn", async () => {
  const baseUrl = setup(true);
  const event = (kind: "prompt" | "response" | "error", text?: string) =>
    app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: sid, kind, ts: ++nowMs, text, interactive: true });
  const current = async () => {
    const session = (await (await fetch(baseUrl + "/api/sessions")).json() as any).sessions[0];
    return { session, picked: currentTurnResponse(session.lastResponses, session.turnSeq) };
  };
  event("response", "Should I delete the old branch?");
  let { session, picked } = await current();
  expect(picked?.id).toBe(session.lastResponses[0].id);
  // A failed turn advances turnSeq with no response row: the shown ask is the previous turn's.
  event("prompt", "no, do the other thing");
  event("error", "StopFailure");
  ({ session, picked } = await current());
  expect([session.status, session.turnSeq, session.lastResponses[0].turnSeq]).toEqual(["your_turn", 2, 1]);
  expect(picked).toBeUndefined();
  // A newer backfilled message (turn NULL) shadows the hook row of the current turn: nothing is live.
  event("response", "Which DB?\n1. Postgres (my pick)\n2. SQLite");
  ({ session, picked } = await current());
  expect(picked?.id).toBe(session.lastResponses[0].id);
  app!.db.addBackfill({ host: localHost(), harness: "claude", sessionId: sid, interactive: true,
    responses: [{ ts: ++nowMs + 10_000, text: "Deploy step: drop the table or keep it?\nA. drop it\nB. keep it" }] } as any);
  ({ session, picked } = await current());
  expect([session.turnSeq, session.lastResponses[0].turnSeq, session.lastResponses[1].turnSeq]).toEqual([3, null, 3]);
  expect(picked).toBeUndefined();
});

test("dashboard labels with quotes and newlines stay inside their clause", () => {
  const decisions = [{ title: "Pick\none", options: [{ key: "A", label: 'say "hi"\nthen <img src=x onerror=alert(1)>' }, { key: "B", label: "b" }], recIndex: null, recQuote: null }];
  expect(dashboardChoice(decisions, new Map([[0, 0]]))).toBe(
    '[dash] The owner chose (via dashboard): 1. Pick one → A ("say \\"hi\\" then <img src=x onerror=alert(1)>").');
});

test("the recommendation quote is absent from response DTOs with replies off", async () => {
  const baseUrl = setup(false);
  app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: sid, kind: "response", ts: nowMs, text: "I'd go with sqlite. Should I?", interactive: true });
  const session = (await (await fetch(baseUrl + "/api/sessions")).json() as any).sessions[0];
  expect(session.lastResponses[0]).not.toHaveProperty("recommendation");
  expect(session.lastResponses[0].decisionState).toBe("skipped");
});

test("encoded session keys return only the public reply DTO and malformed paths write nothing", async () => {
  const baseUrl = setup(true);
  const session = seed("claude");
  const response = await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic private owner text" });
  expect(response.status).toBe(200);
  const { replyId } = await response.json() as { replyId: number };

  const listed = await fetch(baseUrl + apiListPath(session.key));
  expect(listed.status).toBe(200);
  const body = await listed.json() as { replies: Record<string, unknown>[] };
  expect(body.replies).toHaveLength(1);
  expect(body.replies[0]).toMatchObject({ id: replyId, source: "web", state: "queued", committed: false });
  expect(Object.keys(body.replies[0]).sort()).toEqual([
    "answersTurn", "cancelReason", "committed", "createdAt", "doneAt", "expiresAt", "id", "source", "state",
  ]);
  const publicText = JSON.stringify(body);
  expect(publicText).not.toContain("synthetic private owner text");
  expect(publicText).not.toContain("web:loopback");

  const before = app!.db.replyCounts();
  await expectExactJson(await apiJson(baseUrl + "/api/sessions/%E0%A4%A/reply", { text: "synthetic rejected text" }), 400, { error: "invalid key" });
  const missingKey = "synthetic-host|claude|missing_session";
  const missingReply = await apiJson(baseUrl + apiReplyPath(missingKey), { text: "synthetic missing-session text" });
  expect(missingReply.status).toBe(404);
  expect((await fetch(baseUrl + apiListPath(missingKey))).status).toBe(404);
  expect((await apiJson(baseUrl + apiCancelPath(missingKey), {})).status).toBe(404);
  expect(app!.db.replyCounts()).toEqual(before);
});

test("reply cancellation includes queued and uncommitted leased replies", async () => {
  const baseUrl = setup(true);
  const session = seed("omp");
  const first = await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic leased reply" });
  expect(first.status).toBe(200);
  const { replyId: leasedId } = await first.json() as { replyId: number };
  const leasedResponse = await fetch(baseUrl + waitPath("omp", nowMs, "&commit=1"));
  expect(leasedResponse.status).toBe(200);
  expect(await leasedResponse.json()).toMatchObject({ id: leasedId, text: "synthetic leased reply", source: "web" });

  const second = await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic queued reply" });
  expect(second.status).toBe(200);
  const { replyId: queuedId } = await second.json() as { replyId: number };
  expect(app!.db.getReply(leasedId)?.state).toBe("leased");
  expect(app!.db.getReply(queuedId)?.state).toBe("queued");

  const response = await apiJson(baseUrl + apiCancelPath(session.key), {});
  await expectExactJson(response, 200, { ok: true, cancelled: 2 });
  expect(app!.db.getReply(leasedId)).toMatchObject({ state: "cancelled", cancelReason: "owner_cancelled", text: "" });
  expect(app!.db.getReply(queuedId)).toMatchObject({ state: "cancelled", cancelReason: "owner_cancelled", text: "" });
});

test("cancelling a reply id never cancels a different session's reply", async () => {
  const baseUrl = setup(true);
  const first = seed("claude");
  const second = app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: "other_session", kind: "session_start", ts: nowMs + 1, interactive: true });
  const created = await apiJson(baseUrl + apiReplyPath(second.key), { text: "synthetic other-session reply" });
  const { replyId } = await created.json() as { replyId: number };
  const response = await apiJson(baseUrl + apiCancelPath(first.key), { id: replyId });
  await expectExactJson(response, 200, { ok: true, cancelled: 0 });
  expect(app!.db.getReply(replyId)).toMatchObject({ state: "queued", text: "synthetic other-session reply" });
  expect((await apiJson(baseUrl + apiCancelPath(first.key), { id: 0 })).status).toBe(400);
});

test("SSE emits queued before one immediate Claude delivery with a four-field DTO", async () => {
  const baseUrl = setup(true);
  const session = seed("claude");
  const stream = await connectSse();
  const pending = fetch(baseUrl + waitPath("claude"));
  await waitFor(async () => (await (await fetch(baseUrl + "/healthz")).json() as any).replies.waiters.claude === 1, "Claude waiter did not register");
  try {
    const response = await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic SSE private text" });
    expect(response.status).toBe(200);
    const { replyId } = await response.json() as { replyId: number };
    expect((await pending).status).toBe(200);
    const events = await nextReplyEvents(stream, 2);
    expect(events.map(event => event.state)).toEqual(["queued", "delivered"]);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(["key", "replyId", "source", "state"]);
      expect(event).toMatchObject({ key: session.key, replyId, source: "web" });
    }
    expect(JSON.stringify(events)).not.toContain("synthetic SSE private text");
    await expectNoReplyEvent(stream);
  } finally { await stream.close(); }
});

test("repeated OMP ack emits one terminal SSE event", async () => {
  const baseUrl = setup(true);
  const session = seed("omp");
  const stream = await connectSse();
  const pending = fetch(baseUrl + waitPath("omp", nowMs, "&commit=1"));
  await waitFor(async () => (await (await fetch(baseUrl + "/healthz")).json() as any).replies.waiters.omp === 1, "OMP waiter did not register");
  try {
    const submitted = await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic OMP SSE text" });
    expect(submitted.status).toBe(200);
    const { replyId } = await submitted.json() as { replyId: number };
    const lease = await pending;
    expect(lease.status).toBe(200);
    expect(await lease.json()).toMatchObject({ id: replyId, source: "web" });

    await expectExactJson(await fetch(baseUrl + "/reply/commit", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: replyId, waiter }) }), 200, { ok: true });
    const ack = () => fetch(baseUrl + "/reply/ack", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: replyId, waiter, outcome: "sent" }) });
    await expectExactJson(await ack(), 200, { ok: true });
    await expectExactJson(await ack(), 200, { ok: true });

    const events = await nextReplyEvents(stream, 2);
    expect(events.map(event => event.state)).toEqual(["queued", "delivered"]);
    for (const event of events) {
      expect(Object.keys(event).sort()).toEqual(["key", "replyId", "source", "state"]);
      expect(event).toMatchObject({ key: session.key, replyId, source: "web" });
    }
    expect(JSON.stringify(events)).not.toContain("synthetic OMP SSE text");
    await expectNoReplyEvent(stream);
  } finally { await stream.close(); }
});

test("an OMP reply that was committed but never sent is released by the unsent acknowledgement", async () => {
  const baseUrl = setup(true);
  const session = seed("omp");
  const submitted = await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic never-sent text" });
  expect(submitted.status).toBe(200);
  const { replyId } = await submitted.json() as { replyId: number };
  const lease = await fetch(baseUrl + waitPath("omp", nowMs, "&commit=1"));
  expect(lease.status).toBe(200);
  expect(await lease.json()).toMatchObject({ id: replyId, source: "web" });
  await expectExactJson(await apiJson(baseUrl + "/reply/commit", { id: replyId, waiter }), 200, { ok: true });

  await expectExactJson(await apiJson(baseUrl + "/reply/ack", { id: replyId, waiter, outcome: "dropped" }), 400, { error: "bad request" });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", { id: replyId, waiter: "otherwaiteraaa", outcome: "unsent" }), 404, { error: "not found" });
  expect(app!.db.getReply(replyId)?.state).toBe("leased");
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", { id: replyId, waiter, outcome: "unsent" }), 200, { ok: true });
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", { id: replyId, waiter, outcome: "unsent" }), 200, { ok: true });
  expect(app!.db.getReply(replyId)).toMatchObject({ state: "cancelled", cancelReason: "not_sent", text: "" });
  const listed = await (await fetch(baseUrl + apiListPath(session.key))).json() as { replies: Array<Record<string, unknown>> };
  expect(listed.replies).toMatchObject([{ id: replyId, state: "cancelled", cancelReason: "not_sent" }]);
  // Nothing is left leased, so the lease running out later cannot turn the released reply into a delivery.
  expect(app!.db.expiredLeases(nowMs + 10 * 60_000)).toEqual([]);
  expect(app!.db.getReply(replyId)?.state).toBe("cancelled");
});

test("the unsent acknowledgement is refused for an Antigravity reply", async () => {
  const baseUrl = setup(true);
  const session = seed("agy");
  const reply = enqueue(session.key, "synthetic Antigravity text");
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", { id: reply.id, waiter, outcome: "unsent" }), 400, { error: "bad request" });
  // The same request with an outcome Antigravity does use gets past validation and finds no lease.
  await expectExactJson(await apiJson(baseUrl + "/reply/ack", { id: reply.id, waiter, outcome: "sent" }), 404, { error: "not found" });
  expect(app!.db.getReply(reply.id)?.state).toBe("queued");
});

test("OMP commit is peer-bound and legacy waiters can still acknowledge without commit", async () => {
  const baseUrl = setup(true, { tailnet: true, peers: "peer1=192.0.2.10,peer1=192.0.2.11" });
  const remote = tailnetBase;
  const session = seed("omp", "peer1");
  const tailHeaders = (peer: string, label = "peer1") => ({ Host: "dash.tailnet.test", "X-Forwarded-For": peer, "X-Dash-Host": label });
  const legacy = enqueue(session.key, "synthetic legacy text");
  const legacyWait = await fetch(remote + waitPath("omp"), { headers: tailHeaders("192.0.2.10") });
  expect(legacyWait.status).toBe(200);
  expect(await legacyWait.json()).toMatchObject({ id: legacy.id, text: "synthetic legacy text", source: "web" });
  expect((app!.db.sqlite.query("SELECT lease_commit FROM replies WHERE id=?").get(legacy.id) as any).lease_commit).toBe(0);
  const legacyAck = await fetch(remote + "/reply/ack", { method: "POST", headers: { ...tailHeaders("192.0.2.10"), "Content-Type": "application/json" },
    body: JSON.stringify({ id: legacy.id, waiter, outcome: "sent" }) });
  await expectExactJson(legacyAck, 200, { ok: true });
  expect(app!.db.getReply(legacy.id)).toMatchObject({ state: "delivered", text: "" });

  const commitCapable = enqueue(session.key, "synthetic commit-capable text");
  const boundWait = await fetch(remote + waitPath("omp", nowMs, "&commit=1"), { headers: tailHeaders("192.0.2.10") });
  expect(boundWait.status).toBe(200);
  expect(await boundWait.json()).toMatchObject({ id: commitCapable.id, text: "synthetic commit-capable text", source: "web" });
  expect((app!.db.sqlite.query("SELECT lease_commit FROM replies WHERE id=?").get(commitCapable.id) as any).lease_commit).toBe(1);

  const wrongPeerCommit = await fetch(remote + "/reply/commit", { method: "POST", headers: { ...tailHeaders("192.0.2.11"), "Content-Type": "application/json" },
    body: JSON.stringify({ id: commitCapable.id, waiter }) });
  await expectExactJson(wrongPeerCommit, 409, { error: "not deliverable" });
  const wrongLabelCommit = await fetch(remote + "/reply/commit", { method: "POST", headers: { ...tailHeaders("192.0.2.10", "other"), "Content-Type": "application/json" },
    body: JSON.stringify({ id: commitCapable.id, waiter }) });
  expect(wrongLabelCommit.status).toBe(403);
  const wrongWaiter = await fetch(remote + "/reply/commit", { method: "POST", headers: { ...tailHeaders("192.0.2.10"), "Content-Type": "application/json" },
    body: JSON.stringify({ id: commitCapable.id, waiter: "otherwaiteraaa" }) });
  await expectExactJson(wrongWaiter, 409, { error: "not deliverable" });

  const commitHeaders = { ...tailHeaders("192.0.2.10"), "Content-Type": "application/json" };
  const commitBody = JSON.stringify({ id: commitCapable.id, waiter });
  await expectExactJson(await fetch(remote + "/reply/commit", { method: "POST", headers: commitHeaders, body: commitBody }), 200, { ok: true });
  await expectExactJson(await fetch(remote + "/reply/commit", { method: "POST", headers: commitHeaders, body: commitBody }), 200, { ok: true });
  const wrongPeerAck = await fetch(remote + "/reply/ack", { method: "POST", headers: { ...tailHeaders("192.0.2.11"), "Content-Type": "application/json" },
    body: JSON.stringify({ id: commitCapable.id, waiter, outcome: "sent" }) });
  await expectExactJson(wrongPeerAck, 404, { error: "not found" });
  await expectExactJson(await fetch(remote + "/reply/ack", { method: "POST", headers: commitHeaders,
    body: JSON.stringify({ id: commitCapable.id, waiter, outcome: "sent" }) }), 200, { ok: true });
  expect(app!.db.getReply(commitCapable.id)).toMatchObject({ state: "delivered", text: "" });
});

test("tailnet browser actor comes from the mapped peer label, including legacy bare-IP peers", async () => {
  const baseUrl = setup(true, { tailnet: true, peers: "peer1=192.0.2.10" });
  const session = seed("claude", "peer1");
  const headers = { Host: "dash.tailnet.test", "X-Forwarded-For": "192.0.2.10", Origin: "https://dash.tailnet.test", "Content-Type": "application/json" };
  const response = await fetch(tailnetBase + apiReplyPath(session.key), { method: "POST", headers, body: JSON.stringify({ text: "synthetic mapped-label reply" }) });
  expect(response.status).toBe(200);
  expect(app!.db.sqlite.query("SELECT source, actor, listener FROM reply_audit ORDER BY id DESC LIMIT 1").get()).toEqual({ source: "web", actor: "web:peer1", listener: "tailnet" });

  app!.close();
  process.env.DASH_ALLOWED_PEERS = "192.0.2.10";
  app = createDashServer({ port: 0, tailnetPort: 0, dataPath: ":memory:", backfill: false, liveness: false, now: () => nowMs });
  const baseBare = `http://127.0.0.1:${app.tailnetServer!.port}`;
  const bareSession = app.db.applyEvent({ host: "any-valid-host", harness: "claude", sessionId: sid, kind: "session_start", ts: nowMs, interactive: true });
  const bare = await fetch(baseBare + apiReplyPath(bareSession.key), { method: "POST", headers, body: JSON.stringify({ text: "synthetic legacy-peer reply" }) });
  expect(bare.status).toBe(200);
  expect(app.db.sqlite.query("SELECT actor, listener FROM reply_audit ORDER BY id DESC LIMIT 1").get()).toEqual({ actor: "web:tailnet-peer-192-0-2-10", listener: "tailnet" });
});

test("flag-off reply routes do not emit reply SSE events", async () => {
  const baseUrl = setup(false);
  const session = seed("claude");
  const stream = await connectSse();
  try {
    await expectExactJson(await apiJson(baseUrl + apiReplyPath(session.key), { text: "synthetic disabled reply" }), 404, { error: "not found" });
    await expectNoReplyEvent(stream);
  } finally { await stream.close(); }
});

test("the dashboard recommendation quote is redacted like the Telegram line", async () => {
  const baseUrl = setup(true);
  app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: sid, kind: "response", ts: nowMs, interactive: true,
    text: "Which credential should the job use? I recommend the scoped one, token=aaaabbbbcccc, for the deploy." });
  const session = (await (await fetch(baseUrl + "/api/sessions")).json() as any).sessions[0];
  expect(session.lastResponses[0].recommendation).toBe("I recommend the scoped one, token=[redacted] for the deploy.");
});

test("capabilities remain queryable with replies disabled and do not claim liveness", async () => {
  const baseUrl = setup(false);
  const session = seed("claude");
  const response = await fetch(baseUrl + apiCapabilitiesPath(session.key));
  expect(response.status).toBe(200);
  const capabilities: SessionCapabilities = await response.json() as SessionCapabilities;
  expect(capabilities.actions.message).toMatchObject({ status: "unavailable", code: "disabled" });
  expect(capabilities.actions.view).toMatchObject({ status: "supported" });
  expect(capabilities.actions.approve.status).toBe("unavailable");
  expect(capabilities.actions.interrupt.status).toBe("unavailable");
  expect(capabilities.actions.resume.status).toBe("unavailable");
  expect(capabilities.actions.launch.status).toBe("unavailable");
  expect(capabilities.delivery.status).toBe("unavailable");

  await expectExactJson(await fetch(baseUrl + "/api/sessions/%E0%A4%A/capabilities"), 400, { error: "invalid key" });
  await expectExactJson(await fetch(baseUrl + apiCapabilitiesPath("synthetic-host|claude|missing_session")), 404, { error: "not found" });
});
test("Codex ingest retries with the same event ID do not apply the response twice", async () => {
  process.env.DASH_CODEX = "1";
  const baseUrl = setup(true), host = localHost(), sessionId = "codex_idempotent_ingest";
  const key = `${host}|codex|${sessionId}`, eventId = "a".repeat(64);
  const event = { host, harness:"codex", sessionId, kind:"response", ts:nowMs + 1, interactive:true,
    prompt:"same prompt", text:"same Codex answer" };
  const headers = { "X-Dash-Event-Id":eventId };
  await expectExactJson(await apiJson(baseUrl + "/ingest/codex", event, headers), 200, {});
  await expectExactJson(await apiJson(baseUrl + "/ingest/codex", event, headers), 200, {});
  expect(app!.db.getSession(key)?.turnSeq).toBe(1);
  expect(app!.db.sqlite.query("SELECT COUNT(*) AS n FROM responses WHERE session_key=?").get(key)).toEqual({ n:1 });
  expect(app!.db.sqlite.query("SELECT COUNT(*) AS n FROM events WHERE session_key=? AND event_id=?").get(key,eventId))
    .toEqual({ n:1 });
});

test("Codex steer and interrupt capabilities are disabled when replies are disabled", async () => {
  process.env.DASH_CODEX = "1";
  const baseUrl = setup(false), host = localHost(), sessionId = "codex_disabled_capabilities";
  const session = app!.db.applyEvent({ host, harness:"codex", sessionId, kind:"session_start", ts:nowMs, interactive:true,
    codexControl:{ source:"appServer",appServerOwned:true,turnStart:true,turnSteer:true,turnInterrupt:true,activeTurnId:"active_turn" } });
  const capabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(session.key))).json() as SessionCapabilities;
  expect(capabilities.actions.message).toMatchObject({ status:"unavailable",code:"disabled" });
  expect(capabilities.actions.steer).toMatchObject({ status:"unavailable",code:"disabled" });
  expect(capabilities.actions.interrupt).toMatchObject({ status:"unavailable",code:"disabled" });
});


test("retained output with an unroutable identity does not advertise message support", async () => {
  const baseUrl = setup(true);
  const sessionId = "unroutable session";
  const key = `${localHost()}|omp|${sessionId}`;
  await apiJson(baseUrl + "/ingest/omp", {
    host: localHost(), harness: "omp", sessionId, kind: "response",
    text: "Retained source output", interactive: true,
  });
  const capabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(key))).json() as SessionCapabilities;
  expect(capabilities.actions.view.status).toBe("supported");
  expect(capabilities.actions.message).toMatchObject({ status: "unavailable", code: "invalid_key" });
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(key), { text: "Do not queue" }), 400,
    { refused: true, reason: "invalid_key" });
  expect(app!.db.getReplies(key)).toEqual([]);
});

test("message refusals match capabilities for native dialogs and retained ended output", async () => {
  const baseUrl = setup(true);
  const claude = seed("claude");
  app!.db.sqlite.query("UPDATE sessions SET status='needs_input', needs_reason='question' WHERE key=?").run(claude.key);
  const claudeCapabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(claude.key))).json() as SessionCapabilities;
  expect(claudeCapabilities.actions.message).toMatchObject({ status: "unavailable", code: "claude_dialog" });
  expect(claudeCapabilities.actions.structuredQuestion).toMatchObject({ status: "unavailable", code: "claude_dialog" });
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(claude.key), { text: "synthetic answer" }), 409,
    { refused: true, reason: claudeCapabilities.actions.message.code });
  for (const action of ["approve", "interrupt", "resume", "launch"] as const) {
    expect(claudeCapabilities.actions[action].status).toBe("unavailable");
    const rejected = await apiJson(baseUrl + `/api/sessions/${encodeURIComponent(claude.key)}/${action}`, {});
    expect(rejected.status).toBe(404);
  }

  const omp = seed("omp");
  app!.db.sqlite.query("UPDATE sessions SET status='needs_input', needs_reason='permission' WHERE key=?").run(omp.key);
  const ompCapabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(omp.key))).json() as SessionCapabilities;
  expect(ompCapabilities.actions.message).toMatchObject({ status: "unavailable", code: "omp_approval" });
  expect(ompCapabilities.actions.structuredQuestion).toMatchObject({ status: "unknown", code: "feature_unreported" });
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(omp.key), { text: "synthetic approval answer" }), 409,
    { refused: true, reason: ompCapabilities.actions.message.code });

  const ended = app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: "ended_session", kind: "session_start", ts: nowMs + 1, interactive: true });
  app!.db.applyEvent({ host: ended.host, harness: ended.harness, sessionId: ended.sessionId, kind: "response", ts: nowMs + 2, text: "retained synthetic output", interactive: true });
  app!.db.applyEvent({ host: ended.host, harness: ended.harness, sessionId: ended.sessionId, kind: "session_end", ts: nowMs + 3, interactive: true });
  const endedCapabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(ended.key))).json() as SessionCapabilities;
  expect(endedCapabilities.actions.view).toMatchObject({ status: "supported" });
  expect(endedCapabilities.actions.message).toMatchObject({ status: "unavailable", code: "session_ended" });
  expect(endedCapabilities.delivery.status).toBe("unavailable");
  await expectExactJson(await apiJson(baseUrl + apiReplyPath(ended.key), { text: "synthetic ended reply" }), 409,
    { refused: true, reason: endedCapabilities.actions.message.code });

  const listed: { sessions: SessionWithCapabilities[] } = await (await fetch(baseUrl + "/api/sessions?ended=1")).json() as { sessions: SessionWithCapabilities[] };
  const retained = listed.sessions.find(row => row.key === ended.key);
  expect(retained?.lastResponses[0]?.text).toBe("retained synthetic output");
});

test("delivery observation is tied to a pending waiter and the hub-clock expiry", async () => {
  const baseUrl = setup(true);
  const session = seed("omp");
  const initial: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(session.key))).json() as SessionCapabilities;
  expect(initial.actions.message.status).toBe("supported");
  expect(initial.delivery.status).toBe("unknown");
  const stream = await connectSse();
  const abort = new AbortController();
  const started = nowMs - 100_000;
  const pending = fetch(baseUrl + waitPath("omp", started).replace("&wait=1", "&wait=55") + "&commit=1", { signal: abort.signal });
  try {
    await waitFor(async () => (await waiterCount("omp")) === 1, "OMP waiter did not register");
    const response = await fetch(baseUrl + apiCapabilitiesPath(session.key));
    const capabilities: SessionCapabilities = await response.json() as SessionCapabilities;
    expect(response.status).toBe(200);
    expect(capabilities.delivery).toMatchObject({
      status: "observed",
      observedAt: nowMs,
      expiresAt: nowMs + 55_000,
      protocol: "omp-commit",
    });

    nowMs += 1;
    const refreshed: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(session.key))).json() as SessionCapabilities;
    expect(refreshed.delivery).toEqual(capabilities.delivery);

    const event = parseSse(await stream.nextFrame());
    expect(event.event).toBe("session");
    expect(event.data?.capabilities).toEqual(capabilities);

    nowMs += 54_999;
    const expired: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(session.key))).json() as SessionCapabilities;
    expect(expired.delivery.status).toBe("unknown");
  } finally {
    abort.abort();
    await pending.catch(() => {});
    await stream.close();
  }
});

test("delivery protocols identify Claude waiters and legacy OMP waits", async () => {
  const baseUrl = setup(true);
  const claude = seed("claude");
  const claudeAbort = new AbortController();
  const claudePending = fetch(baseUrl + waitPath("claude").replace("&wait=1", "&wait=55"), { signal: claudeAbort.signal });
  try {
    await waitFor(async () => (await waiterCount("claude")) === 1, "Claude waiter did not register");
    const capabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(claude.key))).json() as SessionCapabilities;
    expect(capabilities.delivery).toMatchObject({ status: "observed", protocol: "claude-waiter", observedAt: nowMs, expiresAt: nowMs + 55_000 });
  } finally {
    claudeAbort.abort();
    await claudePending.catch(() => {});
  }

  const omp = seed("omp");
  const ompAbort = new AbortController();
  const ompPending = fetch(baseUrl + waitPath("omp").replace("&wait=1", "&wait=55"), { signal: ompAbort.signal });
  try {
    await waitFor(async () => (await waiterCount("omp")) === 1, "OMP waiter did not register");
    const capabilities: SessionCapabilities = await (await fetch(baseUrl + apiCapabilitiesPath(omp.key))).json() as SessionCapabilities;
    expect(capabilities.delivery).toMatchObject({ status: "observed", protocol: "omp-legacy", observedAt: nowMs, expiresAt: nowMs + 55_000 });
  } finally {
    ompAbort.abort();
    await ompPending.catch(() => {});
  }
});

test("ideas API is 404 with replies off, including healthz omitting ideas", async () => {
  const baseUrl = setup(false);
  for (const response of [await fetch(`${baseUrl}/api/ideas`), await apiJson(`${baseUrl}/api/ideas`, { text: "synthetic" }),
    await apiJson(`${baseUrl}/api/ideas/1/archive`, {}), await apiJson(`${baseUrl}/api/ideas/1/send`, { key: "x" })]) expect(response.status).toBe(404);
  expect((await (await fetch(baseUrl + "/healthz")).json() as any).ideas).toBeUndefined();
});

test("ideas API creates, lists, archives once, sends, and emits SSE ideas counts", async () => {
  const baseUrl = setup(true);
  const dto = seed("claude");
  const stream = await connectSse();
  try {
    expect((await apiJson(`${baseUrl}/api/ideas`, { text: "  " })).status).toBe(400);
    expect((await apiJson(`${baseUrl}/api/ideas`, { text: "x".repeat(4001) })).status).toBe(400);
    expect((await apiJson(`${baseUrl}/api/ideas`, { text: "synthetic", extra: 1 })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/ideas`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status).toBe(403);
    const created = await (await apiJson(`${baseUrl}/api/ideas`, { text: "synthetic first idea" })).json() as any;
    expect(created.idea).toMatchObject({ text: "synthetic first idea", source: "web", origin: "owner", state: "open", doneAt: null, sentSessionKey: null });
    expect(await stream.nextEvent("ideas")).toEqual({ open: 1 });
    const second = (await (await apiJson(`${baseUrl}/api/ideas`, { text: "synthetic second idea" })).json() as any).idea;
    expect(await stream.nextEvent("ideas")).toEqual({ open: 2 });
    expect(app!.db.getIdea(created.idea.id)!.actor).toBe("web:loopback");
    expect(((await (await fetch(`${baseUrl}/api/ideas`)).json()) as any).ideas.map((i: any) => i.id)).toEqual([second.id, created.idea.id]);
    // The badge reads the true open count, not the capped list length.
    expect(((await (await fetch(`${baseUrl}/api/ideas?state=all`)).json()) as any).open).toBe(2);
    expect((await fetch(`${baseUrl}/api/ideas?state=bogus`)).status).toBe(400);

    expect((await apiJson(`${baseUrl}/api/ideas/${second.id}/archive`, {})).status).toBe(200);
    expect(await stream.nextEvent("ideas")).toEqual({ open: 1 });
    expect((await apiJson(`${baseUrl}/api/ideas/${second.id}/archive`, {})).status).toBe(409);
    expect((await apiJson(`${baseUrl}/api/ideas/999/archive`, {})).status).toBe(404);
    expect(((await (await fetch(`${baseUrl}/api/ideas?state=archived`)).json()) as any).ideas.map((i: any) => i.id)).toEqual([second.id]);

    expect((await apiJson(`${baseUrl}/api/ideas/${created.idea.id}/send`, { key: "synthetic|claude|missing" })).status).toBe(404);
    expect(app!.db.getIdea(created.idea.id)!.state).toBe("open");
    expect((await apiJson(`${baseUrl}/api/ideas/${second.id}/send`, { key: dto.key })).status).toBe(409);
    const sent = await apiJson(`${baseUrl}/api/ideas/${created.idea.id}/send`, { key: dto.key });
    expect(sent.status).toBe(200);
    const { replyId } = await sent.json() as { replyId: number };
    expect(await stream.nextEvent("ideas")).toEqual({ open: 0 });
    expect(app!.db.getReply(replyId)).toMatchObject({ kind: "message", source: "web", ideaId: created.idea.id, expiresAt: nowMs + 4 * 3_600_000 });
    expect(app!.db.getIdea(created.idea.id)).toMatchObject({ state: "sent", sentSessionKey: dto.key });
    expect((await (await fetch(baseUrl + "/healthz")).json() as any).ideas).toEqual({ open: 0 });

    nowMs += 4 * 3_600_000;
    app!.db.expireReplies(nowMs);
    expect(await stream.nextEvent("ideas")).toEqual({ open: 1 });
    expect(app!.db.getIdea(created.idea.id)!.state).toBe("open");
  } finally { await stream.close(); }
});

const questionId = Buffer.alloc(32, 7).toString("base64url");
const questionPayload = {
  sessionId: sid, toolUseId: "toolu_synthetic", invocationId: questionId, timeoutMs: 5000,
  questions: [
    { question: "Which route?", options: [{ label: "Keep (Recommended)" }, { label: "Replace" }] },
    { question: "Which checks?", multiSelect: true, options: [{ label: "Build" }, { label: "Review" }] },
  ],
};
const questionHeaders = { "Content-Type": "application/json", "X-Dash-Entrypoint": "cli" };
const questionQuery = new URLSearchParams({ session: sid, toolUseId: questionPayload.toolUseId, question: questionId });

test("native question answers are complete, exact, single-use and audited", async () => {
  setup(true);
  const registration = await fetch(base + "/question/register", {
    method: "POST", headers: questionHeaders, body: JSON.stringify(questionPayload),
  });
  expect(registration.status).toBe(201);
  const key = `${localHost()}|claude|${sid}`;
  const submitUrl = base + `/api/sessions/${encodeURIComponent(key)}/question`;
  const incomplete = await apiJson(submitUrl, { questionId, answers: { "Which route?": { selectedOptions: [0] } } });
  expect(incomplete.status).toBe(400);
  const answer = { questionId, answers: {
    "Which route?": { selectedOptions: [], customInput: "Route 雪 & café" },
    "Which checks?": { selectedOptions: [0, 1] },
  } };
  expect((await apiJson(submitUrl, answer)).status).toBe(200);
  expect((await apiJson(submitUrl, answer)).status).toBe(409);
  const waitUrl = base + "/question/wait?" + questionQuery + "&wait=1";
  await expectExactJson(await fetch(waitUrl, { headers: questionHeaders }), 200, {
    answers: { "Which route?": "Route 雪 & café", "Which checks?": "Build, Review" },
  });
  expect((await fetch(waitUrl, { headers: questionHeaders })).status).toBe(409);
  expect(app!.db.getSession(key)?.pendingQuestion).toBeUndefined();
  expect(app!.db.sqlite.query("SELECT source,actor,listener FROM reply_audit WHERE text_redacted=?")
    .all(JSON.stringify({ "Which route?": "Route 雪 & café", "Which checks?": "Build, Review" })))
    .toEqual([{ source: "web", actor: "web:loopback", listener: "loopback" }]);
});

test.each(["雪".repeat(100), "q".repeat(8192)])("long native question text remains answerable after storage", async text => {
  setup(true);
  const registration = await fetch(base + "/question/register", {
    method: "POST", headers: questionHeaders, body: JSON.stringify({
      ...questionPayload, questions: [{ question: text, options: [{ label: "Keep" }, { label: "Replace" }] }],
    }),
  });
  expect(registration.status).toBe(201);
  const key = `${localHost()}|claude|${sid}`;
  expect(app!.db.getQuestionInvocation(questionId, key)?.questions).toMatchObject([{ question: text }]);
  const submitted = await apiJson(base + `/api/sessions/${encodeURIComponent(key)}/question`, {
    questionId, answers: { [text]: { selectedOptions: [0] } },
  });
  expect(submitted.status).toBe(200);
  await expectExactJson(await fetch(base + "/question/wait?" + questionQuery + "&wait=1", {
    headers: questionHeaders,
  }), 200, { answers: { [text]: "Keep" } });
});

test("native question registration, wait and cancel enforce peer and invocation identity", async () => {
  setup(true, { tailnet: true, peers: "peer-a=192.0.2.10,peer-b=192.0.2.11" });
  const first = { ...questionHeaders, ...remoteHeaders, "X-Dash-Host": "peer-a" };
  const second = { ...first, "X-Forwarded-For": "192.0.2.11", "X-Dash-Host": "peer-b" };
  const register = (headers: Record<string, string>) => fetch(tailnetBase + "/question/register", {
    method: "POST", headers, body: JSON.stringify(questionPayload),
  });
  expect((await register({ ...first, "X-Dash-Entrypoint": "sdk" })).status).toBe(403);
  expect((await register({ ...first, "X-Dash-Host": "peer-b" })).status).toBe(403);
  expect((await register(first)).status).toBe(201);
  expect((await register(first)).status).toBe(409);
  expect((await fetch(tailnetBase + "/question/wait?" + questionQuery + "&wait=1", { headers: second })).status).toBe(409);
  const cancelUrl = tailnetBase + "/question/cancel?";
  expect((await fetch(cancelUrl + questionQuery, { method: "DELETE", headers: second })).status).toBe(409);
  const wrong = new URLSearchParams(questionQuery); wrong.set("toolUseId", "toolu_wrong");
  expect((await fetch(cancelUrl + wrong, { method: "DELETE", headers: first })).status).toBe(409);
  expect(app!.db.getQuestionInvocation(questionId, `peer-a|claude|${sid}`, questionPayload.toolUseId)?.state).toBe("pending");
  expect((await fetch(cancelUrl + questionQuery, { method: "DELETE", headers: first })).status).toBe(200);
  expect(app!.db.getSession(`peer-a|claude|${sid}`)?.pendingQuestion).toBeUndefined();
});

test("question mode disabled cannot register or release answers", async () => {
  setup(false);
  expect((await fetch(base + "/question/register", {
    method: "POST", headers: questionHeaders, body: JSON.stringify(questionPayload),
  })).status).toBe(404);
  expect((await fetch(base + "/question/wait?" + questionQuery + "&wait=1", { headers: questionHeaders })).status).toBe(404);
  expect(app!.db.getSession(`${localHost()}|claude|${sid}`)).toBeNull();
});
