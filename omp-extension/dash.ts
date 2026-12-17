/**
 * OMP dashboard feed extension.
 * API checked against can1357/oh-my-pi tag v18.2.11
 * (commit e4151593ace2781d1dc2f06d760301f88af3e9dc):
 * packages/coding-agent/src/extensibility/extensions/types.ts and
 * packages/coding-agent/src/extensibility/shared-events.ts (tag v18.2.11).
 * The tag documents pi.on handlers, pi.getSessionName(), ctx.mode/ctx.cwd/sessionManager,
 * tool_execution_start/end, tool approvals, agent_end, session_stop, and input.
 * Ask tool input checked against v18.6.1 packages/coding-agent/src/tools/ask.ts.
 * Its questions carry id/question/header, options (label/description/preview), multi, and a zero-based recommended index.
 * Session lifecycle checked against tag v19.7.0 (commit 3f8bb10314a384db288cd724e52bcb93b590217c),
 * packages/coding-agent/src/extensibility/shared-events.ts, src/session/agent-session.ts, src/sdk.ts and
 * src/modes/controllers/input-controller.ts: /new, /resume and fork raise session_switch and branching raises
 * session_branch, neither repeats session_start; each session binds its own instance of this extension; the
 * input event precedes slash-command handling; agent_end carries willContinue when the run goes on (retry,
 * compaction, background work).
 */
import { MAX_FENCE_TTL_MS, clearFenceCache, monotonicNowMs, readFenceCache, writeFenceCache } from "./fence-cache.ts";

import { hostname } from "node:os";

type AnyRecord = Record<string, any>;
type Context = AnyRecord;
type Pi = {
  on: (name: string, handler: (event: AnyRecord, ctx: Context) => unknown) => void;
  getSessionName?: () => string | undefined;
  sendUserMessage?: (content: string, options?: { deliverAs?: "steer" | "followUp" }) => void;
};

export function resolveHost(env: { DASH_HOST?: string; [key: string]: string | undefined }, hostnameFn: () => string = hostname): string {
  const override = env.DASH_HOST;
  if (typeof override === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(override)) return override;
  return hostnameFn().split(".")[0] || "localhost";
}
const DEFAULT_URL = "http://127.0.0.1:4777/ingest/omp";

type DeliveryChoice = "defer" | "answer_ask" | "prompt" | "followUp";
type ReplySource = "telegram" | "web" | "autopilot";
type AutopilotDelivery = { goal_id: number; expires_at: number; remaining_ttl_ms: number };
type FenceState = { active: boolean; goalId: number | null; expiresAt: number | null; deadline: number };
// A command line that starts a turn does so within its own submission. A turn that starts later has another
// cause (a continue shortcut, a queued message, background work) and must not be labelled with that line.
const DEFERRED_PROMPT_MS = 10_000;

export function chooseDelivery({ idle, askPending, approvals }: { idle: boolean; askPending: boolean; approvals: number }): DeliveryChoice {
  if (approvals > 0) return "defer";
  if (askPending) return "answer_ask";
  if (idle) return "prompt";
  return "followUp";
}

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const timer = setTimeout(done, ms);
  function done() { signal?.removeEventListener("abort", onAbort); resolve(); }
  function onAbort() { clearTimeout(timer); done(); }
  signal?.addEventListener("abort", onAbort, { once: true });
});

function sessionKey(event: AnyRecord, ctx: Context): string { return getSessionId(event, ctx); }

function replyBase(): string {
  const configured = process.env.DASH_REPLY_URL;
  if (configured) return configured.replace(/\/$/, "");
  try { return new URL(process.env.DASH_URL || DEFAULT_URL).origin; }
  catch { return new URL(DEFAULT_URL).origin; }
}

function textBlocks(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as AnyRecord).content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block: AnyRecord) => block && block.type === "text" && typeof block.text === "string")
    .map((block: AnyRecord) => block.text as string)
    .join("");
}

function getSessionId(event: AnyRecord, ctx: Context): string {
  try {
    const fromManager = ctx?.sessionManager?.getSessionId?.();
    if (typeof fromManager === "string" && fromManager) return fromManager;
  } catch { /* Fall back to event/session metadata. */ }
  try {
    const header = ctx?.sessionManager?.getHeader?.();
    if (typeof header?.id === "string" && header.id) return header.id;
  } catch { /* Fall through. */ }
  return typeof event?.session_id === "string" ? event.session_id
    : typeof event?.sessionId === "string" ? event.sessionId : "";
}

function managerSessionId(ctx: Context): string {
  try {
    const id = ctx?.sessionManager?.getSessionId?.();
    return typeof id === "string" ? id : "";
  } catch {
    return "";
  }
}

function isInteractive(ctx: Context): boolean {
  try {
    // hasUI also includes ACP; only TUI represents an attached UI/TTY.
    return ctx?.mode === "tui";
  } catch {
    return false;
  }
}

function install(pi: Pi): void {
  const host = resolveHost(process.env);
  const seenResponses = new Set<string>();
  const seenQuestions = new Set<string>();
  const ctxBySession = new Map<string, Context>();
  const askPending = new Map<string, Set<string>>();
  const questionIdentityBySession = new Map<string, Map<string, string>>();
  const approvals = new Map<string, number>();
  const fenceBySession = new Map<string, FenceState>();
  const loops = new Map<string, AbortController>();
  const heartbeats = new Map<string, NodeJS.Timeout>();
  // A terminal runs one session at a time, but /new, /resume, fork and branch swap that session inside the
  // process without another session_start. The reply poller and heartbeat belong to the terminal, so they
  // follow it to the session it is on now.
  let attachedId = "";
  const deferredPrompts = new Map<string, { text: string; at: number }>();
  const continuing = new Set<string>();
  // Feed posts the hub has not answered yet, per session, and the last session_end among them.
  const outstandingPosts = new Map<string, Set<Promise<void>>>();
  const lastEndPost = new Map<string, Promise<void>>();

  // What the heartbeat may say about the agent loop. Undefined means "no claim": the hub then only refreshes
  // presence. Between an agent_end that announced a continuation and the next agent_start the session reports
  // idle although its run is not over, so that window makes no claim either.
  function activity(sessionId: string): "busy" | "idle" | undefined {
    const ctx = ctxBySession.get(sessionId);
    if (typeof ctx?.isIdle !== "function") return undefined;
    let idle: unknown;
    try { idle = ctx.isIdle(); } catch { return undefined; }
    if (idle === false) return "busy";
    return idle === true && !continuing.has(sessionId) ? "idle" : undefined;
  }

  function startHeartbeat(sessionId: string): void {
    if (!sessionId || heartbeats.has(sessionId)) return;
    const url = new URL("/ingest/liveness/omp", process.env.DASH_URL || DEFAULT_URL);
    const body = JSON.stringify({ sessionId });
    const timer = setInterval(async () => {
      try {
        // The claim travels in a header: hubs older than it accept only the single-key body and ignore the header.
        const state = activity(sessionId);
        await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json", "X-Dash-Host": host, ...(state ? { "X-Dash-Activity": state } : {}) },
          body, signal: AbortSignal.timeout(5000), redirect: "error",
        });
      } catch { /* An offline hub must not interrupt the terminal. */ }
    }, 30_000);
    timer.unref?.();
    heartbeats.set(sessionId, timer);
  }

  function detach(sessionId: string): void {
    loops.get(sessionId)?.abort();
    loops.delete(sessionId);
    clearInterval(heartbeats.get(sessionId));
    heartbeats.delete(sessionId);
    askPending.delete(sessionId);
    questionIdentityBySession.delete(sessionId);
    approvals.delete(sessionId);
    ctxBySession.delete(sessionId);
    deferredPrompts.delete(sessionId);
    continuing.delete(sessionId);
  }

  // Moves the terminal's reply poller and heartbeat to `sessionId`. True when the terminal was elsewhere before.
  function attach(sessionId: string, ctx: Context): boolean {
    if (!sessionId || sessionId === attachedId || !isInteractive(ctx)) return false;
    const previous = attachedId;
    attachedId = sessionId;
    if (previous) detach(previous);
    startReplyLoop(sessionId);
    startHeartbeat(sessionId);
    return true;
  }

  function rememberContext(event: AnyRecord, ctx: Context): string {
    const id = sessionKey(event, ctx);
    if (id) ctxBySession.set(id, ctx);
    return id;
  }

  // Safety net for a session swap this extension was not told about: follow it with the poller and heartbeat
  // only. Ending and starting sessions on the hub stays with the explicit lifecycle events, and only an id the
  // session manager itself reports can move the terminal.
  function track(event: AnyRecord, ctx: Context): string {
    const id = rememberContext(event, ctx);
    if (attachedId && id !== attachedId && managerSessionId(ctx) === id) attach(id, ctx);
    return id;
  }

  // An explicit lifecycle event put the terminal on a (possibly different) session.
  function switchSession(event: AnyRecord, ctx: Context, detail?: string): void {
    const id = rememberContext(event, ctx);
    const previous = attachedId;
    if (!attach(id, ctx)) return;
    if (previous) emitDetachedEnd(previous);
    emit("session_start", event, ctx, undefined, detail);
  }

  function setActiveFence(
    sid: string, goalId: number | null, expiresAt: number | null, remainingTtlMs: number, persist = true,
  ): void {
    const now = monotonicNowMs();
    const ttl = Math.min(remainingTtlMs, MAX_FENCE_TTL_MS);
    fenceBySession.set(sid, { active: true, goalId, expiresAt, deadline: now + ttl });
    if (persist) writeFenceCache(host, sid, { goalId, expiresAt, remainingTtlMs: ttl }, now);
  }

  function setInactiveFence(sid: string): void {
    fenceBySession.set(sid, { active: false, goalId: null, expiresAt: null, deadline: 0 });
    // The hub said no goal is active, so a cache that cannot be deleted must not block tool calls.
    try { clearFenceCache(host, sid); }
    catch { reportReplyCode("omp_fence_clear_failed"); }
  }

  function conservativeFence(sid: string): void {
    setActiveFence(sid, null, null, MAX_FENCE_TTL_MS, false);
    try {
      writeFenceCache(host, sid, { goalId: null, expiresAt: null, remainingTtlMs: MAX_FENCE_TTL_MS });
    } catch { /* Keep the bounded in-memory denial if private persistence is unavailable. */ }
  }

  function seedFence(sid: string, value: unknown): void {
    const delivery = value && typeof value === "object" ? value as Partial<AutopilotDelivery> : {};
    const now = Date.now();
    const valid = Number.isSafeInteger(delivery.goal_id) && Number(delivery.goal_id) > 0 &&
      Number.isSafeInteger(delivery.expires_at) && Number(delivery.expires_at) > now &&
      Number.isSafeInteger(delivery.remaining_ttl_ms) && Number(delivery.remaining_ttl_ms) > 0;
    if (!valid) {
      setActiveFence(sid, null, null, MAX_FENCE_TTL_MS);
      return;
    }
    const ttl = Math.min(Number(delivery.remaining_ttl_ms), Number(delivery.expires_at) - now, MAX_FENCE_TTL_MS);
    if (ttl < 1) {
      setActiveFence(sid, null, null, MAX_FENCE_TTL_MS);
      return;
    }
    setActiveFence(sid, Number(delivery.goal_id), Number(delivery.expires_at), ttl);
  }

  function restoreFence(sid: string): FenceState | undefined {
    const now = monotonicNowMs();
    const cached = readFenceCache(host, sid, now);
    if (cached.kind === "cold") return undefined;
    if (cached.kind === "invalid") {
      conservativeFence(sid);
      return fenceBySession.get(sid);
    }
    const state: FenceState = {
      active: true, goalId: cached.record.goalId, expiresAt: cached.record.expiresAt,
      deadline: now + cached.record.remainingTtlMs,
    };
    fenceBySession.set(sid, state);
    return state;
  }

  function cachedGoalActive(sid: string): boolean {
    const cached = fenceBySession.get(sid) ?? restoreFence(sid);
    if (!cached?.active) return false;
    if (monotonicNowMs() >= cached.deadline) {
      setInactiveFence(sid);
      return false;
    }
    return true;
  }

  function exactFenceKeys(value: AnyRecord, allowed: readonly string[]): boolean {
    return Object.keys(value).every(key => allowed.includes(key));
  }

  function refreshFence(sid: string, value: unknown): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const reply = value as AnyRecord;
    const base = ["active_goal", "goal_id", "expires_at", "remaining_ttl_ms"];
    if (typeof reply.active_goal !== "boolean" || !exactFenceKeys(reply, [...base, "permissionDecision", "reason"])) return false;
    if (!reply.active_goal) {
      if (Object.keys(reply).length !== base.length || reply.goal_id !== null || reply.expires_at !== null ||
          reply.remaining_ttl_ms !== 0) return false;
      setInactiveFence(sid);
      return true;
    }
    if (Object.keys(reply).length !== base.length && Object.keys(reply).length !== base.length + 2) return false;
    if (Object.hasOwn(reply, "permissionDecision") &&
        (reply.permissionDecision !== "deny" || typeof reply.reason !== "string" ||
         reply.reason.length > 512 || /[\x00-\x1f\x7f]/.test(reply.reason))) return false;
    if (!Object.hasOwn(reply, "permissionDecision") && Object.hasOwn(reply, "reason")) return false;
    const now = Date.now();
    if (!Number.isSafeInteger(reply.goal_id) || reply.goal_id <= 0 ||
        !Number.isSafeInteger(reply.expires_at) || reply.expires_at <= now ||
        !Number.isSafeInteger(reply.remaining_ttl_ms) || reply.remaining_ttl_ms <= 0) return false;
    const ttl = Math.min(reply.remaining_ttl_ms, reply.expires_at - now, MAX_FENCE_TTL_MS);
    if (ttl < 1) return false;
    setActiveFence(sid, reply.goal_id, reply.expires_at, ttl);
    return true;
  }

  async function checkFence(event: AnyRecord, ctx: Context): Promise<unknown> {
    const sid = rememberContext(event, ctx);
    if (!sid) return { block: true, reason: "dash session unavailable; ask the owner" };
    const tool = typeof event?.toolName === "string" ? event.toolName
      : typeof event?.name === "string" ? event.name : "";
    const args = event?.args && typeof event.args === "object" ? event.args : {};
    try {
      const response = await fetch(`${replyBase()}/hook/fence`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Dash-Host": host },
        body: JSON.stringify({ host, harness: "omp", sessionId: sid, tool, input: args }),
        signal: AbortSignal.timeout(500),
      });
      if (response.ok) {
        const result = await response.json() as AnyRecord;
        if (refreshFence(sid, result)) {
          if (result.permissionDecision === "deny")
            return { block: true, reason: result.reason as string };
          return;
        }
        conservativeFence(sid);
        return { block: true, reason: "dash autopilot fence metadata invalid; ask the owner" };
      }
    } catch { /* A failed request cannot confirm that an inactive cache is still current. */ }
    if (cachedGoalActive(sid)) return { block: true, reason: "dash hub unreachable; autopilot paused, ask the owner" };
    return { block: true, reason: "dash hub unreachable; autopilot state unconfirmed, ask the owner" };
  }
  function startReplyLoop(sid: string): void {
    if (!sid || loops.has(sid) || !pi.sendUserMessage) return;
    const controller = new AbortController();
    loops.set(sid, controller);
    const started = Math.floor(Date.now() / 1000);
    const waiter = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    void runReplyLoop(sid, waiter, started, controller).catch(() => {}).finally(() => {
      if (loops.get(sid) === controller) loops.delete(sid);
    });
  }

  function reportReplyCode(code: string): void {
    try { console.error(`dash ${code}`); } catch { /* Local reporting must not affect the session. */ }
  }

  // Runs after the session's poller was aborted, so it carries its own time limit. A hub that predates this
  // acknowledgement refuses it and keeps its commit; the send is then uncertain from here.
  async function releaseUnsent(id: number, waiter: string): Promise<void> {
    try {
      const response = await fetch(`${replyBase()}/reply/ack`, {
        method: "POST", headers: { "content-type": "application/json", "X-Dash-Host": host },
        body: JSON.stringify({ id, waiter, outcome: "unsent" }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) reportReplyCode("omp_send_uncertain");
    } catch { reportReplyCode("omp_send_uncertain"); }
  }

  async function commitReply(id: number, waiter: string, startedAt: number, signal: AbortSignal): Promise<boolean> {
    let backoff = 250;
    while (!signal.aborted) {
      const remaining = 60_000 - (Date.now() - startedAt);
      if (remaining <= 0) return false;
      try {
        const response = await fetch(`${replyBase()}/reply/commit`, {
          method: "POST",
          headers: { "content-type": "application/json", "X-Dash-Host": host },
          body: JSON.stringify({ id, waiter }),
          signal: AbortSignal.any([signal, AbortSignal.timeout(Math.min(10_000, remaining))]),
        });
        if (response.status === 200) {
          try { return (await response.json() as { ok?: boolean })?.ok === true; }
          catch { return false; }
        }
        if (response.status === 404 || response.status === 409 || response.status < 500) return false;
      } catch {
        if (signal.aborted) return false;
      }
      const waitMs = Math.min(backoff, Math.max(0, 60_000 - (Date.now() - startedAt)));
      if (waitMs <= 0) return false;
      await sleep(waitMs, signal);
      backoff = Math.min(backoff * 2, 5000);
    }
    return false;
  }

  function replyPrefix(source: ReplySource, answerAsk: boolean): string {
    if (source === "autopilot") return "[dash autopilot, not the owner]:\n";
    const origin = source === "web" ? "from the dashboard" : "from Telegram";
    return `[dash] The owner replied ${origin}${answerAsk ? ", answering your pending question" : ""}:\n`;
  }

  async function runReplyLoop(sid: string, waiter: string, started: number, controller: AbortController): Promise<void> {
    let backoff = 5000;
    let endedBackoff = 1000;
    while (!controller.signal.aborted) {
      try {
        const url = new URL(`${replyBase()}/reply/wait/omp`);
        url.search = new URLSearchParams({ session: sid, waiter, started: String(started), wait: "50", commit: "1" }).toString();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]);
        const response = await fetch(url, { headers: { "X-Dash-Host": host }, signal });
        if (response.status === 204) { backoff = 5000; endedBackoff = 1000; continue; }
        if (response.status === 404) { await sleep(300_000, controller.signal); continue; }
        if (response.status === 409) return;
        // 410: the hub has this session as ended. This loop runs only while the terminal is on the session, so the
        // hub is behind: a resumed session's start may still be on its way, and a later prompt revives an ended
        // session too. Ask again, quickly at first; leaving the session or shutting down aborts the loop.
        if (response.status === 410) {
          await sleep(endedBackoff, controller.signal);
          endedBackoff = Math.min(endedBackoff * 2, 60_000);
          continue;
        }
        if (response.status >= 500) { await sleep(backoff, controller.signal); backoff = Math.min(backoff * 2, 60_000); continue; }
        if (response.status !== 200) { await sleep(5000, controller.signal); continue; }
        backoff = 5000;
        endedBackoff = 1000;
        const leasedAt = Date.now();
        const payload = await response.json() as { id?: number; text?: string; source?: ReplySource; autopilot?: AutopilotDelivery };
        const replyId = payload?.id;
        const source = payload?.source;
        if (typeof replyId !== "number" || !Number.isSafeInteger(replyId) || replyId <= 0 || typeof payload?.text !== "string" ||
            (source !== "telegram" && source !== "web" && source !== "autopilot")) continue;
        const ctx = ctxBySession.get(sid);
        let outcome: "sent" | "deferred" = "deferred";
        if (ctx) {
          const pendingIds = [...(askPending.get(sid) || [])];
          const choice = chooseDelivery({
            idle: safeIdle(ctx), askPending: pendingIds.length > 0,
            approvals: approvals.get(sid) || 0,
          });
          if (choice === "defer") {
            outcome = "deferred";
          } else {
            let fenceReady = true;
            if (source === "autopilot") {
              try { seedFence(sid, payload.autopilot); }
              catch { reportReplyCode("omp_fence_cache_unavailable"); fenceReady = false; }
            }
            if (!fenceReady) {
              outcome = "deferred";
            } else {
              const prefix = replyPrefix(source, choice === "answer_ask");
              const committed = await commitReply(replyId, waiter, leasedAt, controller.signal);
              // The terminal left this session while the commit was in flight; sendUserMessage would now
              // reach whatever session replaced it. The hub may hold the commit even when the request was cut
              // off, and would then record the reply as delivered, so it is told the reply was never sent.
              if (controller.signal.aborted) { void releaseUnsent(replyId, waiter); return; }
              if (!committed) continue;
              let sendThrew = false;
              try {
                if (choice === "prompt") pi.sendUserMessage!(prefix + payload.text);
                else if (choice === "followUp") pi.sendUserMessage!(prefix + payload.text, { deliverAs: "followUp" });
                else {
                  pi.sendUserMessage!(prefix + payload.text, { deliverAs: "steer" });
                  const deadline = Date.now() + 1000;
                  while (Date.now() < deadline && !controller.signal.aborted && hasRememberedAsk(sid, pendingIds)) {
                    await sleep(50, controller.signal);
                  }
                  const askStillPending = hasRememberedAsk(sid, pendingIds);
                  const abortGate = typeof ctx.hasPendingMessages === "function" ? safeHasPending(ctx) : askStillPending;
                  let abortFailure = false;
                  if (askStillPending && abortGate) {
                    if (typeof ctx.abort !== "function") {
                      reportReplyCode("omp_ask_abort_unavailable");
                      abortFailure = true;
                    } else {
                      try { ctx.abort(); }
                      catch { reportReplyCode("omp_ask_abort_failed"); abortFailure = true; }
                    }
                  }
                  if (hasRememberedAsk(sid, pendingIds) && !abortFailure) reportReplyCode("omp_ask_still_pending");
                  if ((approvals.get(sid) || 0) > 0) reportReplyCode("omp_approval_after_commit");
                }
                outcome = "sent";
              } catch { sendThrew = true; }
              if (sendThrew) {
                reportReplyCode("omp_send_uncertain");
                continue;
              }
            }
          }
        }
        try {
          await fetch(`${replyBase()}/reply/ack`, {
            method: "POST", headers: { "content-type": "application/json", "X-Dash-Host": host },
            body: JSON.stringify({ id: replyId, waiter, outcome }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
          });
        } catch { /* Keep the session loop isolated from hub failures. */ }
        if (outcome === "deferred") await sleep(5000, controller.signal);
      } catch {
        if (controller.signal.aborted) return;
        await sleep(backoff, controller.signal);
        backoff = Math.min(backoff * 2, 60_000);
      }
    }
  }

  function safeIdle(ctx: Context): boolean { try { return ctx?.isIdle?.() === true; } catch { return false; } }
  function safeHasPending(ctx: Context): boolean {
    try {
      const pending = ctx?.hasPendingMessages?.();
      if (typeof pending === "boolean") return pending;
      if (pending instanceof Set) return pending.size > 0;
      if (Array.isArray(pending)) return pending.length > 0;
    } catch { /* Ignore optional context API errors. */ }
    return false;
  }
  function hasRememberedAsk(sid: string, ids: string[]): boolean {
    const pending = askPending.get(sid);
    return ids.some((id) => pending?.has(id));
  }

  function emit(kind: string, event: AnyRecord = {}, ctx: Context = {}, text?: string, detail?: string,
    questionIdentity?: string, questionData?: unknown): void {
    try {
      const interactive = isInteractive(ctx);
      if (!interactive && process.env.DASH_ALLOW_HEADLESS !== "1") return;
      const sessionId = getSessionId(event, ctx);
      if (!sessionId) return;
      const body: AnyRecord = {
        host,
        harness: "omp",
        sessionId,
        kind,
        cwd: typeof ctx?.cwd === "string" ? ctx.cwd : undefined,
        title: typeof pi.getSessionName?.() === "string" ? pi.getSessionName() : undefined,
        accountAlias: process.env.DASH_ACCOUNT_ALIAS,
        text,
        detail,
        questionIdentity,
        questionData,
        interactive,
      };
      postInOrder(sessionId, body);
    } catch { /* Feed failures must never affect the agent session. */ }
  }

  // The hub ends a session for good on session_end. An end therefore goes out only once every earlier post of
  // its session has been answered or has failed, and a later post only after that end. Other posts are not held
  // behind one another, so a hub that has stopped answering cannot build up a queue.
  function postInOrder(sessionId: string, body: AnyRecord): void {
    const pending = outstandingPosts.get(sessionId) ?? new Set<Promise<void>>();
    const end = lastEndPost.get(sessionId);
    let sent: Promise<void>;
    if (body.kind === "session_end") {
      sent = pending.size ? Promise.all(pending).then(() => post(body)) : post(body);
      lastEndPost.set(sessionId, sent);
    } else sent = end ? end.then(() => post(body)) : post(body);
    pending.add(sent);
    outstandingPosts.set(sessionId, pending);
    void sent.then(() => {
      pending.delete(sent);
      if (!pending.size && outstandingPosts.get(sessionId) === pending) outstandingPosts.delete(sessionId);
      if (lastEndPost.get(sessionId) === sent) lastEndPost.delete(sessionId);
    });
  }

  // Settles once the hub has answered or the post has failed; never rejects or throws, so a failed post
  // cannot strand the posts that wait for it.
  function post(body: AnyRecord): Promise<void> {
    try {
      const url = process.env.DASH_URL || DEFAULT_URL;
      // Intentionally detached from the event callback: network latency cannot hold the agent.
      return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(2000),
      }).then(() => {}, () => {});
    } catch { return Promise.resolve(); }
  }

  // The terminal is already on another session, so its cwd and title no longer describe this one.
  function emitDetachedEnd(sessionId: string): void {
    try {
      postInOrder(sessionId, { host, harness: "omp", sessionId, kind: "session_end", accountAlias: process.env.DASH_ACCOUNT_ALIAS, interactive: true });
    } catch { /* Feed failures must never affect the agent session. */ }
  }
  pi.on("tool_call", (event, ctx) => checkFence(event, ctx).catch(() => ({
    block: true, reason: "dash autopilot fence unavailable; ask the owner",
  })));
  pi.on("tool_execution_start", (event, ctx) => {
    try {
      const sid = track(event, ctx);
      if (event?.toolName !== "ask") return;
      const id = String(event.toolCallId || "");
      let identity: string | undefined;
      if (id) {
        identity = crypto.randomUUID().replace(/-/g, "");
        seenQuestions.add(`${sid}:${id}`);
        const identities = questionIdentityBySession.get(sid) || new Map<string, string>();
        identities.set(id, identity);
        questionIdentityBySession.set(sid, identities);
        const pending = askPending.get(sid) || new Set<string>();
        pending.add(id);
        askPending.set(sid, pending);
      }
      const args = event.args && typeof event.args === "object" ? event.args as AnyRecord : {};
      const question = typeof args.question === "string" ? args.question
        : Array.isArray(args.questions) ? args.questions.map((q: AnyRecord) => q?.question).filter((q: unknown) => typeof q === "string").join("\n")
        : "";
      emit("question", event, ctx, question || JSON.stringify(args), undefined, identity,
        identity && Array.isArray(args.questions) ? args.questions : undefined);
    } catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("tool_execution_end", (event, ctx) => {
    try {
      const sid = track(event, ctx);
      const id = String(event?.toolCallId || "");
      const callKey = `${sid}:${id}`;
      if (event?.toolName === "ask" && (!id || seenQuestions.has(callKey))) {
        if (id) seenQuestions.delete(callKey);
        if (id) askPending.get(sid)?.delete(id);
        const identity = id ? questionIdentityBySession.get(sid)?.get(id) : undefined;
        if (id) questionIdentityBySession.get(sid)?.delete(id);
        emit("question_answered", event, ctx, undefined, undefined, identity);
      }
    } catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("session_start", (event, ctx) => {
    try {
      emit("session_start", event, ctx);
      const id = rememberContext(event, ctx);
      const previous = attachedId;
      if (attach(id, ctx) && previous) emitDetachedEnd(previous);
    } catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("session_switch", (event, ctx) => {
    try { switchSession(event, ctx, event?.reason === "resume" || event?.reason === "fork" ? event.reason : undefined); }
    catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("session_branch", (event, ctx) => {
    try { switchSession(event, ctx, "fork"); }
    catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("input", (event, ctx) => {
    try {
      const id = track(event, ctx);
      deferredPrompts.delete(id);
      if (event?.source === "interactive" && typeof event.text === "string") {
        for (const key of seenResponses) if (key.startsWith(`${id}:`)) seenResponses.delete(key);
        // OMP raises this event before it decides whether a slash, shell or Python line starts a turn.
        // From an idle session such a line counts as a prompt only once a turn really starts.
        // A continuation that is already scheduled starts the next turn, so a line typed meanwhile gets no credit.
        if (/^[/!$]/.test(event.text) && safeIdle(ctx)) {
          if (!continuing.has(id)) deferredPrompts.set(id, { text: event.text, at: monotonicNowMs() });
        } else emit("prompt", event, ctx, event.text);
      }
    } catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("agent_start", (event, ctx) => {
    try {
      const id = track(event, ctx);
      continuing.delete(id);
      const deferred = deferredPrompts.get(id);
      deferredPrompts.delete(id);
      if (deferred && monotonicNowMs() - deferred.at <= DEFERRED_PROMPT_MS) emit("prompt", event, ctx, deferred.text);
    } catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("tool_approval_requested", (event, ctx) => {
    try {
      const sid = track(event, ctx);
      approvals.set(sid, (approvals.get(sid) || 0) + 1);
      emit("permission", event, ctx, undefined, typeof event?.toolName === "string" ? event.toolName : undefined);
    }
    catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("tool_approval_resolved", (event, ctx) => {
    try {
      const sid = track(event, ctx);
      approvals.set(sid, Math.max(0, (approvals.get(sid) || 0) - 1));
      emit("question_answered", event, ctx);
    } catch { /* Never escape OMP callbacks. */ }
  });

  const response = (event: AnyRecord, ctx: Context, messages: unknown): void => {
    try {
      const finalMessage = Array.isArray(messages)
        ? [...messages].reverse().find((message: AnyRecord) => message?.role === "assistant")
        : undefined;
      const content = textBlocks(finalMessage);
      if (!content) return;
      const id = getSessionId(event, ctx);
      const key = `${id}:${content}`;
      if (seenResponses.has(key)) return;
      seenResponses.add(key);
      if (seenResponses.size > 100) seenResponses.delete(seenResponses.values().next().value as string);
      emit("response", event, ctx, content);
    } catch { /* Never escape OMP callbacks. */ }
  };

  pi.on("agent_end", (event, ctx) => {
    try {
      const id = track(event, ctx);
      if (event?.willContinue === true) { continuing.add(id); return; }
      continuing.delete(id);
      response(event, ctx, event?.messages);
    } catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("session_stop", (event, ctx) => {
    try { const id = track(event, ctx); continuing.delete(id); response(event, ctx, event?.last_assistant_message ? [event.last_assistant_message] : event?.messages); }
    catch { /* Never escape OMP callbacks. */ }
  });

  pi.on("session_shutdown", (event, ctx) => {
    try {
      const id = rememberContext(event, ctx);
      detach(id);
      if (id === attachedId) attachedId = "";
      emit("session_end", event, ctx);
      fenceBySession.delete(id);
    } catch { /* Never escape OMP callbacks. */ }
  });
}

export default install;
