import { createHash } from "node:crypto";

// Remote answers to Claude Code permission prompts (docs/spec/design-remote-approvals.md).
// The PermissionRequest helper registers each prompt here and waits; the console or Telegram decides.
// Everything is in memory: after a hub restart a helper's wait fails, it prints nothing and the terminal prompt stays.

export type ApprovalDecision = "allow" | "deny";
export type ApprovalSource = "web" | "telegram";
export type ApprovalState = "pending" | "decided" | "released" | "cancelled" | "expired" | "resolved";
export type Approval = {
  id: string; key: string; host: string; sessionId: string; toolName: string;
  // The exact canonical JSON the helper hashed. Never written to the database or the audit log.
  toolInput: string; inputHash: string; cwd: string | null; permissionMode: string | null;
  createdAt: number; expiresAt: number; endedAt: number | null;
  state: ApprovalState; decision: ApprovalDecision | null; source: ApprovalSource | null; actor: string | null;
  delivered: boolean;
};
export type ApprovalDTO = Pick<Approval, "id" | "toolName" | "toolInput" | "inputHash" | "cwd" | "permissionMode" | "createdAt" | "expiresAt">;
export type ApprovalRegistration = {
  key: string; host: string; sessionId: string; id: string; toolName: string; toolInput: string; inputHash: string;
  cwd: string | null; permissionMode: string | null; timeoutMs: number;
};
export type RegisterRefusal = "invalid" | "hash_mismatch" | "duplicate" | "session_limit" | "total_limit";
export type DecideRefusal = "not_found" | "not_pending" | "hash_mismatch";
export type WaitResult = { status: 200; decision: ApprovalDecision; inputHash: string } | { status: 204 } | { status: 410 };

export const APPROVAL_ID = /^[A-Za-z0-9_-]{43}$/;
export const APPROVAL_INPUT_MAX_BYTES = 64 * 1024;
export const APPROVAL_TIMEOUT_MIN_MS = 10_000;
export const APPROVAL_TIMEOUT_MAX_MS = 3_600_000;
// Hook events can arrive a little out of order, so a turn-ending event resolves only approvals registered before it by this much.
export const APPROVAL_RESOLVE_GRACE_MS = 2_000;
// The helper starts its deadline before it registers, and gives registration at most 5 s. Expiring that much earlier
// keeps the hub's expiry at or before the helper's deadline, so the hub never accepts a decision the helper has
// already stopped waiting for.
export const APPROVAL_DELIVERY_MARGIN_MS = 5_000;
// Ended approvals are kept briefly, so a late press or wait gets "no longer pending" rather than "unknown".
const ENDED_RETAIN_MS = 10 * 60_000;

export const approvalInputHash = (toolInput: string) => createHash("sha256").update(toolInput, "utf8").digest("hex");

export function createApprovals(options: {
  now?: () => number;
  maxPerSession?: number;
  maxTotal?: number;
  onChange?: (approval: Approval) => void;
} = {}) {
  const now = options.now ?? Date.now;
  const maxPerSession = options.maxPerSession ?? 8, maxTotal = options.maxTotal ?? 64;
  const approvals = new Map<string, Approval>();
  const waiters = new Map<string, Set<() => void>>();
  const counters = { registered: 0, decided: 0, released: 0, cancelled: 0, expired: 0, resolved: 0, delivered: 0, refused: 0 };
  let closed = false;

  const wake = (id: string) => {
    const set = waiters.get(id);
    if (!set) return;
    waiters.delete(id);
    for (const resolve of set) resolve();
  };
  const end = (approval: Approval, state: Exclude<ApprovalState, "pending">) => {
    approval.state = state;
    approval.endedAt = now();
    counters[state === "decided" ? "decided" : state]++;
    wake(approval.id);
    try { options.onChange?.(approval); } catch {}
  };
  // A pending approval past its expiry ends here, whichever call notices first.
  const live = (approval: Approval, at = now()) => {
    if (approval.state === "pending" && approval.expiresAt <= at) end(approval, "expired");
    return approval.state === "pending";
  };
  const sweep = () => {
    const current = now();
    for (const approval of [...approvals.values()]) {
      live(approval);
      if (approval.state !== "pending" && approval.endedAt !== null && current - approval.endedAt > ENDED_RETAIN_MS) approvals.delete(approval.id);
    }
  };
  // Reads never end an approval: a read inside the server's session emission must not start another emission.
  const isPending = (approval: Approval) => approval.state === "pending" && approval.expiresAt > now();
  const pendingCount = (key?: string) => {
    let count = 0;
    for (const approval of approvals.values()) if (isPending(approval) && (key === undefined || approval.key === key)) count++;
    return count;
  };
  const toDTO = ({ id, toolName, toolInput, inputHash, cwd, permissionMode, createdAt, expiresAt }: Approval): ApprovalDTO =>
    ({ id, toolName, toolInput, inputHash, cwd, permissionMode, createdAt, expiresAt });

  return {
    register(input: ApprovalRegistration): { ok: true; approval: Approval } | { ok: false; reason: RegisterRefusal } {
      const refuse = (reason: RegisterRefusal) => { counters.refused++; return { ok: false as const, reason }; };
      if (closed || !APPROVAL_ID.test(input.id) || !input.toolName || input.toolName.length > 256 ||
          Buffer.byteLength(input.toolInput, "utf8") > APPROVAL_INPUT_MAX_BYTES || !/^[0-9a-f]{64}$/.test(input.inputHash) ||
          !Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < APPROVAL_TIMEOUT_MIN_MS || input.timeoutMs > APPROVAL_TIMEOUT_MAX_MS)
        return refuse("invalid");
      if (approvalInputHash(input.toolInput) !== input.inputHash) return refuse("hash_mismatch");
      sweep();
      if (approvals.has(input.id)) return refuse("duplicate");
      if (pendingCount(input.key) >= maxPerSession) return refuse("session_limit");
      if (pendingCount() >= maxTotal) return refuse("total_limit");
      const created = now();
      const approval: Approval = {
        id: input.id, key: input.key, host: input.host, sessionId: input.sessionId, toolName: input.toolName,
        toolInput: input.toolInput, inputHash: input.inputHash, cwd: input.cwd, permissionMode: input.permissionMode,
        createdAt: created, expiresAt: created + input.timeoutMs - APPROVAL_DELIVERY_MARGIN_MS, endedAt: null,
        state: "pending", decision: null, source: null, actor: null, delivered: false,
      };
      approvals.set(approval.id, approval);
      counters.registered++;
      try { options.onChange?.(approval); } catch {}
      return { ok: true, approval };
    },
    // The helper's long poll. A decision is handed over once; everything that is not pending or decided is gone.
    async wait(key: string, id: string, waitMs: number, signal?: AbortSignal): Promise<WaitResult> {
      const take = (): WaitResult | undefined => {
        const approval = approvals.get(id);
        if (!approval || approval.key !== key) return { status: 410 };
        if (live(approval)) return undefined;
        if (approval.state !== "decided" || approval.delivered || !approval.decision) return { status: 410 };
        approval.delivered = true;
        counters.delivered++;
        return { status: 200, decision: approval.decision, inputHash: approval.inputHash };
      };
      // A request that is already gone takes nothing: a decision handed to it would be lost, and its waiter would linger.
      if (signal?.aborted) return { status: 204 };
      const first = take();
      if (first) return first;
      await new Promise<void>(resolve => {
        let set = waiters.get(id);
        if (!set) waiters.set(id, set = new Set());
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); set!.delete(done); resolve(); };
        const timer = setTimeout(done, Math.max(0, waitMs));
        signal?.addEventListener("abort", done, { once: true });
        set.add(done);
      });
      if (signal?.aborted) return { status: 204 };
      return take() ?? { status: 204 };
    },
    // First decision wins. The console names the input hash it showed; Telegram's card is bound by its single-use id.
    // `at` is the instant the caller checked and audited the decision at; it defaults to now.
    decide(args: { id: string; key?: string; decision: ApprovalDecision; inputHash?: string; source: ApprovalSource; actor: string; at?: number }):
        { ok: true; approval: Approval } | { ok: false; reason: DecideRefusal } {
      const approval = approvals.get(args.id);
      if (!approval || (args.key !== undefined && approval.key !== args.key)) return { ok: false, reason: "not_found" };
      if (!live(approval, args.at)) return { ok: false, reason: "not_pending" };
      if (args.inputHash !== undefined && args.inputHash !== approval.inputHash) return { ok: false, reason: "hash_mismatch" };
      approval.decision = args.decision;
      approval.source = args.source;
      approval.actor = args.actor;
      end(approval, "decided");
      return { ok: true, approval };
    },
    // The owner chose to answer at the terminal: the helper exits with no output and the terminal prompt stays.
    release(args: { id: string; key?: string; source: ApprovalSource; actor: string; at?: number }):
        { ok: true; approval: Approval } | { ok: false; reason: DecideRefusal } {
      const approval = approvals.get(args.id);
      if (!approval || (args.key !== undefined && approval.key !== args.key)) return { ok: false, reason: "not_found" };
      if (!live(approval, args.at)) return { ok: false, reason: "not_pending" };
      approval.source = args.source;
      approval.actor = args.actor;
      end(approval, "released");
      return { ok: true, approval };
    },
    // The helper gave up (deadline, signal, error). Only a pending approval is cancelled; a decision stays recorded.
    cancel(key: string, id: string): boolean {
      const approval = approvals.get(id);
      if (!approval || approval.key !== key) return false;
      if (!live(approval)) return true;
      end(approval, "cancelled");
      return true;
    },
    // A turn-ending event (prompt, Stop, StopFailure, SessionEnd) or an ended session: no earlier dialog can still be open.
    resolveSession(key: string, before = Number.POSITIVE_INFINITY): number {
      let count = 0;
      for (const approval of approvals.values())
        if (approval.key === key && live(approval) && approval.createdAt < before) { end(approval, "resolved"); count++; }
      return count;
    },
    pendingKeys(): string[] { return [...approvals.values()].filter(isPending).map(approval => approval.key); },
    pendingFor(key: string): ApprovalDTO[] {
      return [...approvals.values()].filter(approval => approval.key === key && isPending(approval))
        .sort((left, right) => left.createdAt - right.createdAt).map(toDTO);
    },
    get(id: string): Approval | undefined { return approvals.get(id); },
    sweep,
    health() { return { enabled: true, pending: pendingCount(), ...counters }; },
    close() {
      closed = true;
      for (const id of [...waiters.keys()]) wake(id);
      approvals.clear();
    },
  };
}

export type ApprovalStore = ReturnType<typeof createApprovals>;

// Characters that can make a preview read differently from what runs: C0/C1 controls other than tab and newline,
// invisible fillers and joiners, bidirectional marks, embeddings, overrides and isolates, variation selectors, tag
// characters, interlinear annotations and the BOM.
// Written as escapes so the pattern itself stays visible. public/app.js keeps a copy (DECEPTIVE_CHARS) in step.
const DECEPTIVE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180f\u200b-\u200f\u202a-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/u;
export const hasDeceptiveCharacters = (text: string) => DECEPTIVE.test(text);
const DECEPTIVE_ALL = new RegExp(DECEPTIVE.source, "gu");
// Replaces each such character, so a preview shows that something was there instead of hiding it.
export const replaceDeceptive = (text: string, mark: (char: string) => string) => text.replace(DECEPTIVE_ALL, mark);

// The text shown for an approval: the tool input pretty-printed, but only when that changes nothing but whitespace.
// Otherwise (a number JavaScript cannot hold exactly, an integer-like key it would reorder, a float the helper wrote
// differently) the exact text is shown. public/app.js does the same.
export function approvalPreview(toolInput: string): string {
  try {
    const parsed = JSON.parse(toolInput);
    return JSON.stringify(parsed) === toolInput ? JSON.stringify(parsed, null, 2) : toolInput;
  } catch { return toolInput; }
}
