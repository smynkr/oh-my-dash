import { expect, test } from "bun:test";
import {
  approvalInputHash, approvalPreview, createApprovals, hasDeceptiveCharacters, replaceDeceptive,
  type Approval, type ApprovalRegistration,
} from "../src/approvals.ts";

const key = "host|claude|session_a";
const id = (n: number) => `${String(n).padStart(3, "0")}${"a".repeat(40)}`;
const input = (toolInput = '{"command":"ls"}', overrides: Partial<ApprovalRegistration> = {}): ApprovalRegistration => ({
  key, host: "host", sessionId: "session_a", id: id(1), toolName: "Bash", toolInput,
  inputHash: approvalInputHash(toolInput), cwd: "/work", permissionMode: "default", timeoutMs: 60_000, ...overrides,
});

function store(options: { maxPerSession?: number; maxTotal?: number } = {}) {
  let clock = 1_000_000;
  const changes: Array<[string, string]> = [];
  const approvals = createApprovals({ now: () => clock, onChange: (a: Approval) => changes.push([a.id, a.state]), ...options });
  return { approvals, changes, advance: (ms: number) => { clock += ms; }, now: () => clock };
}

test("register refuses malformed, mismatched, duplicate and over-limit approvals", () => {
  const { approvals } = store({ maxPerSession: 2, maxTotal: 3 });
  expect(approvals.register(input(undefined, { id: "short" }))).toEqual({ ok: false, reason: "invalid" });
  expect(approvals.register(input(undefined, { timeoutMs: 9_999 }))).toEqual({ ok: false, reason: "invalid" });
  expect(approvals.register(input(undefined, { timeoutMs: 3_600_001 }))).toEqual({ ok: false, reason: "invalid" });
  expect(approvals.register(input(undefined, { inputHash: "A".repeat(64) }))).toEqual({ ok: false, reason: "invalid" });
  const big = JSON.stringify({ text: "x".repeat(64 * 1024) });
  expect(approvals.register(input(big))).toEqual({ ok: false, reason: "invalid" });
  expect(approvals.register(input(undefined, { inputHash: approvalInputHash("other") }))).toEqual({ ok: false, reason: "hash_mismatch" });
  expect(approvals.register(input()).ok).toBe(true);
  expect(approvals.register(input())).toEqual({ ok: false, reason: "duplicate" });
  expect(approvals.register(input(undefined, { id: id(2) })).ok).toBe(true);
  expect(approvals.register(input(undefined, { id: id(3) }))).toEqual({ ok: false, reason: "session_limit" });
  expect(approvals.register(input(undefined, { id: id(4), key: "host|claude|session_b" })).ok).toBe(true);
  expect(approvals.register(input(undefined, { id: id(5), key: "host|claude|session_c" }))).toEqual({ ok: false, reason: "total_limit" });
  expect(approvals.health()).toMatchObject({ enabled: true, pending: 3, registered: 3, refused: 9 });
});

test("the first decision wins and is handed to the helper exactly once", async () => {
  const { approvals, changes } = store();
  const registered = approvals.register(input());
  expect(registered.ok).toBe(true);
  const hash = approvalInputHash('{"command":"ls"}');
  expect(approvals.decide({ id: id(1), key, decision: "deny", inputHash: "0".repeat(64), source: "web", actor: "web:loopback" }))
    .toEqual({ ok: false, reason: "hash_mismatch" });
  expect(approvals.decide({ id: id(1), key: "host|claude|other", decision: "allow", source: "web", actor: "web:loopback" }))
    .toEqual({ ok: false, reason: "not_found" });
  expect(approvals.decide({ id: id(1), key, decision: "allow", inputHash: hash, source: "web", actor: "web:loopback" }).ok).toBe(true);
  expect(approvals.decide({ id: id(1), key, decision: "deny", source: "telegram", actor: "telegram:1" }))
    .toEqual({ ok: false, reason: "not_pending" });
  expect(approvals.get(id(1))).toMatchObject({ state: "decided", decision: "allow", source: "web", actor: "web:loopback" });
  expect(await approvals.wait("host|claude|other", id(1), 10)).toEqual({ status: 410 });
  expect(await approvals.wait(key, id(1), 10)).toEqual({ status: 200, decision: "allow", inputHash: hash });
  expect(await approvals.wait(key, id(1), 10)).toEqual({ status: 410 });
  expect(changes).toEqual([[id(1), "pending"], [id(1), "decided"]]);
  expect(approvals.health()).toMatchObject({ pending: 0, decided: 1, delivered: 1 });
});

test("a waiting helper wakes on a decision and times out to 204 without one", async () => {
  const { approvals } = store();
  approvals.register(input());
  expect(await approvals.wait(key, id(1), 5)).toEqual({ status: 204 });
  const waiting = approvals.wait(key, id(1), 5_000);
  approvals.decide({ id: id(1), key, decision: "deny", source: "telegram", actor: "telegram:1" });
  expect(await waiting).toEqual({ status: 200, decision: "deny", inputHash: approvalInputHash('{"command":"ls"}') });
  const controller = new AbortController();
  approvals.register(input(undefined, { id: id(2) }));
  const aborted = approvals.wait(key, id(2), 5_000, controller.signal);
  controller.abort();
  expect(await aborted).toEqual({ status: 204 });
  expect(await approvals.wait(key, id(9), 5)).toEqual({ status: 410 });
});

test("a request that is already gone takes no decision, which stays for the next wait", async () => {
  const { approvals } = store();
  approvals.register(input());
  approvals.decide({ id: id(1), key, decision: "allow", source: "web", actor: "web:loopback" });
  const controller = new AbortController();
  controller.abort();
  const started = performance.now();
  expect(await approvals.wait(key, id(1), 5_000, controller.signal)).toEqual({ status: 204 });
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(approvals.health()).toMatchObject({ delivered: 0 });
  expect(await approvals.wait(key, id(1), 10)).toEqual({ status: 200, decision: "allow", inputHash: approvalInputHash('{"command":"ls"}') });
});

test("a decision checked before expiry still lands when the clock passes expiry before it is applied", () => {
  const { approvals, advance, now } = store();
  approvals.register(input(undefined, { timeoutMs: 10_000 }));
  approvals.register(input(undefined, { id: id(2), timeoutMs: 10_000 }));
  approvals.register(input(undefined, { id: id(3), timeoutMs: 10_000 }));
  const checkedAt = now();
  advance(10_000);
  expect(approvals.decide({ id: id(1), key, decision: "deny", source: "web", actor: "web:loopback", at: checkedAt }).ok).toBe(true);
  expect(approvals.release({ id: id(2), key, source: "web", actor: "web:loopback", at: checkedAt }).ok).toBe(true);
  expect(approvals.decide({ id: id(3), key, decision: "allow", source: "web", actor: "web:loopback" })).toEqual({ ok: false, reason: "not_pending" });
  expect([id(1), id(2), id(3)].map(n => approvals.get(n)?.state)).toEqual(["decided", "released", "expired"]);
});

test("the hub expires a request 5 s before the helper's own deadline", () => {
  const { approvals, advance } = store();
  approvals.register(input(undefined, { timeoutMs: 60_000 }));
  approvals.register(input(undefined, { id: id(2), timeoutMs: 60_000 }));
  advance(54_999);
  expect(approvals.decide({ id: id(1), key, decision: "allow", source: "web", actor: "web:loopback" }).ok).toBe(true);
  advance(1);
  expect(approvals.decide({ id: id(2), key, decision: "allow", source: "web", actor: "web:loopback" })).toEqual({ ok: false, reason: "not_pending" });
  expect(approvals.get(id(2))?.state).toBe("expired");
});

test("release, cancel, expiry and turn boundaries end an approval without a decision", async () => {
  const { approvals, advance } = store();
  approvals.register(input());
  expect(approvals.release({ id: id(1), key, source: "web", actor: "web:loopback" }).ok).toBe(true);
  expect(await approvals.wait(key, id(1), 5)).toEqual({ status: 410 });

  approvals.register(input(undefined, { id: id(2) }));
  expect(approvals.cancel("host|claude|other", id(2))).toBe(false);
  expect(approvals.cancel(key, id(2))).toBe(true);
  expect(approvals.get(id(2))?.state).toBe("cancelled");
  expect(approvals.cancel(key, id(99))).toBe(false);

  // A helper cancelling after the owner decided does not undo the recorded decision.
  approvals.register(input(undefined, { id: id(3) }));
  approvals.decide({ id: id(3), decision: "allow", source: "web", actor: "web:loopback" });
  expect(approvals.cancel(key, id(3))).toBe(true);
  expect(approvals.get(id(3))?.state).toBe("decided");

  approvals.register(input(undefined, { id: id(4), timeoutMs: 10_000 }));
  advance(10_000);
  expect(approvals.pendingFor(key)).toEqual([]);
  expect(approvals.get(id(4))?.state).toBe("pending");
  expect(approvals.decide({ id: id(4), decision: "allow", source: "web", actor: "web:loopback" })).toEqual({ ok: false, reason: "not_pending" });
  expect(approvals.get(id(4))?.state).toBe("expired");

  approvals.register(input(undefined, { id: id(5) }));
  advance(5_000);
  approvals.register(input(undefined, { id: id(6) }));
  expect(approvals.pendingFor(key).map(a => a.id)).toEqual([id(5), id(6)]);
  expect(approvals.resolveSession(key, approvals.get(id(6))!.createdAt)).toBe(1);
  expect(approvals.pendingFor(key).map(a => a.id)).toEqual([id(6)]);
  expect(approvals.resolveSession(key)).toBe(1);
  expect(approvals.get(id(6))?.state).toBe("resolved");
  expect(approvals.health()).toMatchObject({ pending: 0, released: 1, cancelled: 1, expired: 1, resolved: 2 });
});

test("ended approvals are kept ten minutes, then swept", () => {
  const { approvals, advance } = store();
  approvals.register(input());
  approvals.release({ id: id(1), source: "web", actor: "web:loopback" });
  advance(10 * 60_000);
  approvals.sweep();
  expect(approvals.get(id(1))?.state).toBe("released");
  advance(1);
  approvals.sweep();
  expect(approvals.get(id(1))).toBeUndefined();
});

test("a throwing change listener does not stop the store", () => {
  const approvals = createApprovals({ onChange: () => { throw new Error("listener"); } });
  expect(approvals.register(input()).ok).toBe(true);
  expect(approvals.decide({ id: id(1), decision: "allow", source: "web", actor: "web:loopback" }).ok).toBe(true);
});

test("the DTO carries the exact input and hash but not the decision", () => {
  const { approvals } = store();
  approvals.register(input());
  expect(approvals.pendingFor(key)).toEqual([{ id: id(1), toolName: "Bash", toolInput: '{"command":"ls"}',
    inputHash: approvalInputHash('{"command":"ls"}'), cwd: "/work", permissionMode: "default", createdAt: 1_000_000, expiresAt: 1_055_000 }]);
});

test("hidden and control characters are detected and replaced, tab and newline are not", () => {
  const hidden = [0x202e, 0x200b, 0x2066, 0x00ad, 0xfeff, 0x0007, 0x009b, 0xfe0f, 0xe0041, 0xe0100, 0x3164];
  for (const code of hidden) {
    const text = `rm -rf ${String.fromCodePoint(code)}safe`;
    expect(hasDeceptiveCharacters(text)).toBe(true);
    expect(replaceDeceptive(text, char => `<${char.codePointAt(0)!.toString(16)}>`)).toBe(`rm -rf <${code.toString(16)}>safe`);
  }
  expect(hasDeceptiveCharacters("ls -la\n\techo ok — café 日本")).toBe(false);
});

test("the preview is pretty-printed only when that changes nothing but whitespace", () => {
  expect(approvalPreview('{"a":1,"b":["x"]}')).toBe('{\n  "a": 1,\n  "b": [\n    "x"\n  ]\n}');
  // JavaScript would show these differently from what runs, so the exact text is shown.
  expect(approvalPreview('{"n":12345678901234567890}')).toBe('{"n":12345678901234567890}');
  expect(approvalPreview('{"10":"a","9":"b"}')).toBe('{"10":"a","9":"b"}');
  expect(approvalPreview('{"x":1.0}')).toBe('{"x":1.0}');
  expect(approvalPreview("not json")).toBe("not json");
});
