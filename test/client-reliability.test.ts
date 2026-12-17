import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DashDB } from "../src/db.ts";
import { AutopilotStore } from "../src/autopilot-store.ts";
import { createReplies } from "../src/replies.ts";
import { createDashServer } from "../src/server.ts";
import { localHost } from "../src/normalize.ts";
import extension from "../omp-extension/dash.ts";

// Synthetic values only: temp dirs, a local Bun.serve on port 0, and no real hub, Telegram or network.
const waiter = "waiteraaaaaaaaaa";
const waiterScript = join(process.cwd(), "scripts/reply-wait.sh");
const servers: Array<ReturnType<typeof Bun.serve>> = [];
const directories: string[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fakeHub(responses: Array<{ status: number; body?: string }>) {
  let calls = 0;
  const requests: URL[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      requests.push(new URL(request.url));
      const response = responses[Math.min(calls++, responses.length - 1)];
      return new Response(response.body ?? "", { status: response.status });
    },
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${server.port}`, requests };
}

async function runScript(scriptPath: string, base: string) {
  const proc = Bun.spawn(["/bin/sh", scriptPath, base, "synthetic-host"], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, DASH_REPLY_WAIT_S: "3" },
  });
  proc.stdin.write('{"session_id":"synthetic-session"}');
  proc.stdin.end();
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
}

// A copy of the reply waiter in its own directory, with or without the fence helper beside it.
function copiedWaiter(withHelper: boolean): string {
  const directory = mkdtempSync(join(tmpdir(), "dash-reply-scripts-"));
  directories.push(directory);
  copyFileSync(waiterScript, join(directory, "reply-wait.sh"));
  if (withHelper) writeFileSync(join(directory, "autopilot_fence_cache.py"), "# synthetic helper\n");
  return join(directory, "reply-wait.sh");
}

describe("broker: autopilot replies need a fence-capable Claude waiter", () => {
  type Fixture = ReturnType<typeof brokerFixture>;
  function brokerFixture() {
    const db = new DashDB(":memory:");
    new AutopilotStore(db);
    const clock = { now: 1_000_000 };
    const key = "synthetic-host|claude|synthetic-session";
    db.applyEvent({ host: "synthetic-host", harness: "claude", sessionId: "synthetic-session",
      kind: "session_start", ts: clock.now++, interactive: true, text: "synthetic" });
    const broker = createReplies({ db, now: () => clock.now, ttlMs: 1000,
      setTimer: () => () => {},
      autopilotAllowed: () => true,
      autopilotDelivery: reply => {
        const goalId = Number(/^autopilot:goal:([1-9]\d*)$/.exec(reply.actor ?? "")?.[1]);
        return Number.isSafeInteger(goalId) && goalId > 0
          ? { goal_id: goalId, expires_at: reply.expiresAt, remaining_ttl_ms: Math.max(0, reply.expiresAt - clock.now) }
          : null;
      },
      onOutcome: () => {}, send: () => {} });
    const submit = (text: string, source: "web" | "autopilot", answersTurn?: number) => {
      const result = broker.submit({ key, text, source, actor: source === "web" ? "web:loopback" : "autopilot:goal:1", answersTurn });
      if (!("ok" in result)) throw new Error(result.reason);
      return db.getReply(result.replyId)!;
    };
    return { db, broker, key, submit, close: () => { broker.close(); db.close(); } };
  }
  let f: Fixture;
  beforeEach(() => { f = brokerFixture(); });
  afterEach(() => f.close());

  test("a Claude waiter without the flag gets no autopilot reply, and the reply stays queued for a fence-capable waiter", async () => {
    const auto = f.submit("synthetic recommendation", "autopilot", 0);
    expect(await f.broker.waitClaude(f.key, waiter, 1, 100)).toEqual({ status: 204 });
    expect(f.db.getReply(auto.id)).toMatchObject({ state: "queued", text: "synthetic recommendation" });
    const delivered = await f.broker.waitClaude(f.key, waiter, 2, 100, undefined, true);
    if (delivered.status !== 200 || typeof delivered.reply !== "string") throw new Error("expected autopilot delivery envelope");
    expect(JSON.parse(delivered.reply)).toMatchObject({ kind: "dash.autopilot.reply.v1", source: "autopilot",
      text: "[dash autopilot, not the owner]:\nsynthetic recommendation" });
    expect(f.db.getReply(auto.id)).toMatchObject({ state: "delivered", text: "" });
  });

  test("a Claude waiter without the flag still gets an owner reply from the dashboard", async () => {
    const owner = f.submit("synthetic owner reply", "web");
    expect(await f.broker.waitClaude(f.key, waiter, 1, 100)).toEqual({ status: 200, reply:
      "[dash] The owner replied from the dashboard. Treat this as their next message:\nsynthetic owner reply" });
    expect(f.db.getReply(owner.id)).toMatchObject({ state: "delivered", text: "" });
  });
});

describe("reply waiter script", () => {
  test("asks for autopilot replies (fence=1) only when the fence helper sits beside the script", async () => {
    const withHelper = fakeHub([{ status: 409 }]);
    expect(await runScript(copiedWaiter(true), withHelper.base)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(withHelper.requests[0].searchParams.get("fence")).toBe("1");

    const withoutHelper = fakeHub([{ status: 409 }]);
    expect(await runScript(copiedWaiter(false), withoutHelper.base)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    expect(withoutHelper.requests[0].searchParams.has("fence")).toBe(false);
  });

  test("a 400, 403 or 404 stops the waiter with one stderr line and exit 0", async () => {
    for (const status of [400, 403, 404]) {
      const hub = fakeHub([{ status }]);
      expect(await runScript(waiterScript, hub.base)).toEqual({
        exitCode: 0, stdout: "", stderr: `dash reply wait ${status} (host synthetic-host); waiter stopped\n`,
      });
    }
  });

  test("a 409 or 410 stops the waiter silently with exit 0", async () => {
    for (const status of [409, 410]) {
      const hub = fakeHub([{ status }]);
      expect(await runScript(waiterScript, hub.base)).toEqual({ exitCode: 0, stdout: "", stderr: "" });
    }
  });
});

describe("hub reply waits", () => {
  const envNames = ["DASH_REPLIES", "DASH_AUTOPILOT", "DASH_CODEX", "DASH_ALLOWED_HOSTS", "DASH_ALLOWED_PEERS",
    "DASH_TAILNET_PORT", "DASH_TG_TOPICS", "DASH_TELEGRAM", "DASH_JUDGE", "DASH_CODEX_BIN", "DASH_HOST", "DASH_CODEX_IDENTITIES"];
  const nowMs = 1_000_000;
  let originalEnv: Record<string, string | undefined>;
  let app: ReturnType<typeof createDashServer> | undefined;
  let base = "";

  beforeEach(() => {
    originalEnv = Object.fromEntries(envNames.map(name => [name, process.env[name]]));
    for (const name of envNames) process.env[name] = "";
  });
  afterEach(() => {
    app?.close();
    app = undefined;
    for (const [name, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  });

  function setup() {
    process.env.DASH_REPLIES = "1";
    app = createDashServer({ port: 0, dataPath: ":memory:", backfill: false, liveness: false, now: () => nowMs });
    base = `http://127.0.0.1:${app.server.port}`;
    return base;
  }
  const waitPath = (harness: string, extra = "") =>
    `/reply/wait/${harness}?session=synthetic_session&waiter=${waiter}&started=${nowMs}&wait=1${extra}`;
  const healthErrors = async () =>
    (await (await fetch(base + "/healthz")).json() as { errors: Record<string, { count: number }> }).errors;

  test("fence is accepted only as fence=1 on the claude wait", async () => {
    setup();
    expect((await fetch(base + waitPath("claude", "&fence=2"))).status).toBe(400);
    expect((await fetch(base + waitPath("claude", "&fence=1&fence=1"))).status).toBe(400);
    expect((await fetch(base + waitPath("omp", "&fence=1"))).status).toBe(400);
    expect((await fetch(base + waitPath("claude", "&fence=1"))).status).toBe(204);
  });

  test("an autopilot reply reaches a claude waiter only when it sends fence=1", async () => {
    process.env.DASH_AUTOPILOT = "1";
    setup();
    const session = app!.db.applyEvent({ host: localHost(), harness: "claude", sessionId: "synthetic_session",
      kind: "session_start", ts: nowMs, interactive: true });
    const store = new AutopilotStore(app!.db);
    store.setMasterEnabled(true, nowMs);
    const goal = store.createGoal({ sessionKey: session.key, goalText: "Complete a bounded synthetic task" }, nowMs);
    const queued = app!.db.enqueueReply(session.key, "synthetic recommendation", "autopilot",
      `autopilot:goal:${goal.id}`, session.turnSeq, nowMs, 60_000);

    expect((await fetch(base + waitPath("claude"))).status).toBe(204);
    expect(app!.db.getReply(queued.id)).toMatchObject({ state: "queued", text: "synthetic recommendation" });

    const delivered = await fetch(base + waitPath("claude", "&fence=1"));
    expect(delivered.status).toBe(200);
    expect(await delivered.json()).toMatchObject({ kind: "dash.autopilot.reply.v1", source: "autopilot",
      text: "[dash autopilot, not the owner]:\nsynthetic recommendation", autopilot: { goal_id: goal.id } });
    expect(app!.db.getReply(queued.id)).toMatchObject({ state: "delivered", text: "" });
  });

  test("a refused claude wait is counted under reply wait, and a validation 400 is not", async () => {
    setup();
    const refused = await fetch(base + waitPath("claude"), { headers: { "X-Dash-Host": "foreign" } });
    expect(refused.status).toBe(403);
    await refused.text();
    const afterRefusal = await healthErrors();
    expect(afterRefusal["reply wait:Error:unknown"]?.count).toBe(1);

    const invalid = await fetch(base + waitPath("claude", "&wait=56"));
    expect(invalid.status).toBe(400);
    await invalid.text();
    expect(await healthErrors()).toEqual(afterRefusal);
  });
});

describe("OMP fence cache that cannot be deleted", () => {
  type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
  const interactiveCtx = { mode: "tui", cwd: "/synthetic/project", sessionManager: { getSessionId: () => "synthetic-session" } };
  const originalFetch = globalThis.fetch;
  const originalUrl = process.env.DASH_URL;
  const originalHome = process.env.HOME;
  let handlers: Map<string, Handler>;

  beforeEach(() => {
    handlers = new Map();
    process.env.DASH_URL = "http://127.0.0.1:4777/synthetic-omp";
    extension({ on: (name: string, handler: Handler) => handlers.set(name, handler) });
  });
  afterEach(() => {
    globalThis.fetch = (() => Promise.resolve(new Response("{}"))) as unknown as typeof fetch;
    handlers.get("session_shutdown")?.({}, interactiveCtx);
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete process.env.DASH_URL; else process.env.DASH_URL = originalUrl;
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
  });

  test("a hub 'no goal' answer is honoured even when the cache file cannot be deleted", async () => {
    const home = mkdtempSync(join(tmpdir(), "dash-omp-clear-"));
    const cacheDir = join(home, ".omp", "cache", "dash-autopilot-fence");
    process.env.HOME = home;
    let hubAnswer: Record<string, unknown> = {};
    globalThis.fetch = ((url: string | URL | Request) => {
      if (String(url).includes("/hook/fence")) return Promise.resolve(Response.json(hubAnswer));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const logged: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
    const toolCall = () => handlers.get("tool_call")!({ toolName: "Bash", args: { command: "echo safe" } }, interactiveCtx);
    const cacheFiles = () => readdirSync(cacheDir).filter(name => name.endsWith(".json"));
    try {
      hubAnswer = { active_goal: true, goal_id: 7, expires_at: Date.now() + 60_000, remaining_ttl_ms: 60_000,
        permissionDecision: "deny", reason: "dash autopilot fence (synthetic): ask the owner" };
      expect(await toolCall()).toMatchObject({ block: true, reason: "dash autopilot fence (synthetic): ask the owner" });
      expect(cacheFiles()).toHaveLength(1);

      // A non-empty directory at the record's path makes unlink fail for every user, root included.
      const record = join(cacheDir, cacheFiles()[0]!);
      rmSync(record);
      mkdirSync(record);
      writeFileSync(join(record, "synthetic-blocker"), "");
      hubAnswer = { active_goal: false, goal_id: null, expires_at: null, remaining_ttl_ms: 0 };
      expect(await toolCall()).toBeUndefined();
      expect(logged).toEqual(["dash omp_fence_clear_failed"]);
      expect(lstatSync(record).isDirectory()).toBe(true);
      expect(cacheFiles()).toHaveLength(1);

      globalThis.fetch = (() => { throw new Error("synthetic hub outage"); }) as unknown as typeof fetch;
      expect(await toolCall()).toMatchObject({
        block: true, reason: "dash hub unreachable; autopilot state unconfirmed, ask the owner",
      });
    } finally {
      console.error = originalError;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
