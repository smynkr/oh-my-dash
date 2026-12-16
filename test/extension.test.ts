import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import extension, { chooseDelivery, resolveHost } from "../omp-extension/dash.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
const originalFetch = globalThis.fetch;
const originalUrl = process.env.DASH_URL;
const originalHeadless = process.env.DASH_ALLOW_HEADLESS;
const originalReplyUrl = process.env.DASH_REPLY_URL;
const originalHost = process.env.DASH_HOST;
const originalHome = process.env.HOME;
let handlers: Map<string, Handler>;
let posts: Array<{ url: string; body: Record<string, unknown>; options: RequestInit }>;
const interactiveCtx = { mode: "tui", cwd: "/synthetic/project", sessionManager: { getSessionId: () => "synthetic-session" } };
const headlessCtx = { ...interactiveCtx, mode: "rpc" };

function fire(name: string, event: Record<string, unknown> = {}, ctx: Record<string, unknown> = interactiveCtx): void {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`Missing handler: ${name}`);
  handler(event, ctx);
}

beforeEach(() => {
  handlers = new Map();
  posts = [];
  process.env.DASH_URL = "http://127.0.0.1:4777/synthetic-omp";
  delete process.env.DASH_REPLY_URL;
  delete process.env.DASH_HOST;
  delete process.env.DASH_ALLOW_HEADLESS;
  globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
    if (String(url).includes("/reply/wait/omp")) return Promise.resolve(new Response(null, { status: 404 }));
    if (String(url).includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
    if (String(url).includes("/reply/ack")) return Promise.resolve(new Response("{}"));
    posts.push({ url: String(url), body: JSON.parse(String(options?.body)), options: options ?? {} });
    return Promise.resolve(new Response("{}"));
  }) as typeof fetch;
  extension({ on: (name, handler) => handlers.set(name, handler), getSessionName: () => "Synthetic title" });
});

afterEach(() => {
  const shutdown = handlers.get("session_shutdown");
  shutdown?.({}, interactiveCtx);
  globalThis.fetch = originalFetch;
  if (originalUrl === undefined) delete process.env.DASH_URL;
  else process.env.DASH_URL = originalUrl;
  if (originalHeadless === undefined) delete process.env.DASH_ALLOW_HEADLESS;
  else process.env.DASH_ALLOW_HEADLESS = originalHeadless;
  if (originalReplyUrl === undefined) delete process.env.DASH_REPLY_URL;
  else process.env.DASH_REPLY_URL = originalReplyUrl;
  if (originalHost === undefined) delete process.env.DASH_HOST;
  else process.env.DASH_HOST = originalHost;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
});

describe("OMP feed extension", () => {
  test("resolveHost accepts a valid override and falls back for invalid values", () => {
    const fallback = () => "Fallback.Host.example";
    expect(resolveHost({}, fallback)).toBe("Fallback");
    expect(resolveHost({ DASH_HOST: "" }, fallback)).toBe("Fallback");
    expect(resolveHost({ DASH_HOST: "WORKSTATION" }, fallback)).toBe("WORKSTATION");
    for (const DASH_HOST of ["bad.label", "has space", "x".repeat(65)]) {
      expect(resolveHost({ DASH_HOST }, fallback)).toBe("Fallback");
    }
  });

const syntheticAskQuestions = [
  {
    id: "synthetic-choice", header: "Choice", question: "Choose a synthetic route?",
    options: [
      { label: "1. Synthetic option one", description: "First description" },
      { label: "3. Synthetic option three", description: "Recommended description", preview: "Synthetic preview" },
      { label: "4. Synthetic option four" },
    ],
    recommended: 1,
  },
  {
    id: "synthetic-flags", question: "Choose synthetic flags?",
    options: [{ label: "Alpha" }, { label: "Beta" }],
    multi: true,
  },
];

  test("ask tool start preserves every structured question and its option metadata", () => {
    fire("tool_execution_start", { toolName: "ask", toolCallId: "synthetic-call", args: { questions: syntheticAskQuestions } });
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ host: expect.any(String), harness: "omp", sessionId: "synthetic-session", kind: "question", cwd: "/synthetic/project", title: "Synthetic title", text: "Choose a synthetic route?\nChoose synthetic flags?", interactive: true });
    expect(posts[0].body.questionIdentity).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(posts[0].body.questionData).toEqual(syntheticAskQuestions);
    expect(posts[0].url).toBe(process.env.DASH_URL!);
    expect(posts[0].options.method).toBe("POST");
    expect(posts[0].options.signal).toBeInstanceOf(AbortSignal);
  });

  test("matching ask tool end answers only the same pending question identity", () => {
    fire("tool_execution_start", { toolName: "ask", toolCallId: "synthetic-call", args: { questions: syntheticAskQuestions } });
    const identity = posts[0].body.questionIdentity;
    posts.length = 0;
    fire("tool_execution_end", { toolName: "ask", toolCallId: "synthetic-call" });
    expect(posts.map((post) => ({ kind: post.body.kind, identity: post.body.questionIdentity }))).toEqual([
      { kind: "question_answered", identity },
    ]);
  });

  test("approval request posts a permission with the tool name", () => {
    fire("tool_approval_requested", { toolName: "synthetic-tool" });
    expect(posts.map((post) => ({ kind: post.body.kind, detail: post.body.detail }))).toEqual([{ kind: "permission", detail: "synthetic-tool" }]);
  });

  test("approval resolution posts question_answered", () => {
    fire("tool_approval_resolved", { toolName: "synthetic-tool" });
    expect(posts.map((post) => post.body.kind)).toEqual(["question_answered"]);
  });

  test("agent_end extracts final assistant text blocks", () => {
    fire("agent_end", { willContinue: false, messages: [
      { role: "assistant", content: [{ type: "text", text: "Synthetic " }, { type: "toolCall", name: "noop" }, { type: "text", text: "response" }] },
    ] });
    expect(posts.map((post) => ({ kind: post.body.kind, text: post.body.text }))).toEqual([{ kind: "response", text: "Synthetic response" }]);
  });

  test("agent_end omits a response when the agent will continue", () => {
    fire("agent_end", { willContinue: true, messages: [{ role: "assistant", content: [{ type: "text", text: "Synthetic response" }] }] });
    expect(posts).toHaveLength(0);
  });

  test("session_stop does not duplicate an agent_end response", () => {
    const assistant = { role: "assistant", content: [{ type: "text", text: "Synthetic response" }] };
    fire("agent_end", { willContinue: false, messages: [assistant] });
    fire("session_stop", { last_assistant_message: assistant });
    expect(posts.map((post) => post.body.kind)).toEqual(["response"]);
  });

  test("fetch failure never escapes an event handler", () => {
    globalThis.fetch = (() => { throw new Error("synthetic fetch failure"); }) as unknown as typeof fetch;
    expect(() => fire("session_start")).not.toThrow();
  });

  test("each idle TUI heartbeats independently until shutdown, even without a reply loop", () => {
    const originalInterval = globalThis.setInterval, originalClear = globalThis.clearInterval;
    const ticks = new Set<() => void>();
    // Use the callback itself as the timer handle so the test can advance only the live timers.
    globalThis.setInterval = ((fn: () => void) => { ticks.add(fn); return fn; }) as unknown as typeof setInterval;
    globalThis.clearInterval = ((fn: () => void) => { ticks.delete(fn); }) as unknown as typeof clearInterval;
    const other = { ...interactiveCtx, sessionManager: { getSessionId: () => "other-session" } };
    // Every terminal is its own OMP process and loads its own instance of the extension.
    const otherHandlers = new Map<string, Handler>();
    extension({ on: (name, handler) => otherHandlers.set(name, handler), getSessionName: () => "Other title" });
    try {
      fire("session_start", {}, headlessCtx);
      expect(ticks.size).toBe(0);
      fire("session_start");
      fire("session_start");
      otherHandlers.get("session_start")!({}, other);
      posts.length = 0;
      for (const tick of ticks) tick();
      expect(posts.map(p => p.body)).toEqual([{ sessionId: "synthetic-session" }, { sessionId: "other-session" }]);
      expect(posts[0].url).toBe("http://127.0.0.1:4777/ingest/liveness/omp");
      expect(new Headers(posts[0].options.headers).get("X-Dash-Host")).toBe(resolveHost(process.env));
      fire("session_shutdown");
      posts.length = 0;
      for (const tick of ticks) tick();
      expect(posts.map(p => p.body)).toEqual([{ sessionId: "other-session" }]);
      otherHandlers.get("session_shutdown")!({}, other);
      expect(ticks.size).toBe(0);
    } finally {
      globalThis.setInterval = originalInterval;
      globalThis.clearInterval = originalClear;
    }
  });

  // /new, /resume, fork and branch replace the session inside one OMP process without another session_start.
  function switchingTerminal(extra: Record<string, unknown> = {}) {
    const state = { id: "first-session" };
    const ctx = { ...interactiveCtx, ...extra, sessionManager: { getSessionId: () => state.id } };
    return { state, ctx };
  }
  function fakeIntervals() {
    const originalInterval = globalThis.setInterval, originalClear = globalThis.clearInterval;
    const ticks = new Set<() => void>();
    globalThis.setInterval = ((fn: () => void) => { ticks.add(fn); return fn; }) as unknown as typeof setInterval;
    globalThis.clearInterval = ((fn: () => void) => { ticks.delete(fn); }) as unknown as typeof clearInterval;
    return { ticks, restore: () => { globalThis.setInterval = originalInterval; globalThis.clearInterval = originalClear; } };
  }
  const feed = () => posts.filter(p => !p.url.includes("/ingest/liveness/omp"))
    .map(p => ({ sessionId: p.body.sessionId, kind: p.body.kind, detail: p.body.detail, title: p.body.title, text: p.body.text }));
  const beats = () => posts.filter(p => p.url.includes("/ingest/liveness/omp"))
    .map(p => ({ body: p.body, activity: new Headers(p.options.headers).get("X-Dash-Activity") }));

  test("a session switch moves the heartbeat and reply poller, ends the old session and starts the new one", async () => {
    const waits: Array<{ session: string | null; signal: AbortSignal }> = [];
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) {
        const signal = options?.signal as AbortSignal;
        waits.push({ session: new URL(value).searchParams.get("session"), signal });
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      }
      posts.push({ url: value, body: JSON.parse(String(options?.body)), options: options ?? {} });
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const timers = fakeIntervals();
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), getSessionName: () => `Title of ${state.id}`, sendUserMessage: () => {} });
      fire("session_start", {}, ctx);
      state.id = "second-session";
      fire("session_switch", { reason: "resume", previousSessionFile: "/synthetic/first.jsonl" }, ctx);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(waits.map(w => [w.session, w.signal.aborted])).toEqual([["first-session", true], ["second-session", false]]);
      // The old session ends under its own id, without the title or cwd of the session that replaced it.
      expect(posts.find(p => p.body.kind === "session_end")!.body)
        .toEqual({ host: resolveHost(process.env), harness: "omp", sessionId: "first-session", kind: "session_end", interactive: true });
      // An end waits for the earlier posts of its own session, so only the order within a session is fixed.
      const of = (id: string) => feed().filter(e => e.sessionId === id);
      expect(of("first-session")).toEqual([
        { sessionId: "first-session", kind: "session_start", detail: undefined, title: "Title of first-session", text: undefined },
        { sessionId: "first-session", kind: "session_end", detail: undefined, title: undefined, text: undefined },
      ]);
      expect(of("second-session")).toEqual([
        { sessionId: "second-session", kind: "session_start", detail: "resume", title: "Title of second-session", text: undefined },
      ]);
      expect(feed().length).toBe(3);
      posts.length = 0;
      for (const tick of timers.ticks) tick();
      expect(beats()).toEqual([{ body: { sessionId: "second-session" }, activity: "idle" }]);

      posts.length = 0;
      fire("session_switch", { reason: "resume" }, ctx);
      expect(posts).toEqual([]);
      state.id = "third-session";
      fire("session_switch", { reason: "new" }, ctx);
      state.id = "fourth-session";
      fire("session_branch", { previousSessionFile: "/synthetic/third.jsonl" }, ctx);
      await new Promise((resolve) => setTimeout(resolve, 0));
      const kinds = (id: string) => of(id).map(e => [e.kind, e.detail]);
      expect(kinds("second-session")).toEqual([["session_end", undefined]]);
      expect(kinds("third-session")).toEqual([["session_start", undefined], ["session_end", undefined]]);
      expect(kinds("fourth-session")).toEqual([["session_start", "fork"]]);
      expect(feed().length).toBe(4);
      expect(waits.filter(w => !w.signal.aborted).map(w => w.session)).toEqual(["fourth-session"]);

      posts.length = 0;
      fire("session_shutdown", {}, ctx);
      expect(feed().map(e => [e.sessionId, e.kind])).toEqual([["fourth-session", "session_end"]]);
      expect(timers.ticks.size).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(waits.every(w => w.signal.aborted)).toBe(true);
    } finally { timers.restore(); }
  });

  test("a reply committed for a session the terminal has left is never injected into its replacement", async () => {
    const reports: string[] = [], sends: unknown[][] = [], ackBodies: string[] = [];
    const commit = Promise.withResolvers<Response>();
    let waits = 0;
    const oldError = console.error;
    console.error = (...args: unknown[]) => { reports.push(args.map(String).join(" ")); };
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return ++waits === 1
        ? Promise.resolve(Response.json({ id: 21, text: "synthetic reply for the first session", source: "web" }))
        : new Promise(() => {});
      if (value.includes("/reply/commit")) return commit.promise;
      if (value.includes("/reply/ack")) {
        // The poller's own signal is already aborted, so the acknowledgement must not ride on it.
        if ((options?.signal as AbortSignal | undefined)?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
        ackBodies.push(String(options?.body));
      }
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
      fire("session_start", {}, ctx);
      await new Promise((resolve) => setTimeout(resolve, 0));
      state.id = "second-session";
      fire("session_switch", { reason: "new" }, ctx);
      commit.resolve(Response.json({ ok: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sends).toEqual([]);
      // The hub holds the commit and would record the reply as delivered, so it is told the reply was never sent.
      expect(ackBodies.map(body => JSON.parse(body))).toEqual([{ id: 21, waiter: expect.any(String), outcome: "unsent" }]);
      expect(reports).toEqual([]);
    } finally { console.error = oldError; }
  });

  test("a commit cut off by leaving the session is reported to the hub as not sent", async () => {
    const sends: unknown[][] = [], ackBodies: string[] = [];
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url), signal = options?.signal as AbortSignal | undefined;
      if (value.includes("/reply/wait/omp")) return ++waits === 1
        ? Promise.resolve(Response.json({ id: 23, text: "synthetic reply for the first session", source: "telegram" }))
        : new Promise(() => {});
      // The hub may have applied the commit before the request was cut off; the extension cannot tell.
      if (value.includes("/reply/commit")) return new Promise((_resolve, reject) =>
        signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      if (value.includes("/reply/ack")) {
        if (signal?.aborted) return Promise.reject(new DOMException("aborted", "AbortError"));
        ackBodies.push(String(options?.body));
      }
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
    fire("session_start", {}, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    state.id = "second-session";
    fire("session_switch", { reason: "resume" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sends).toEqual([]);
    expect(ackBodies.map(body => JSON.parse(body))).toEqual([{ id: 23, waiter: expect.any(String), outcome: "unsent" }]);
  });

  test("a hub that refuses the not-sent acknowledgement leaves the send reported as uncertain", async () => {
    const reports: string[] = [], sends: unknown[][] = [];
    const commit = Promise.withResolvers<Response>();
    let waits = 0;
    const oldError = console.error;
    console.error = (...args: unknown[]) => { reports.push(args.map(String).join(" ")); };
    globalThis.fetch = ((url: string | URL | Request) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return ++waits === 1
        ? Promise.resolve(Response.json({ id: 24, text: "synthetic reply for the first session", source: "web" }))
        : new Promise(() => {});
      if (value.includes("/reply/commit")) return commit.promise;
      // A hub from before this acknowledgement existed answers 400 and keeps the commit.
      if (value.includes("/reply/ack")) return Promise.resolve(Response.json({ error: "bad request" }, { status: 400 }));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
      fire("session_start", {}, ctx);
      await new Promise((resolve) => setTimeout(resolve, 0));
      state.id = "second-session";
      fire("session_switch", { reason: "new" }, ctx);
      commit.resolve(Response.json({ ok: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sends).toEqual([]);
      expect(reports).toEqual(["dash omp_send_uncertain"]);
    } finally { console.error = oldError; }
  });

  test("a reply leased for a session the terminal has left is deferred, not injected", async () => {
    const sends: unknown[][] = [], ackBodies: string[] = [];
    const lease = Promise.withResolvers<Response>();
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return ++waits === 1 ? lease.promise : new Promise(() => {});
      if (value.includes("/reply/ack")) ackBodies.push(String(options?.body));
      return Promise.resolve(value.includes("/reply/commit") ? Response.json({ ok: true }) : new Response("{}"));
    }) as typeof fetch;
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
    fire("session_start", {}, ctx);
    state.id = "second-session";
    fire("session_switch", { reason: "resume" }, ctx);
    lease.resolve(Response.json({ id: 22, text: "synthetic reply for the first session", source: "telegram" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sends).toEqual([]);
    expect(ackBodies.map(body => JSON.parse(body))).toEqual([expect.objectContaining({ id: 22, outcome: "deferred" })]);
  });

  for (const outcome of ["lands", "fails"] as const) {
    test(`a session resumed while its end is still being posted starts only after that post ${outcome}`, async () => {
      const slowEnd = Promise.withResolvers<Response>();
      let held = false;
      globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
        const value = String(url);
        if (value.includes("/reply/wait/omp")) return new Promise(() => {});
        const body = JSON.parse(String(options?.body));
        posts.push({ url: value, body, options: options ?? {} });
        if (!held && body.kind === "session_end" && body.sessionId === "first-session") { held = true; return slowEnd.promise; }
        return Promise.resolve(new Response("{}"));
      }) as typeof fetch;
      const timers = fakeIntervals();
      const { state, ctx } = switchingTerminal({ isIdle: () => true });
      const sent = (id: string) => feed().filter(e => e.sessionId === id).map(e => e.kind);
      try {
        extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
        fire("session_start", {}, ctx);
        state.id = "second-session";
        fire("session_switch", { reason: "new" }, ctx);
        state.id = "first-session";
        fire("session_switch", { reason: "resume" }, ctx);
        fire("input", { source: "interactive", text: "synthetic prompt after resuming" }, ctx);
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The hub ends a session for good on session_end, so nothing for the first session may overtake that post.
        expect(sent("first-session")).toEqual(["session_start", "session_end"]);
        expect(sent("second-session")).toEqual(["session_start", "session_end"]);

        if (outcome === "lands") slowEnd.resolve(new Response("{}"));
        else slowEnd.reject(new DOMException("timed out", "TimeoutError"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(sent("first-session")).toEqual(["session_start", "session_end", "session_start", "prompt"]);
        expect(sent("second-session")).toEqual(["session_start", "session_end"]);
        expect(feed().at(-2)).toMatchObject({ kind: "session_start", detail: "resume" });
      } finally { timers.restore(); }
    });
  }

  test("a session left twice in quick succession gets its start and its second end in that order", async () => {
    const slowEnd = Promise.withResolvers<Response>(), slowStart = Promise.withResolvers<Response>();
    let firstEnds = 0, firstStarts = 0;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return new Promise(() => {});
      const body = JSON.parse(String(options?.body));
      posts.push({ url: value, body, options: options ?? {} });
      if (body.sessionId === "first-session" && body.kind === "session_end" && ++firstEnds === 1) return slowEnd.promise;
      if (body.sessionId === "first-session" && body.kind === "session_start" && ++firstStarts === 2) return slowStart.promise;
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const timers = fakeIntervals();
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    const first = () => feed().filter(e => e.sessionId === "first-session").map(e => e.kind);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
      fire("session_start", {}, ctx);
      await settle();
      state.id = "second-session";
      fire("session_switch", { reason: "new" }, ctx);
      state.id = "first-session";
      fire("session_switch", { reason: "resume" }, ctx);
      state.id = "second-session";
      fire("session_switch", { reason: "resume" }, ctx);
      await settle();
      // The first end is still on its way: neither the resumed start nor the second end may pass it.
      expect(first()).toEqual(["session_start", "session_end"]);
      slowEnd.resolve(new Response("{}"));
      await settle();
      // The second end waits for the start made before it, so the hub cannot be left with the session live.
      expect(first()).toEqual(["session_start", "session_end", "session_start"]);
      slowStart.resolve(new Response("{}"));
      await settle();
      expect(first()).toEqual(["session_start", "session_end", "session_start", "session_end"]);
    } finally { timers.restore(); }
  });

  test("a session's end waits for a post of that session that is still on its way", async () => {
    const slowStart = Promise.withResolvers<Response>();
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return new Promise(() => {});
      const body = JSON.parse(String(options?.body));
      posts.push({ url: value, body, options: options ?? {} });
      if (body.sessionId === "second-session" && body.kind === "session_start") return slowStart.promise;
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const timers = fakeIntervals();
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    const second = () => feed().filter(e => e.sessionId === "second-session").map(e => e.kind);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
      fire("session_start", {}, ctx);
      await settle();
      state.id = "second-session";
      fire("session_switch", { reason: "new" }, ctx);
      state.id = "third-session";
      fire("session_switch", { reason: "new" }, ctx);
      await settle();
      expect(second()).toEqual(["session_start"]);
      slowStart.resolve(new Response("{}"));
      await settle();
      expect(second()).toEqual(["session_start", "session_end"]);
    } finally { timers.restore(); }
  });

  test("only a session end waits for earlier posts, so a hub that stops answering builds no queue", async () => {
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return new Promise(() => {});
      posts.push({ url: value, body: JSON.parse(String(options?.body)), options: options ?? {} });
      return new Promise(() => {});
    }) as typeof fetch;
    const timers = fakeIntervals();
    try {
      fire("session_start");
      for (let i = 0; i < 60; i++) fire("input", { source: "interactive", text: `synthetic prompt ${i}` });
      // Ordinary posts are never held behind one another: all of them are out although none was answered.
      expect(feed().map(e => e.kind)).toEqual(["session_start", ...Array.from({ length: 60 }, () => "prompt")]);
      // The end waits for them, so it cannot reach the hub before a post made earlier.
      fire("session_shutdown");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(feed().some(e => e.kind === "session_end")).toBe(false);
    } finally { timers.restore(); }
  });

  test("a resumed session the hub still counts as ended keeps asking for replies until the hub has it back", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      delays.push(Number(delay));
      return originalSetTimeout(callback, 0, ...args);
    }) as typeof setTimeout;
    const settle = () => new Promise((resolve) => originalSetTimeout(resolve, 5));
    const sends: unknown[][] = [];
    let resumed = false, answered = 0;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) {
        const signal = options?.signal as AbortSignal;
        if (new URL(value).searchParams.get("session") === "first-session" && resumed) {
          // The poll for the resumed session reaches the hub before its session_start: twice the hub still has it ended.
          if (++answered <= 2) return Promise.resolve(new Response(null, { status: 410 }));
          if (answered === 3) return Promise.resolve(Response.json({ id: 31, text: "synthetic reply after resuming", source: "web" }));
        }
        return new Promise<Response>((_resolve, reject) =>
          signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      }
      return Promise.resolve(value.includes("/reply/commit") ? Response.json({ ok: true }) : new Response("{}"));
    }) as typeof fetch;
    const timers = fakeIntervals();
    const { state, ctx } = switchingTerminal({ isIdle: () => true });
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
      fire("session_start", {}, ctx);
      state.id = "second-session";
      fire("session_switch", { reason: "new" }, ctx);
      await settle();
      resumed = true;
      state.id = "first-session";
      fire("session_switch", { reason: "resume" }, ctx);
      for (let turn = 0; turn < 500 && !sends.length; turn++) await new Promise((resolve) => originalSetTimeout(resolve, 1));
      expect(sends).toEqual([["[dash] The owner replied from the dashboard:\nsynthetic reply after resuming"]]);
      // It asks again after one second, then two: soon enough for a start that is on its way.
      expect(delays.filter(delay => delay >= 1000)).toEqual([1000, 2000]);
      fire("session_shutdown", {}, ctx);
    } finally { timers.restore(); globalThis.setTimeout = originalSetTimeout; }
  });

  test("polling a session the hub keeps ended slows to once a minute and stops when the terminal leaves it", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      delays.push(Number(delay));
      return originalSetTimeout(callback, 0, ...args);
    }) as typeof setTimeout;
    const settle = () => new Promise((resolve) => originalSetTimeout(resolve, 5));
    let waits = 0, held: PromiseWithResolvers<Response> | undefined;
    globalThis.fetch = ((url: string | URL | Request) => {
      if (!String(url).includes("/reply/wait/omp")) return Promise.resolve(new Response("{}"));
      if (++waits <= 8) return Promise.resolve(new Response(null, { status: 410 }));
      // The ninth answer is held past the shutdown, as a response already on its way would be.
      held = Promise.withResolvers<Response>();
      return held.promise;
    }) as typeof fetch;
    const timers = fakeIntervals();
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
      fire("session_start", {}, { ...interactiveCtx, isIdle: () => true });
      for (let turn = 0; turn < 500 && waits < 9; turn++) await new Promise((resolve) => originalSetTimeout(resolve, 1));
      expect(delays.filter(delay => delay >= 1000)).toEqual([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
      expect(waits).toBe(9);
      fire("session_shutdown");
      held!.resolve(new Response(null, { status: 410 }));
      await settle();
      expect(waits).toBe(9);
    } finally { timers.restore(); globalThis.setTimeout = originalSetTimeout; }
  });

  test("an unannounced session change moves the poller and heartbeat without ending or starting sessions", () => {
    const timers = fakeIntervals();
    const { state, ctx } = switchingTerminal();
    try {
      fire("session_start", {}, ctx);
      state.id = "second-session";
      fire("input", { source: "interactive", text: "synthetic prompt" }, ctx);
      expect(feed().map(e => [e.sessionId, e.kind])).toEqual([["first-session", "session_start"], ["second-session", "prompt"]]);
      // Only an id reported by the session manager can move the terminal.
      fire("agent_end", { sessionId: "stray-session", messages: [] }, { mode: "tui", cwd: "/synthetic/project" });
      posts.length = 0;
      for (const tick of timers.ticks) tick();
      expect(beats().map(b => b.body)).toEqual([{ sessionId: "second-session" }]);
    } finally { timers.restore(); }
  });

  test("a command line typed into an idle session is a prompt only once a turn starts", () => {
    const idle = { ...interactiveCtx, isIdle: () => true }, busy = { ...interactiveCtx, isIdle: () => false };
    const prompts = () => feed().filter(e => e.kind === "prompt").map(e => e.text);
    const originalHrtime = process.hrtime.bigint;
    let offsetMs = 0n;
    process.hrtime.bigint = () => originalHrtime() + offsetMs * 1_000_000n;
    try {
      // /resume, /model and the like never start a turn; the next ordinary prompt replaces them.
      fire("input", { source: "interactive", text: "/resume" }, idle);
      fire("input", { source: "interactive", text: "!ls" }, idle);
      expect(prompts()).toEqual([]);
      fire("input", { source: "interactive", text: "synthetic ordinary prompt" }, idle);
      fire("agent_start", {}, busy);
      expect(prompts()).toEqual(["synthetic ordinary prompt"]);

      // A skill or template command does start a turn.
      posts.length = 0;
      fire("input", { source: "interactive", text: "/skill:synthetic run it" }, idle);
      expect(prompts()).toEqual([]);
      fire("agent_start", {}, busy);
      fire("agent_start", {}, busy);
      expect(prompts()).toEqual(["/skill:synthetic run it"]);

      // A turn that starts for another reason does not adopt an old or superseded command line.
      posts.length = 0;
      fire("input", { source: "interactive", text: "/model" }, idle);
      fire("input", { source: "extension", text: "synthetic injected reply" }, idle);
      fire("agent_start", {}, busy);
      fire("input", { source: "interactive", text: "$ 1 + 1" }, idle);
      offsetMs = 10_001n;
      fire("agent_start", {}, busy);
      expect(prompts()).toEqual([]);

      // While a turn is running the line steers it, and without isIdle() nothing is known: both post at once.
      fire("input", { source: "interactive", text: "/skill:synthetic steer" }, busy);
      fire("input", { source: "interactive", text: "/unknown-idle-state" });
      expect(prompts()).toEqual(["/skill:synthetic steer", "/unknown-idle-state"]);
    } finally { process.hrtime.bigint = originalHrtime; }
  });

  test("a command line typed while a continuation is scheduled is not taken for the prompt that started it", () => {
    const idle = { ...interactiveCtx, isIdle: () => true }, busy = { ...interactiveCtx, isIdle: () => false };
    const prompts = () => feed().filter(e => e.kind === "prompt").map(e => e.text);
    fire("input", { source: "interactive", text: "synthetic ordinary prompt" }, idle);
    fire("agent_start", {}, busy);
    // The run pauses with a continuation scheduled (a retry, say) and the terminal reads as idle meanwhile.
    fire("agent_end", { willContinue: true, messages: [] }, idle);
    fire("input", { source: "interactive", text: "/model" }, idle);
    fire("agent_start", {}, busy);
    expect(prompts()).toEqual(["synthetic ordinary prompt"]);

    // Once the run has really ended, a command that starts a turn counts again.
    fire("agent_end", { messages: [] }, idle);
    fire("input", { source: "interactive", text: "/skill:synthetic run it" }, idle);
    fire("agent_start", {}, busy);
    expect(prompts()).toEqual(["synthetic ordinary prompt", "/skill:synthetic run it"]);
  });

  test("the heartbeat claims busy or idle only when the agent loop state is known", () => {
    const timers = fakeIntervals();
    let idle: unknown = true;
    const ctx = { ...interactiveCtx, isIdle: () => { if (idle === "throw") throw new Error("synthetic"); return idle; } };
    const beat = () => { posts.length = 0; for (const tick of timers.ticks) tick(); return beats(); };
    try {
      fire("session_start", {}, ctx);
      expect(beat()).toEqual([{ body: { sessionId: "synthetic-session" }, activity: "idle" }]);
      idle = false;
      expect(beat()).toEqual([{ body: { sessionId: "synthetic-session" }, activity: "busy" }]);
      // A retry, compaction or background wait leaves the loop idle although the run is not over.
      idle = true;
      fire("agent_end", { willContinue: true, messages: [] }, ctx);
      expect(beat()).toEqual([{ body: { sessionId: "synthetic-session" }, activity: null }]);
      fire("agent_start", {}, ctx);
      expect(beat()[0].activity).toBe("idle");
      fire("agent_end", { willContinue: true, messages: [] }, ctx);
      fire("agent_end", { messages: [] }, ctx);
      expect(beat()[0].activity).toBe("idle");
      for (const unknown of ["throw", undefined, "yes"]) {
        idle = unknown;
        expect(beat()).toEqual([{ body: { sessionId: "synthetic-session" }, activity: null }]);
      }
      fire("session_shutdown", {}, ctx);
      fire("session_start");
      expect(beat()).toEqual([{ body: { sessionId: "synthetic-session" }, activity: null }]);
    } finally { timers.restore(); }
  });

  test("a session that stops after a scheduled continuation gets its idle claim back", () => {
    const timers = fakeIntervals();
    const ctx = { ...interactiveCtx, isIdle: () => true };
    const beat = () => { posts.length = 0; for (const tick of timers.ticks) tick(); return beats(); };
    try {
      fire("session_start", {}, ctx);
      fire("agent_end", { willContinue: true, messages: [] }, ctx);
      expect(beat()).toEqual([{ body: { sessionId: "synthetic-session" }, activity: null }]);
      fire("session_stop", {}, ctx);
      expect(beat()).toEqual([{ body: { sessionId: "synthetic-session" }, activity: "idle" }]);
    } finally { timers.restore(); }
  });

  test("non-interactive context does not post", () => {
    fire("session_start", {}, headlessCtx);
    expect(posts).toHaveLength(0);
  });

  test("headless override posts with interactive false", () => {
    process.env.DASH_ALLOW_HEADLESS = "1";
    fire("session_start", {}, headlessCtx);
    expect(posts.map((post) => ({ kind: post.body.kind, interactive: post.body.interactive }))).toEqual([{ kind: "session_start", interactive: false }]);
  });

  test("chooseDelivery prioritizes approvals, asks, idle, then follow-up", () => {
    expect(chooseDelivery({ idle: true, askPending: true, approvals: 1 })).toBe("defer");
    expect(chooseDelivery({ idle: true, askPending: true, approvals: 0 })).toBe("answer_ask");
    expect(chooseDelivery({ idle: true, askPending: false, approvals: 0 })).toBe("prompt");
    expect(chooseDelivery({ idle: false, askPending: false, approvals: 0 })).toBe("followUp");
  });

  test("idle dashboard reply commits before injection with the source prefix and acknowledges sent", async () => {
    const sends: unknown[][] = [];
    const calls: Array<{ url: string; body?: string; method?: string; headers?: Bun.HeadersInit }> = [];
    const sequence: string[] = [];
    let waits = 0;
    process.env.DASH_HOST = "WORKSTATION";
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      calls.push({ url: value, body: typeof options?.body === "string" ? options.body : undefined, method: options?.method, headers: options?.headers });
      if (value.includes("/reply/wait/omp")) {
        waits++;
        return Promise.resolve(waits === 1
          ? Response.json({ id: 7, text: "synthetic owner text", source: "web" })
          : new Response(null, { status: 409 }));
      }
      if (value.includes("/reply/commit")) { sequence.push("commit"); return Promise.resolve(Response.json({ ok: true })); }
      if (value.includes("/reply/ack")) return Promise.resolve(new Response("{}"));
      posts.push({ url: value, body: JSON.parse(String(options?.body)), options: options ?? {} });
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sequence.push("send"); sends.push(args); } });
    fire("session_start", {}, { ...interactiveCtx, isIdle: () => true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sends).toEqual([["[dash] The owner replied from the dashboard:\nsynthetic owner text"]]);
    const commitCall = calls.find((call) => call.url.includes("/reply/commit"));
    expect(commitCall?.method).toBe("POST");
    expect(JSON.parse(commitCall!.body!)).toEqual({ id: 7, waiter: expect.any(String) });
    expect(calls.find((call) => call.url.includes("/reply/wait/omp"))?.url).toContain("commit=1");
    const ack = calls.find((call) => call.url.includes("/reply/ack"));
    expect(JSON.parse(ack!.body!)).toMatchObject({ id: 7, outcome: "sent" });
    expect(posts.at(-1)?.body.host).toBe("WORKSTATION");
    const replyHeaders = calls.filter((call) => call.url.includes("/reply/")).map((call) => call.headers as Record<string, string>);
    expect(replyHeaders.length).toBeGreaterThanOrEqual(3);
    expect(replyHeaders.every((headers) => headers["X-Dash-Host"] === "WORKSTATION")).toBe(true);
    expect(sequence).toEqual(["commit", "send"]);
  });

  test("busy reply uses followUp", async () => {
    const sends: unknown[][] = [];
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request) => {
      if (String(url).includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 8, text: "synthetic busy reply", source: "telegram" }) : new Response(null, { status: 409 }));
      if (String(url).includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
    fire("session_start", {}, { ...interactiveCtx, isIdle: () => false });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sends).toEqual([["[dash] The owner replied from Telegram:\nsynthetic busy reply", { deliverAs: "followUp" }]]);
  });

  test("ask reply steers before abort, and skips abort after ask ends", async () => {
    const order: string[] = [];
    const sentTexts: string[] = [];
    let waits = 0;
    let pending = true;
    globalThis.fetch = ((url: string | URL | Request) => {
      if (String(url).includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 9, text: "synthetic answer", source: "web" }) : new Response(null, { status: 409 }));
      if (String(url).includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (text, opts) => { sentTexts.push(text); order.push(`send:${opts?.deliverAs}`); } });
    const ctx = { ...interactiveCtx, hasPendingMessages: () => pending, abort: () => {
      order.push("abort");
      fire("tool_execution_end", { toolName: "ask", toolCallId: "ask-1" }, ctx);
    } };
    fire("session_start", {}, ctx);
    fire("tool_execution_start", { toolName: "ask", toolCallId: "ask-1", args: { question: "synthetic?" } }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(order.slice(0, 2)).toEqual(["send:steer", "abort"]);
    expect(sentTexts[0]).toBe("[dash] The owner replied from the dashboard, answering your pending question:\nsynthetic answer");

    order.length = 0;
    fire("session_shutdown", {}, ctx);
    waits = 0;
    pending = false;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (_text, opts) => {
      order.push(`send:${opts?.deliverAs}`);
      fire("tool_execution_end", { toolName: "ask", toolCallId: "ask-2" }, ctx);
      pending = false;
    } });
    fire("session_start", {}, ctx);
    fire("tool_execution_start", { toolName: "ask", toolCallId: "ask-2" }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect(order).toEqual(["send:steer"]);
  });

  test("approval pending acknowledges deferred", async () => {
    const calls: string[] = [];
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 10, text: "synthetic deferred reply", source: "web" }) : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) calls.push("commit");
      if (value.includes("/reply/ack")) calls.push(String(options?.body));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
    fire("session_start");
    fire("tool_approval_requested", { toolName: "synthetic-tool" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.parse(calls[0])).toMatchObject({ id: 10, outcome: "deferred" });
    expect(calls).toHaveLength(1);
  });

  test("autopilot delivery seeds a private fence that survives extension restart", async () => {
    const sends: string[] = [];
    const sent = Promise.withResolvers<void>();
    const home = mkdtempSync(join(tmpdir(), "dash-omp-home-"));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({
          id: 12, text: "synthetic recommendation", source: "autopilot",
          autopilot: { goal_id: 7, expires_at: Date.now() + 60_000, remaining_ttl_ms: 60_000 },
        })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    const register = () => extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (text) => {
      sends.push(text); sent.resolve();
    } });
    const ctx = { ...interactiveCtx, isIdle: () => true };
    try {
      register();
      fire("session_start", {}, ctx);
      await sent.promise;
      expect(sends).toEqual(["[dash autopilot, not the owner]:\nsynthetic recommendation"]);
      globalThis.fetch = (() => { throw new Error("synthetic hub outage"); }) as unknown as typeof fetch;
      expect(await handlers.get("tool_call")!({ toolName: "Bash", args: { command: "echo safe" } }, ctx))
        .toMatchObject({ block: true });

      register();
      expect(await handlers.get("tool_call")!({ toolName: "Bash", args: { command: "echo safe" } }, ctx))
        .toMatchObject({ block: true, reason: "dash hub unreachable; autopilot paused, ask the owner" });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
  test("cold and inactive fence state fail closed on hub outage", async () => {
    const home = mkdtempSync(join(tmpdir(), "dash-omp-offline-"));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      extension({ on: (name, handler) => handlers.set(name, handler) });
      globalThis.fetch = (() => { throw new Error("synthetic hub outage"); }) as unknown as typeof fetch;
      expect(await handlers.get("tool_call")!(
        { toolName: "Bash", args: { command: "echo safe" } }, interactiveCtx,
      )).toMatchObject({
        block: true, reason: "dash hub unreachable; autopilot state unconfirmed, ask the owner",
      });

      globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 404 }))) as unknown as typeof fetch;
      expect(await handlers.get("tool_call")!(
        { toolName: "Bash", args: { command: "echo safe" } }, interactiveCtx,
      )).toMatchObject({
        block: true, reason: "dash hub unreachable; autopilot state unconfirmed, ask the owner",
      });

      globalThis.fetch = (() => Promise.resolve(Response.json({
        active_goal: false, goal_id: null, expires_at: null, remaining_ttl_ms: 0,
      }))) as unknown as typeof fetch;
      expect(await handlers.get("tool_call")!(
        { toolName: "Bash", args: { command: "echo safe" } }, interactiveCtx,
      )).toBeUndefined();

      globalThis.fetch = (() => { throw new Error("synthetic hub outage"); }) as unknown as typeof fetch;
      expect(await handlers.get("tool_call")!(
        { toolName: "Bash", args: { command: "echo safe" } }, interactiveCtx,
      )).toMatchObject({
        block: true, reason: "dash hub unreachable; autopilot state unconfirmed, ask the owner",
      });
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
  test("does not commit an autopilot reply when its fence cache cannot be persisted", async () => {
    const home = mkdtempSync(join(tmpdir(), "dash-omp-home-"));
    writeFileSync(join(home, ".omp"), "not a directory");
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    const acked = Promise.withResolvers<Record<string, unknown>>();
    const sends: string[] = [];
    let waits = 0, commits = 0;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({id:14,text:"synthetic reply",source:"autopilot",
          autopilot:{goal_id:7,expires_at:Date.now()+60_000,remaining_ttl_ms:60_000}})
        : new Response(null,{status:409}));
      if (value.includes("/reply/commit")) { commits++; return Promise.resolve(Response.json({ok:true})); }
      if (value.includes("/reply/ack")) {
        acked.resolve(JSON.parse(String(options?.body)) as Record<string,unknown>);
        return Promise.resolve(new Response("{}"));
      }
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      extension({on:(name,handler) => handlers.set(name,handler),sendUserMessage:text => {sends.push(text);}});
      fire("session_start",{}, {...interactiveCtx,isIdle:() => true});
      expect(await acked.promise).toMatchObject({id:14,outcome:"deferred"});
      expect(commits).toBe(0);
      expect(sends).toEqual([]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
      rmSync(home,{recursive:true,force:true});
    }
  });

  test("transient commit failures retry, and injection follows a successful commit", async () => {
    const order: string[] = [];
    const commits: string[] = [];
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 13, text: "synthetic retry", source: "telegram" })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) {
        const body = String(options?.body);
        commits.push(body);
        if (commits.length === 1) return Promise.resolve(new Response("{}", { status: 503 }));
        order.push("commit-ok");
        return Promise.resolve(Response.json({ ok: true }));
      }
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => { order.push("send"); } });
    fire("session_start", {}, { ...interactiveCtx, isIdle: () => true });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(commits).toHaveLength(2);
    expect(JSON.parse(commits[0]!)).toEqual(JSON.parse(commits[1]!));
    expect(order).toEqual(["commit-ok", "send"]);
  });

  test("commit retries stop at the 60-second lease bound without injection", async () => {
    const originalDateNow = Date.now;
    const originalSetTimeout = globalThis.setTimeout;
    const start = 10_000;
    let fakeNow = start;
    let waits = 0;
    let commits = 0;
    const sends: unknown[][] = [];
    Date.now = () => fakeNow;
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      fakeNow += Number(delay) || 0;
      return originalSetTimeout(callback, 0, ...args);
    }) as typeof setTimeout;
    globalThis.fetch = ((url: string | URL | Request) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 21, text: "synthetic bounded retry", source: "web" })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) { commits++; return Promise.resolve(new Response("{}", { status: 503 })); }
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
      fire("session_start", {}, { ...interactiveCtx, isIdle: () => true });
      for (let i = 0; i < 100 && waits < 2; i++) await new Promise((resolve) => originalSetTimeout(resolve, 0));
      expect(fakeNow - start).toBeGreaterThanOrEqual(60_000);
      expect(fakeNow - start).toBeLessThanOrEqual(60_000);
      expect(commits).toBeGreaterThan(1);
      expect(sends).toEqual([]);
    } finally {
      Date.now = originalDateNow;
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test("a stale or rejected commit discards the payload without injection or ack", async () => {
    const sends: unknown[][] = [];
    const routes: string[] = [];
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request) => {
      const value = String(url);
      routes.push(value);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 14, text: "synthetic stale", source: "web" })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) return Promise.resolve(new Response('{"error":"not deliverable"}', { status: 409 }));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (...args) => { sends.push(args); } });
    fire("session_start", {}, { ...interactiveCtx, isIdle: () => true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(routes.some((route) => route.includes("/reply/commit"))).toBe(true);
    expect(routes.some((route) => route.includes("/reply/ack"))).toBe(false);
    expect(sends).toEqual([]);
  });

  test("a synchronous send throw reports only omp_send_uncertain and never a deferred ack", async () => {
    const reports: string[] = [];
    const ackBodies: string[] = [];
    let waits = 0;
    const oldError = console.error;
    console.error = (...args: unknown[]) => { reports.push(args.map(String).join(" ")); };
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 15, text: "synthetic uncertain", source: "web" })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
      if (value.includes("/reply/ack")) ackBodies.push(String(options?.body));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => { throw new Error("synthetic send failure"); } });
      fire("session_start", {}, { ...interactiveCtx, isIdle: () => true });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(reports).toEqual(["dash omp_send_uncertain"]);
      expect(ackBodies).toEqual([]);
    } finally { console.error = oldError; }
  });

  test("answer_ask without hasPendingMessages aborts a remembered ask", async () => {
    const order: string[] = [];
    const reports: string[] = [];
    let waits = 0;
    const oldError = console.error;
    console.error = (...args: unknown[]) => { reports.push(args.map(String).join(" ")); };
    globalThis.fetch = ((url: string | URL | Request) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 16, text: "synthetic ask response", source: "web" })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (_text, options) => { order.push(`send:${options?.deliverAs}`); } });
    const ctx = { ...interactiveCtx, abort: () => { order.push("abort"); } };
    fire("session_start", {}, ctx);
    fire("tool_execution_start", { toolName: "ask", toolCallId: "ask-no-api", args: { question: "synthetic?" } }, ctx);
    try {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(order.slice(0, 2)).toEqual(["send:steer", "abort"]);
      expect(reports).toEqual(["dash omp_ask_still_pending"]);
    } finally { console.error = oldError; }
  });

  test("answer_ask retains the hasPendingMessages abort gate", async () => {
    const order: string[] = [];
    const reports: string[] = [];
    let waits = 0;
    const oldError = console.error;
    console.error = (...args: unknown[]) => { reports.push(args.map(String).join(" ")); };
    globalThis.fetch = ((url: string | URL | Request) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 17, text: "synthetic ask response", source: "web" })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (_text, options) => { order.push(`send:${options?.deliverAs}`); } });
      const ctx = { ...interactiveCtx, hasPendingMessages: () => false, abort: () => { order.push("abort"); } };
      fire("session_start", {}, ctx);
      fire("tool_execution_start", { toolName: "ask", toolCallId: "ask-gated", args: { question: "synthetic?" } }, ctx);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(order).toEqual(["send:steer"]);
      expect(reports).toEqual(["dash omp_ask_still_pending"]);
    } finally { console.error = oldError; }
  });

  test("answer_ask reports safe codes when abort is absent or throws", async () => {
    for (const mode of ["absent", "throws"] as const) {
      const reports: string[] = [];
      let waits = 0;
      const oldError = console.error;
      console.error = (...args: unknown[]) => { reports.push(args.map(String).join(" ")); };
      globalThis.fetch = ((url: string | URL | Request) => {
        const value = String(url);
        if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
          ? Response.json({ id: 18, text: "synthetic ask response", source: "web" })
          : new Response(null, { status: 409 }));
        if (value.includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
        return Promise.resolve(new Response("{}"));
      }) as typeof fetch;
      try {
        const ctx: Record<string, unknown> = { ...interactiveCtx };
        if (mode === "throws") ctx.abort = () => { throw new Error("synthetic abort failure"); };
        extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
        fire("session_start", {}, ctx);
        fire("tool_execution_start", { toolName: "ask", toolCallId: `ask-${mode}`, args: { question: "synthetic?" } }, ctx);
        await new Promise((resolve) => setTimeout(resolve, 1100));
        expect(reports).toEqual([`dash omp_ask_abort_${mode === "absent" ? "unavailable" : "failed"}`]);
      } finally {
        console.error = oldError;
        handlers.get("session_shutdown")?.({}, interactiveCtx);
      }
    }
  });

  test("approval appearing during steer is reported locally without a deferred ack", async () => {
    const reports: string[] = [];
    const ackBodies: Array<Record<string, unknown>> = [];
    const order: string[] = [];
    let waits = 0;
    const oldError = console.error;
    console.error = (...args: unknown[]) => { reports.push(args.map(String).join(" ")); };
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      const value = String(url);
      if (value.includes("/reply/wait/omp")) return Promise.resolve(++waits === 1
        ? Response.json({ id: 19, text: "synthetic ask response", source: "web" })
        : new Response(null, { status: 409 }));
      if (value.includes("/reply/commit")) return Promise.resolve(Response.json({ ok: true }));
      if (value.includes("/reply/ack")) ackBodies.push(JSON.parse(String(options?.body)));
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      const ctx = { ...interactiveCtx, hasPendingMessages: () => false };
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: (_text, options) => {
        order.push(`send:${options?.deliverAs}`);
        fire("tool_approval_requested", { toolName: "synthetic-tool" }, ctx);
      } });
      fire("session_start", {}, ctx);
      fire("tool_execution_start", { toolName: "ask", toolCallId: "ask-late-approval", args: { question: "synthetic?" } }, ctx);
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(order).toEqual(["send:steer"]);
      expect(reports).toContain("dash omp_approval_after_commit");
      expect(ackBodies).toHaveLength(1);
      expect(ackBodies[0]).toMatchObject({ id: 19, outcome: "sent" });
      expect(ackBodies.some((ack) => ack.outcome === "deferred")).toBe(false);
    } finally { console.error = oldError; }
  });

  test("404 backs off for 300 seconds and 409 stops polling", async () => {
    const originalSetTimeout = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
      delays.push(Number(delay));
      return originalSetTimeout(callback, 60_000, ...args);
    }) as typeof setTimeout;
    let waits = 0;
    globalThis.fetch = ((url: string | URL | Request) => {
      if (String(url).includes("/reply/wait/omp")) {
        waits++;
        return Promise.resolve(new Response(null, { status: waits === 1 ? 404 : 409 }));
      }
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
      fire("session_start");
      await new Promise((resolve) => originalSetTimeout(resolve, 0));
      expect(delays).toContain(300_000);
      fire("session_shutdown");
      await new Promise((resolve) => originalSetTimeout(resolve, 0));
      expect(waits).toBe(1);

      waits = 0;
      extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
      fire("session_start");
      await new Promise((resolve) => originalSetTimeout(resolve, 0));
      expect(waits).toBe(1);
      fire("session_shutdown");
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test("shutdown aborts the in-flight reply fetch and non-TUI starts no loop", async () => {
    let signal: AbortSignal | undefined;
    globalThis.fetch = ((url: string | URL | Request, options?: RequestInit) => {
      if (String(url).includes("/reply/wait/omp")) {
        signal = options?.signal as AbortSignal;
        return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }));
      }
      posts.push({ url: String(url), body: JSON.parse(String(options?.body)), options: options ?? {} });
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    extension({ on: (name, handler) => handlers.set(name, handler), sendUserMessage: () => {} });
    fire("session_start", {}, headlessCtx);
    expect(signal).toBeUndefined();
    fire("session_start");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signal).toBeDefined();
    fire("session_shutdown");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(signal?.aborted).toBe(true);
  });
});
