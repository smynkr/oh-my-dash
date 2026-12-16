import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join } from "node:path";

const script = join(process.cwd(), "scripts/claude-approval.py");
const servers: Array<ReturnType<typeof Bun.serve>> = [];
type Decision = { decision?: unknown; inputHash?: unknown };
type FakeOptions = { registerStatus?: number; waitStatus?: number; decision?: Decision; pendingMs?: number };
type HubRequest = { path: string; method: string; host: string | null; entrypoint: string | null; query: Record<string, string>; body?: any };

function fakeHub(options: FakeOptions = {}) {
  const requests: HubRequest[] = [];
  let waited = () => {};
  const firstWait = new Promise<void>(resolve => { waited = resolve; });
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const item: HubRequest = { path: url.pathname, method: request.method, host: request.headers.get("x-dash-host"),
        entrypoint: request.headers.get("x-dash-entrypoint"), query: Object.fromEntries(url.searchParams) };
      if (request.method === "POST") item.body = await request.json();
      requests.push(item);
      if (url.pathname === "/approval/register") return Response.json({}, { status: options.registerStatus ?? 201 });
      if (url.pathname === "/approval/wait") {
        waited();
        if (options.pendingMs !== undefined) { await Bun.sleep(options.pendingMs); return new Response(null, { status: 204 }); }
        if (options.waitStatus && options.waitStatus !== 200) return new Response(null, { status: options.waitStatus });
        return Response.json(options.decision ?? {});
      }
      if (url.pathname === "/approval/cancel") return Response.json({ ok: true });
      return Response.json({ error: "not found" }, { status: 404 });
    },
  });
  servers.push(server);
  return { base: `http://127.0.0.1:${server.port}`, requests, firstWait };
}

function spawnHook(base: string, payload: unknown, options: { timeoutMs?: string; entrypoint?: string } = {}) {
  const proc = Bun.spawn(["python3", script, "--hub-url", base, "--host", "synthetic-host", "--timeout-ms", options.timeoutMs ?? "10000"], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
    env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: options.entrypoint ?? "cli" },
  });
  proc.stdin.write(JSON.stringify(payload));
  proc.stdin.end();
  const done = Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    .then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
  return { proc, done };
}
const runHook = (base: string, payload: unknown, options?: { timeoutMs?: string; entrypoint?: string }) => spawnHook(base, payload, options).done;

const payload = (overrides: Record<string, unknown> = {}) => ({
  hook_event_name: "PermissionRequest", session_id: "synthetic_session", tool_name: "Bash",
  tool_input: { description: "List files", command: "ls -la — café" }, cwd: "/work/repo", permission_mode: "default",
  permission_suggestions: [], ...overrides,
});
// The helper's canonical form: sorted keys, no spaces, non-ASCII kept.
const canonical = '{"command":"ls -la — café","description":"List files"}';
const hash = createHash("sha256").update(canonical, "utf8").digest("hex");

afterEach(() => { for (const server of servers.splice(0)) server.stop(true); });

describe("Claude PermissionRequest approval hook", () => {
  test("registers the exact canonical input and prints an allow decision", async () => {
    const hub = fakeHub({ decision: { decision: "allow", inputHash: hash } });
    const result = await runHook(hub.base, payload());
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    const [register, wait] = hub.requests;
    expect(register).toMatchObject({ path: "/approval/register", method: "POST", host: "synthetic-host", entrypoint: "cli" });
    expect(register.body).toEqual({ sessionId: "synthetic_session", invocationId: register.body.invocationId, toolName: "Bash",
      toolInput: canonical, inputHash: hash, cwd: "/work/repo", permissionMode: "default", timeoutMs: 10000 });
    expect(register.body.invocationId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(wait).toMatchObject({ path: "/approval/wait", method: "GET",
      query: { session: "synthetic_session", approval: register.body.invocationId, wait: "9" } });
    // A delivered decision needs no cancellation.
    expect(hub.requests.map(r => r.path)).toEqual(["/approval/register", "/approval/wait"]);
  });

  test("prints a deny decision with the owner message", async () => {
    const hub = fakeHub({ decision: { decision: "deny", inputHash: hash } });
    const result = await runHook(hub.base, payload());
    expect(JSON.parse(result.stdout)).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: "The owner denied this tool call remotely from Dash." } } });
  });

  for (const [name, decision] of [
    ["a decision for another input", { decision: "allow", inputHash: "0".repeat(64) }],
    ["an unknown decision", { decision: "ask", inputHash: hash }],
    ["a malformed body", { inputHash: hash }],
  ] as const) {
    test(`${name} prints nothing and cancels the registration`, async () => {
      const hub = fakeHub({ decision });
      const result = await runHook(hub.base, payload());
      expect(result.stdout).toBe("");
      expect(hub.requests.at(-1)).toMatchObject({ path: "/approval/cancel", method: "DELETE",
        query: { session: "synthetic_session", approval: hub.requests[0].body.invocationId } });
    });
  }

  test("a refused registration or a gone approval prints nothing", async () => {
    for (const options of [{ registerStatus: 404 }, { waitStatus: 410 }, { waitStatus: 500 }]) {
      const hub = fakeHub(options);
      const result = await runHook(hub.base, payload());
      expect(result.stdout).toBe("");
      expect(hub.requests.at(-1)?.path).toBe("/approval/cancel");
    }
  });

  test("the terminal answering (SIGTERM) cancels the registration and prints nothing", async () => {
    const hub = fakeHub({ pendingMs: 5_000 });
    const hook = spawnHook(hub.base, payload(), { timeoutMs: "60000" });
    await hub.firstWait;
    hook.proc.kill("SIGTERM");
    const result = await hook.done;
    expect(result.stdout).toBe("");
    expect(hub.requests.at(-1)).toMatchObject({ path: "/approval/cancel", method: "DELETE" });
  });

  test("the deadline ends the wait with no decision", async () => {
    const hub = fakeHub({ pendingMs: 200 });
    const started = performance.now();
    const result = await runHook(hub.base, payload(), { timeoutMs: "10000" });
    const elapsed = performance.now() - started;
    expect(result.stdout).toBe("");
    expect(elapsed).toBeGreaterThanOrEqual(9_500);
    expect(elapsed).toBeLessThan(14_000);
    expect(hub.requests.filter(r => r.path === "/approval/wait").length).toBeGreaterThan(1);
    expect(hub.requests.at(-1)?.path).toBe("/approval/cancel");
  }, 20_000);

  test("it never asks the hub outside an interactive CLI session or for an input it cannot show", async () => {
    const hub = fakeHub({ decision: { decision: "allow", inputHash: hash } });
    const cases: Array<[unknown, { timeoutMs?: string; entrypoint?: string }]> = [
      [payload(), { entrypoint: "sdk-cli" }],
      [payload(), { timeoutMs: "9999" }],
      [payload(), { timeoutMs: "3600001" }],
      [payload({ tool_name: "AskUserQuestion" }), {}],
      [payload({ tool_name: "ExitPlanMode" }), {}],
      [payload({ hook_event_name: "PreToolUse" }), {}],
      [payload({ session_id: "../etc" }), {}],
      [payload({ tool_name: "Bash;rm" }), {}],
      [payload({ tool_input: "ls" }), {}],
      [payload({ tool_input: { command: "x".repeat(64 * 1024) } }), {}],
    ];
    for (const [input, options] of cases) {
      const result = await runHook(hub.base, input, options);
      expect(result.stdout).toBe("");
      expect(result.exitCode).toBe(0);
    }
    expect(hub.requests).toEqual([]);
  });

  test("an unusable cwd or mode is sent as null rather than refused", async () => {
    const hub = fakeHub({ decision: { decision: "allow", inputHash: hash } });
    await runHook(hub.base, payload({ cwd: "x".repeat(4097), permission_mode: "accept edits" }));
    expect(hub.requests[0].body).toMatchObject({ cwd: null, permissionMode: null });
  });
});
