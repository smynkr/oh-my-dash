import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Runs the whole dashboard script against a permissive stub DOM, so a helper that is out of scope for its
// caller (an earlier port left the project-filter helpers inside loadSessions) fails here, not in the browser.
// Every stubbed property is another stub; fetch never settles, so only the synchronous init path runs.
function stub(): any {
  const target = function () {};
  return new Proxy(target, {
    get(_t, key) {
      if (key === Symbol.toPrimitive) return () => "";
      if (key === Symbol.iterator) return function* () {};
      if (key === "then") return undefined;
      if (key === "length" || key === "size") return 0;
      return stub();
    },
    set: () => true,
    apply: () => stub(),
    construct: () => stub(),
  });
}

test("app.js initialises without a synchronous error", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const globals = ["document", "window", "localStorage", "sessionStorage", "navigator", "location", "history", "EventSource",
    "Notification", "Option", "marked", "DOMPurify", "matchMedia", "requestAnimationFrame", "setTimeout", "setInterval",
    "clearTimeout", "clearInterval", "addEventListener", "getComputedStyle", "ResizeObserver", "performance", "scrollTo",
    "innerHeight", "confirm", "alert"];
  const never = () => new Promise(() => {});
  const run = new Function(...globals, "fetch", script);
  expect(() => run(...globals.map(() => stub()), never)).not.toThrow();
});
test("browser validator accepts persisted Codex harness filters", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  const consoleConfigKeys =");
  const end = script.indexOf("  function validateConsolePreferences(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const valid = new Function(`${script.slice(start, end)} return validConsoleConfig;`)() as (config: unknown) => boolean;
  expect(valid({
    search: "", host: "", project: null, account: null, harness: "codex", status: "", headless: false,
    ended: false, group: "", density: "comfortable", columns: [],
  })).toBe(true);
  expect(valid({
    search: "", host: "", project: null, account: null, harness: "agy", status: "", headless: false,
    ended: false, group: "", density: "compact", columns: ["project", "harness"],
  })).toBe(true);
});

test("index.html and app.js expose Antigravity filter, collapsed bottom timeline, and UX controls", () => {
  const html = readFileSync(join(import.meta.dir, "../public/index.html"), "utf8");
  expect(html).toContain('<option value="agy">Antigravity</option>');
  expect(html).toContain('id="quiet-mode-toggle"');
  expect(html).toContain('id="console-wide-toggle"');
  expect(html).toContain('id="console-resizer"');
  expect(html).toContain('id="triage-open"');
  expect(html).toContain('id="triage-dialog"');
  expect(html).toContain('id="search-in-outputs"');
  expect(html).toContain('<details id="console-timeline-disclosure" class="output-comparison console-timeline-disclosure">');
  expect(html).not.toContain('id="console-timeline-disclosure" class="output-comparison console-timeline-disclosure" open');
});
test("Codex controls with an expired receipt are shown as outcome unknown", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  function replyDeliveryLabel(");
  const end = script.indexOf("  async function submitReply(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const label = new Function(`${script.slice(start, end)} return replyDeliveryLabel;`)() as
    (reply: Record<string, unknown>) => [string,string];
  const result = label({
    codexAction:"turn/start",codexControlStatus:"unknown",codexControlReason:"ack_timeout",state:"expired",
  });
  expect(result[0]).toBe("Outcome unknown");
  expect(result[1]).toContain("may or may not have been dispatched");
  expect(result[1]).toContain("will not retry it automatically");
});
test("Codex pre-dispatch expiry and active-turn refusal have honest labels", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  function replyDeliveryLabel(");
  const end = script.indexOf("  async function submitReply(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const label = new Function(`${script.slice(start, end)} return replyDeliveryLabel;`)() as
    (reply: Record<string, unknown>) => [string,string];
  expect(label({
    codexAction:"turn/start",codexControlStatus:"expired",codexControlReason:"expired",state:"expired",
  })).toEqual([
    "Expired before dispatch","The queue deadline passed before Dash sent this Codex control; no Codex RPC was sent.",
  ]);
  expect(label({
    codexAction:"turn/start",codexControlStatus:"failed",codexControlReason:"turn_active",state:"cancelled",
  })).toEqual([
    "Not sent","A Codex turn is already active; Dash did not send this control.",
  ]);
});


test("dashboard starts a replacement goal instead of editing an escalated goal", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  function autopilotGoalControls(");
  const end = script.indexOf("  async function postSessionAutopilot(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  type FakeNode = {
    tag: string; className: string; text: string; children: FakeNode[]; listeners: Record<string, () => void>;
    [key: string]: unknown;
    append(...children: FakeNode[]): void;
    addEventListener(name: string, listener: () => void): void;
  };
  const calls: Array<{ key: string; body: Record<string, unknown> }> = [];
  const el = (tag: string, className = "", text = ""): FakeNode => ({
    tag, className, text, children: [], listeners: {}, dataset: {},
    append(...children) { this.children.push(...children); },
    addEventListener(name, listener) { this.listeners[name] = listener; },
  });
  const sessionKey = "synthetic-session";
  const goal = {
    id: 17, status: "escalated" as const, goalText: "Previous owner-authored goal", stopCondition: "complete",
    delayMin: 0, maxTurns: 20, turnsUsed: 2, expiresAt: Date.now() + 3_600_000,
  };
  type RenderControls = (
    autopilotUi: { settings: { flagEnabled: boolean; delayMin: number }; sessions: Map<string, { goal: typeof goal; featureEnabled: boolean; decisions: unknown[] }>; drafts: Map<string, Record<string, unknown>> },
    state: { expanded: Set<string> }, makeElement: typeof el, setSelectOptions: (select: FakeNode, value: unknown) => void,
    postSessionAutopilot: (key: string, body: Record<string, unknown>) => Promise<void>,
    refreshAutopilot: () => Promise<void>, loadAutopilotSession: (key: string) => Promise<void>,
    autopilotDelayValue: (value: string) => number | null,
  ) => (session: unknown, key: string) => FakeNode;
  const render = new Function("autopilotUi", "state", "el", "setSelectOptions", "postSessionAutopilot",
    "refreshAutopilot", "loadAutopilotSession", "autopilotDelayValue",
    `${script.slice(start, end)} return autopilotGoalControls;`) as RenderControls;
  const controls = render(
    { settings: { flagEnabled: true, delayMin: 0 }, sessions: new Map([[sessionKey, { goal, featureEnabled: true, decisions: [] }]]), drafts: new Map() },
    { expanded: new Set() }, el,
    (select, value) => { select.value = String(value); },
    (key, body) => { calls.push({ key, body }); return Promise.resolve(); },
    async () => {}, async () => {}, value => Number(value),
  )({}, sessionKey);
  const findPrimary = (node: FakeNode): FakeNode | undefined => {
    if (node.tag === "button" && node.className.includes("button-primary")) return node;
    for (const child of node.children) {
      const found = findPrimary(child);
      if (found) return found;
    }
    return undefined;
  };
  findPrimary(controls)?.listeners.click?.();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ key: sessionKey, body: { action: "create", goalText: goal.goalText } });
  expect(calls[0]!.body).not.toHaveProperty("id");
});

test("loading global autopilot settings rerenders session goal controls", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  async function refreshAutopilot()");
  const end = script.indexOf("  function renderAutopilotDialog()", start);
  const refresh = script.slice(start, end);
  const calls: string[] = [];
  const harness = new Function("autopilotUi", "fetch", "$", "renderAutopilotDialog", "refreshAutopilotDecisions", "renderSessions", `
    ${refresh}
    return refreshAutopilot;
  `);
  const fetch = async (url: string) => url === "/api/autopilot"
    ? { ok: true, json: async () => ({ flagEnabled: true, masterEnabled: false, goals: [] }) }
    : { ok: true, json: async () => ({ autopilot: { metrics: null } }) };
  const $ = () => ({ setAttribute() {}, textContent: "" });
  const load = harness({ settings: null, metrics: null }, fetch, $, () => calls.push("dialog"), async () => {}, () => calls.push("sessions"));
  await load();
  expect(calls).toEqual(["dialog", "sessions"]);
});

test("autopilot correction keeps an existing unsent reply draft", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  async function prefillAutopilotCorrection(");
  const end = script.indexOf("  async function refreshAutopilot()", start);
  const handler = script.slice(start, end);
  const key = "synthetic-session";
  const drafts = new Map([[key, "owner's unfinished draft"]]);
  const notices: string[] = [];
  const harness = new Function("postJson", "refreshAutopilotDecisions", "state", "setFeedView", "renderSessions",
    "$", "requestAnimationFrame", "document", "CSS", "replyNotice", "window",
    `${handler}\nreturn prefillAutopilotCorrection;`);
  const prefill = harness(
    async () => ({ ok: true }), async () => {}, { drafts, view: "console" }, () => {}, () => {},
    () => ({ close() {} }), (callback: () => void) => callback(), { querySelector: () => undefined },
    { escape: (value: string) => value }, (_key: string, message: string) => notices.push(message), { alert() {} },
  ) as (item: { sessionKey: string; replySuggestion: string }) => Promise<void>;
  await prefill({ sessionKey: key, replySuggestion: "autopilot's suggested correction" });
  expect(drafts.get(key)).toBe("owner's unfinished draft");
  expect(notices).toEqual(["Your existing draft was kept. Clear it before applying this suggestion."]);
});

test("project rules are fetched only when Telegram topics are enabled", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const globals = ["document", "window", "localStorage", "sessionStorage", "navigator", "location", "history", "EventSource",
    "Notification", "Option", "marked", "DOMPurify", "matchMedia", "requestAnimationFrame", "setTimeout", "setInterval",
    "clearTimeout", "clearInterval", "addEventListener", "getComputedStyle", "ResizeObserver", "performance", "scrollTo",
    "innerHeight", "confirm", "alert"];
  const run = new Function(...globals, "fetch", script);
  for (const topicsEnabled of [false, true]) {
    const calls: string[] = [];
    const fetcher = (path: string) => {
      calls.push(path);
      if (path === "/api/telegram") return Promise.resolve({
        ok: true, json: async () => ({ topicsEnabled, state: "disabled", mode: "input" }),
      });
      if (path === "/api/projects/rules") return Promise.resolve({
        ok: true, json: async () => ({ rules: [], errors: [] }),
      });
      return Promise.resolve({ ok: false, json: async () => ({}) });
    };
    run(...globals.map(() => stub()), fetcher);
    await Promise.resolve();
    await Promise.resolve();
    expect(calls.filter(path => path === "/api/projects/rules")).toHaveLength(topicsEnabled ? 1 : 0);
  }
});

test("Ideas refresh clears stale or failed status without erasing action feedback on its own refresh", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  async function refreshIdeas(");
  const end = script.indexOf("  async function runIdeaAction(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  type IdeasState = { failed: boolean; items: unknown[]; open: number; showAll: boolean; version: number };
  const makeRefresh = new Function("state", "ideasState", "ideaNotice", "paintIdeasBadge", "renderIdeas", "fetch", "ideaErrorText",
    `${script.slice(start, end)} return refreshIdeas;`) as (
      state: { repliesEnabled: boolean }, ideasState: IdeasState, ideaNotice: (text: string, error?: boolean) => void,
      paintIdeasBadge: () => void, renderIdeas: () => void,
      fetch: (url: string, options: unknown) => Promise<{ ok: boolean; json: () => Promise<{ ideas?: unknown[]; open?: number }> }>,
      ideaErrorText: (response: unknown, payload: unknown) => string,
    ) => (clearStatus?: boolean) => Promise<void>;
  const ideasState: IdeasState = { failed: false, items: [], open: 0, showAll: false, version: 0 };
  let status = "Sent to alpha.";
  let fail = false;
  const refresh = makeRefresh({ repliesEnabled: true }, ideasState, text => { status = text; },
    () => {}, () => {}, async () => {
      if (fail) throw new Error("synthetic network failure");
      return { ok: true, json: async () => ({ ideas: [], open: 0 }) };
    }, () => "synthetic response failure");

  await refresh();
  expect(status).toBe("Sent to alpha.");
  await refresh(true);
  expect(status).toBe("");
  fail = true;
  await refresh();
  expect(status).toBe("Ideas could not be loaded: synthetic network failure");
  fail = false;
  await refresh();
  expect(status).toBe("");
});

test("Ideas SSE refresh preserves transient action feedback", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("    source.addEventListener('ideas'");
  const end = script.indexOf("\n", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const listeners = new Map<string, (event: { data: string }) => void>();
  const ideasState = { open: 0 };
  let status = "Sent to alpha.";
  const refreshCalls: (boolean | undefined)[] = [];
  const register = new Function("source", "ideasState", "paintIdeasBadge", "refreshIdeas", script.slice(start, end));
  register({ addEventListener: (name: string, handler: (event: { data: string }) => void) => listeners.set(name, handler) },
    ideasState, () => {}, (clearStatus?: boolean) => {
      refreshCalls.push(clearStatus);
      if (clearStatus) status = "";
    });

  listeners.get("ideas")!({ data: JSON.stringify({ open: 2 }) });
  expect(ideasState.open).toBe(2);
  expect(refreshCalls).toEqual([undefined]);
  expect(status).toBe("Sent to alpha.");
});


test("console history requests the compound cursor at the oldest retained response", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  async function loadConsoleHistory()");
  const end = script.indexOf("  function sortSessions(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const key = "synthetic-host|claude|synthetic-history";
  const consoleState = {
    selectedKey: key,
    reading: new Map([[key, { lastResponses: [
      { ts: 100, id: 7 }, { ts: 100, id: 3 }, { ts: 100, id: 5 },
    ] }]]),
    history: new Map(),
  };
  const urls: string[] = [];
  const load = new Function("consoleState", "responsesOf", "byId", "renderConsoleHistory", "fetch",
    `${script.slice(start, end)} return loadConsoleHistory;`)(
      consoleState, (session: { lastResponses: { ts: number; id: number }[] }) => session.lastResponses,
      (value: Record<string, unknown>, key: string) => value[key], () => {},
      async (url: string) => {
        urls.push(url);
        return { ok: true, json: async () => ({ responses: [], hasMore: false }) };
      }) as () => Promise<void>;

  await load();
  expect(urls).toEqual([
    `/api/sessions/${encodeURIComponent(key)}/responses?limit=50&before=100&beforeId=3`,
  ]);
});
test("readConsoleLocation and setViewUrl preserve timeline view hash without session pollution", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  function readConsoleLocation()");
  const end = script.indexOf("  function setConsolePaneMode(");
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const urlStart = script.indexOf("  function setSessionUrl(");
  const slice = script.slice(start, script.indexOf("  const initialConsoleLocation")) + "\n" + script.slice(urlStart, end);
  const harness = new Function("location", "history", "state", "consoleState", `
    ${slice}
    return { readConsoleLocation, setSessionUrl, setViewUrl };
  `);
  const loc = { href: "http://127.0.0.1:4777/#session=mac%7Cclaude%7Cs1&response=3", hash: "#session=mac%7Cclaude%7Cs1&response=3" };
  const calls: [string, string][] = [];
  const hist = {
    pushState: (_s: unknown, _t: string, url: URL) => { loc.href = url.toString(); loc.hash = url.hash; calls.push(["push", url.hash]); },
    replaceState: (_s: unknown, _t: string, url: URL) => { loc.href = url.toString(); loc.hash = url.hash; calls.push(["replace", url.hash]); },
  };
  const state = { view: "timeline" };
  const consoleState = { selectedKey: "mac|claude|s1" };
  const api = harness(loc, hist, state, consoleState);

  api.setViewUrl("timeline", true);
  expect(loc.hash).toBe("#view=timeline");
  expect(api.readConsoleLocation()).toEqual({ key: "", response: null, view: "timeline" });

  // Automatic background session selection while in timeline view does not overwrite #view=timeline.
  api.setSessionUrl("mac|claude|s1", false, 3);
  expect(loc.hash).toBe("#view=timeline");

  // Returning to console restores the selected session hash.
  state.view = "console";
  api.setViewUrl("console", true);
  expect(loc.hash).toBe("#session=mac%7Cclaude%7Cs1");
  expect(api.readConsoleLocation()).toEqual({ key: "mac|claude|s1", response: null, view: "console" });
});
test("console approval helpers reveal the same hidden characters the hub flags, and show input losslessly", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  const DECEPTIVE_CHARS =");
  const end = script.indexOf("  const postJson =", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const helpers = new Function(`${script.slice(start, end)} return { revealChars, hasHiddenChars, revealLine, hasLineBreaks, approvalText };`)() as {
    revealChars: (text: string) => string; hasHiddenChars: (text: string) => boolean; approvalText: (input: string) => string;
    revealLine: (text: string) => string; hasLineBreaks: (text: string | null) => boolean;
  };
  const { hasDeceptiveCharacters, approvalPreview } = await import("../src/approvals.ts");
  const ranges = [[0, 0xffff], [0xe0000, 0xe01ff]] as const;
  for (const [low, high] of ranges) for (let point = low; point <= high; point++) {
    if (point >= 0xd800 && point <= 0xdfff) continue;
    const char = String.fromCodePoint(point);
    if (helpers.hasHiddenChars(char) !== hasDeceptiveCharacters(char)) throw new Error(`U+${point.toString(16)} differs`);
  }
  // Calling twice checks the global pattern's lastIndex does not leak between calls.
  expect(helpers.hasHiddenChars(`a${String.fromCodePoint(0x202e)}`)).toBe(true);
  expect(helpers.hasHiddenChars(`a${String.fromCodePoint(0x202e)}`)).toBe(true);
  expect(helpers.hasHiddenChars("tab\tand\nnewline")).toBe(false);
  expect(helpers.revealChars(`cat notes${String.fromCodePoint(0x202e)}hs.txt${String.fromCodePoint(0xe0041)}`))
    .toBe("cat notes[U+202E]hs.txt[U+E0041]");
  expect(helpers.revealChars("tab\tand\nnewline")).toBe("tab\tand\nnewline");
  // The working directory line also writes out line breaks and tabs, so a path cannot read as a different one.
  const lineSeparator = String.fromCodePoint(0x2028), paragraphSeparator = String.fromCodePoint(0x2029);
  expect(helpers.revealLine(`/srv/release\narchive\tx${lineSeparator}y${paragraphSeparator}z${String.fromCodePoint(0x202e)}`))
    .toBe("/srv/release[U+000A]archive[U+0009]x[U+2028]y[U+2029]z[U+202E]");
  expect(helpers.revealLine("/srv/project")).toBe("/srv/project");
  for (const text of ["a\nb", "a\tb", `a${lineSeparator}b`, `a${paragraphSeparator}b`]) expect(helpers.hasLineBreaks(text)).toBe(true);
  expect(helpers.hasLineBreaks("/srv/project")).toBe(false);
  expect(helpers.hasLineBreaks(null)).toBe(false);
  // Runs of spaces in the working directory are kept, not collapsed the way HTML collapses them by default.
  const css = readFileSync(join(import.meta.dir, "../public/app.css"), "utf8");
  expect(css).toMatch(/\.approval-cwd\{[^}]*white-space:pre-wrap/);
  for (const input of ['{"command":"ls -la","description":"List"}', '{"n":12345678901234567890}', '{"10":"a","9":"b"}', '{"x":1.0}', "not json"])
    expect(helpers.approvalText(input)).toBe(approvalPreview(input));
  expect(helpers.approvalText('{"command":"ls"}')).toBe('{\n  "command": "ls"\n}');
  expect(helpers.approvalText('{"x":1.0}')).toBe('{"x":1.0}');
});
test("permission prompts point at the approval panel only when one is pending", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  function replyDialogCopy(");
  const end = script.indexOf("\n  }\n", start) + 4;
  expect(start).toBeGreaterThan(0);
  const copy = new Function("statusOf", "byId", `${script.slice(start, end)} return replyDialogCopy;`)(
    (s: { status: string }) => s.status, (s: Record<string, unknown>, ...names: string[]) => names.map(name => s[name]).find(v => v !== undefined),
  ) as (session: Record<string, unknown>) => string;
  const session = { status: "needs_input", harness: "claude", needsReason: "permission_prompt" };
  expect(copy(session)).toBe("Answer in the terminal or Remote Control (remote approvals are opt-in)");
  expect(copy({ ...session, approvals: [] })).toBe("Answer in the terminal or Remote Control (remote approvals are opt-in)");
  expect(copy({ ...session, approvals: [{ id: "a" }] })).toBe("Approve or deny the permission request above, or answer in the terminal");
  expect(copy({ ...session, needsReason: "elicitation_dialog" })).toBe("Answer in the terminal or Remote Control");
});
test("an approval click rechecks after a reload before calling the request out of date", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  async function decideApproval(");
  const end = script.indexOf("\n  }\n", start) + 4;
  expect(start).toBeGreaterThan(0);
  const approval = { id: "a".repeat(43), inputHash: "f".repeat(64) };
  const live = { key: "host|claude|s1", approvals: [approval] }, dropped = { key: "host|claude|s1", approvals: [] };
  // reload: "applied" replaces the list; "failed" rejects and "superseded" (a newer fetch started) resolves false,
  // both leaving the list as it was, as loadSessions does.
  const run = (afterReload: Record<string, unknown>, otherStartsDuringReload = false,
    reload: "applied" | "failed" | "superseded" = "applied") => {
    const state = { sessions: [dropped] as Record<string, unknown>[], replyPending: new Set<string>(), replyNotices: new Map() };
    const notices: string[] = [], posts: [string, unknown][] = [];
    let reloads = 0;
    const decide = new Function("state", "responseKey", "loadSessions", "replyNotice", "patchSessionCard", "postJson",
      `${script.slice(start, end)} return decideApproval;`)(
      state, (session: { key: string }) => session.key,
      async () => {
        reloads++;
        if (reloads === 1 && reload === "failed") throw new Error("sessions 502");
        if (reloads === 1 && reload === "superseded") return false;
        state.sessions = [afterReload];
        if (otherStartsDuringReload) state.replyPending.add(String(afterReload.key));
        return true;
      },
      (_key: string, text: string) => notices.push(text), () => {},
      async (url: string, body: unknown) => { posts.push([url, body]); return { ok: true, status: 200 }; },
    ) as (key: string, approval: unknown, action: string) => Promise<void>;
    return { decide, notices, posts, reloads: () => reloads };
  };
  // A list fetch that landed late dropped the request, but it is still pending: the decision goes through.
  const stillPending = run(live);
  await stillPending.decide(live.key, approval, "allow");
  // One reload to recheck, one after the decision is sent.
  expect(stillPending.reloads()).toBe(2);
  expect(stillPending.posts).toEqual([[`/api/sessions/${encodeURIComponent(live.key)}/approval`,
    { approvalId: approval.id, decision: "allow", inputHash: approval.inputHash }]]);
  expect(stillPending.notices[0]).toBe("Approved once. If the terminal answered first, Claude ignores it.");
  // Gone after the reload too: out of date, and nothing is sent.
  const gone = run(dropped);
  await gone.decide(live.key, approval, "allow");
  expect(gone.posts).toEqual([]);
  expect(gone.notices).toEqual(["Out of date: this permission request was answered, replaced or expired"]);
  // A changed input under the same id is not the request the owner saw.
  const changed = run({ key: live.key, approvals: [{ ...approval, inputHash: "e".repeat(64) }] });
  await changed.decide(live.key, approval, "deny");
  expect(changed.posts).toEqual([]);
  expect(changed.notices).toEqual(["Out of date: this permission request was answered, replaced or expired"]);
  // Another decision started while this click reloaded: it reports its own result, so this click sends and shows nothing,
  // whether or not the reload still lists the request.
  for (const afterReload of [dropped, live]) {
    const overlapped = run(afterReload, true);
    await overlapped.decide(live.key, approval, "allow");
    expect(overlapped.posts).toEqual([]);
    expect(overlapped.notices).toEqual([]);
  }
  // A reload that failed or was superseded did not confirm anything: say so, rather than calling the request out of date.
  for (const reload of ["failed", "superseded"] as const) {
    const unchecked = run(dropped, false, reload);
    await unchecked.decide(live.key, approval, "allow");
    expect(unchecked.posts).toEqual([]);
    expect(unchecked.notices).toEqual(["Could not check this permission request. Try again."]);
  }
});

test("the usage pill and per-model listing render with textContent, omit a zero cost and floor tiny costs", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  // Usage (docs/spec/design-usage-cost.md 4.6)");
  const end = script.indexOf("  // End usage helpers.", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  type Node = { tag: string; className: string; textContent: string; title: string; open: boolean; children: Node[];
    append: (...nodes: Node[]) => void; addEventListener: () => void };
  const el = (tag: string, cls?: string, text?: string): Node => {
    const node: Node = { tag, className: cls ?? "", textContent: text ?? "", title: "", open: false, children: [],
      append: (...nodes) => { node.children.push(...nodes); }, addEventListener: () => {} };
    return node;
  };
  const helpers = new Function("el", "state", `${script.slice(start, end)} return { usageText, appendUsagePill, renderUsageDetails };`)(
    el, { expanded: new Set() }) as { usageText: (u: object) => string; appendUsagePill: (badges: Node, s: object) => void;
      renderUsageDetails: (s: object, key: string) => Node | null };
  const totals = (tokens: number, costMicros: number) => ({ requests: 2, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, costMicros });
  expect(helpers.usageText(totals(950, 0))).toBe("950 tok");
  expect(helpers.usageText(totals(12_345, 1_234_567))).toBe("12.3k tok · ≈ $1.23");
  expect(helpers.usageText(totals(412_000, 9_999))).toBe("412k tok · ≈ <$0.01");
  expect(helpers.usageText(totals(1_200_000, 10_000))).toBe("1.2M tok · ≈ $0.01");
  expect(helpers.usageText(totals(3_400_000_000, 0))).toBe("3.4B tok");
  expect(helpers.usageText(totals(999_499, 0))).toBe("999k tok");
  expect(helpers.usageText(totals(999_500, 0))).toBe("1M tok");
  expect(helpers.usageText(totals(999_999_999, 0))).toBe("1B tok");
  expect(helpers.usageText({ requests: 1, inputTokens: 100, outputTokens: 200, cacheReadTokens: 300, cacheCreationTokens: 400, costMicros: 0 })).toBe("1k tok");

  const none = el("div");
  helpers.appendUsagePill(none, { key: "k" });
  expect(none.children).toHaveLength(0);
  expect(helpers.renderUsageDetails({ key: "k" }, "k")).toBeNull();

  const usage = { ...totals(5_000, 2_500_000), lastAt: 1, models: [
    { model: "claude-test-model-b", ...totals(3_000, 2_000_000) }, { model: "claude-test-model", ...totals(2_000, 500_000) }] };
  const badges = el("div");
  helpers.appendUsagePill(badges, { usage });
  expect(badges.children).toHaveLength(1);
  expect(badges.children[0]!.className).toBe("pill usage-pill");
  expect(badges.children[0]!.textContent).toBe("5k tok · ≈ $2.50");
  expect(badges.children[0]!.title).toContain("2 requests · input 5000 · output 0 · cache read 0 · cache write 0");
  expect(badges.children[0]!.title).toContain("Claude Code's own estimate. On a subscription this is the API-equivalent cost, not a bill. Counts only what reached the hub, so it can be low after the hub or network was down.");
  const details = helpers.renderUsageDetails({ usage }, "k")!;
  const items = details.children.find(child => child.className === "usage-models")!.children;
  expect(items.map(item => item.children.map(part => part.textContent).join(""))).toEqual([
    "claude-test-model-b 3k tok · ≈ $2.00 · 2 requests · input 3000 · output 0 · cache read 0 · cache write 0",
    "claude-test-model 2k tok · ≈ $0.50 · 2 requests · input 2000 · output 0 · cache read 0 · cache write 0"]);
  expect(script.slice(start, end)).not.toContain("innerHTML");
});
test("a reply fetch redraws a Feed card only when it changes what the card shows", async () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const slice = (from: string, to: string) => {
    const start = script.indexOf(from), end = script.indexOf(to, start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    return script.slice(start, end);
  };
  const source = slice("  const capabilityReceiptAnchors = new WeakMap();", "  async function saveIdentity(") +
    slice("  function deliverySnapshot(", "  function capabilityTime(") +
    slice("  async function refreshReplyList(", "  function replySessions(");
  const key = "host|claude|s1", card = { dataset: { key } };
  type Session = { key: string; capabilities: Record<string, unknown> };
  const state = { view: "sessions", repliesEnabled: true, sessions: [] as Session[], replyStates: new Map(), replyFetchVersion: new Map() };
  let payload: Record<string, unknown> = {}, cardDrawn = true, scheduled = 0;
  const patched: Session[] = [];
  const app = new Function("state", "sessionsNode", "CSS", "performance", "responseKey", "fetch", "replyApiPath", "stopReplyRefresh",
    "refreshReplyAvailability", "updateSelectiveReceipt", "patchSessionCard", "scheduleReplyRefresh",
    `${source} return { recordCapabilityReceipt, recordSessionCard, refreshReplyList };`)(
    state, { querySelector: (selector: string) => cardDrawn && selector === `[data-key="${key}"]` ? card : null },
    { escape: (value: string) => value }, { now: () => 0 }, (session: Session) => session.key,
    async () => ({ ok: true, status: 200, json: async () => payload }), () => "/replies", () => {}, async () => {}, () => {},
    // patchSessionCard redraws through renderCard, which records the card it drew.
    (session: Session) => { patched.push(session); app.recordSessionCard(card, session, key); },
    () => { scheduled++; },
  ) as {
    recordCapabilityReceipt: (capabilities: unknown) => void;
    recordSessionCard: (card: unknown, session: Session, key: string) => void;
    refreshReplyList: (key: string) => Promise<void>;
  };
  const report = (evaluatedAt: number, delivery: Record<string, unknown> = { status: "unknown", reason: "No observation yet." },
    message: Record<string, unknown> = { status: "supported", reason: "Queue is open." }) =>
    ({ evaluatedAt, actions: { message }, delivery });
  const fetchReplies = async (replies: unknown[], capabilities: Record<string, unknown>) => {
    payload = { replies, capabilities };
    await app.refreshReplyList(key);
  };
  const drawn: Session = { key, capabilities: report(1_000) };
  app.recordCapabilityReceipt(drawn.capabilities);
  state.sessions = [drawn];
  app.recordSessionCard(card, drawn, key);

  // Entering the Feed fetches every card's replies. A report that differs only in the hub's evaluation time changes nothing shown.
  await fetchReplies([], report(2_000));
  expect(patched).toEqual([]);
  expect(state.sessions[0]).not.toBe(drawn);
  expect(state.sessions[0].capabilities.evaluatedAt).toBe(2_000);
  // The next fetch is judged against that newer session, not the one first drawn.
  await fetchReplies([], report(3_000));
  expect(patched).toEqual([]);
  // A new reply redraws the card; the same reply fetched again does not.
  const queued = [{ id: 1, state: "queued", source: "dash" }];
  await fetchReplies(queued, report(4_000));
  expect(patched).toEqual([state.sessions[0]]);
  await fetchReplies(queued, report(5_000));
  expect(patched.length).toBe(1);
  // A changed capability redraws.
  await fetchReplies(queued, report(6_000, undefined, { status: "unavailable", reason: "Session ended." }));
  expect(patched.length).toBe(2);
  // The evaluation time is left out, but not the delivery status it decides: a live observation redraws, the same one
  // again does not, and that observation past its expiry redraws to show it as unknown.
  const observed = { status: "observed", reason: "Hook seen.", observedAt: 6_500, expiresAt: 9_000, protocol: "agy-commit" };
  await fetchReplies(queued, report(7_000, observed, { status: "unavailable", reason: "Session ended." }));
  expect(patched.length).toBe(3);
  await fetchReplies(queued, report(8_000, observed, { status: "unavailable", reason: "Session ended." }));
  expect(patched.length).toBe(3);
  await fetchReplies(queued, report(9_500, observed, { status: "unavailable", reason: "Session ended." }));
  expect(patched.length).toBe(4);
  // No drawn card, another view, or a card drawn from a session that has since been replaced: patch as before.
  cardDrawn = false;
  await fetchReplies(queued, report(10_000, observed, { status: "unavailable", reason: "Session ended." }));
  expect(patched.length).toBe(5);
  cardDrawn = true;
  state.view = "console";
  await fetchReplies(queued, report(11_000, observed, { status: "unavailable", reason: "Session ended." }));
  expect(patched.length).toBe(6);
  state.view = "sessions";
  state.sessions = [{ ...state.sessions[0] }];
  await fetchReplies(queued, report(12_000, observed, { status: "unavailable", reason: "Session ended." }));
  expect(patched.length).toBe(7);
  // Skipping a redraw never stops the refresh loop that follows pending replies.
  expect(scheduled).toBe(11);
});
test("patching a Feed card keeps its place without a page-wide search per card or a forced layout", () => {
  const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
  const start = script.indexOf("  function patchSessionCard(");
  const end = script.indexOf("  function updateCounts(", start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  type Scroller = { scrollTop: number; scrollLeft: number; writes: string[] };
  type Card = { dataset: { key: string }; parentNode: unknown; nextElementSibling: Card | null; rows: string; scrollers: Scroller[];
    style: { setProperty: (name: string, value: string) => void; getPropertyValue: (name: string) => string };
    querySelectorAll: () => Scroller[]; replaceWith: (other: Card) => void; remove: () => void };
  const container = {
    kids: [] as Card[], queries: 0, moves: 0,
    get children() { return this.kids; },
    querySelector(selector: string) {
      this.queries++;
      return this.kids.find(card => selector === `[data-key="${card.dataset.key}"]`) || null;
    },
    insertBefore(node: Card, ref: Card | null) {
      this.moves++;
      if (node.parentNode === this) this.kids.splice(this.kids.indexOf(node), 1);
      this.kids.splice(ref ? this.kids.indexOf(ref) : this.kids.length, 0, node);
      node.parentNode = this;
    },
  };
  const order = () => container.kids.map(card => card.dataset.key).join(",");
  // A scroll write records the page order at that moment, to show it happens once the card is in its final place.
  const scroller = (top = 0, left = 0): Scroller => {
    const position = { top, left }, writes: string[] = [];
    return {
      writes,
      get scrollTop() { return position.top; }, set scrollTop(value) { writes.push(`top ${value} at ${order()}`); position.top = value; },
      get scrollLeft() { return position.left; }, set scrollLeft(value) { writes.push(`left ${value} at ${order()}`); position.left = value; },
    };
  };
  const card = (key: string, scrollers = [scroller(), scroller()], rows = ""): Card => {
    const made: Card = {
      dataset: { key }, parentNode: null, rows, scrollers,
      get nextElementSibling() { return made.parentNode === container ? container.kids[container.kids.indexOf(made) + 1] || null : null; },
      style: { setProperty: (_name, value) => { made.rows = value; }, getPropertyValue: () => made.rows },
      querySelectorAll: () => scrollers,
      replaceWith(other) { container.kids[container.kids.indexOf(made)] = other; other.parentNode = container; made.parentNode = null; },
      remove() { container.kids.splice(container.kids.indexOf(made), 1); made.parentNode = null; },
    };
    return made;
  };
  let visible: string[] = [];
  const page = { hidden: false, value: "" };
  // No sizeSessionCards is passed in: a synchronous size read would throw here.
  const patch = new Function("responseKey", "state", "renderTimeline", "renderConsole", "updateCounts", "cardSizes", "visibleSessions",
    "sessionsNode", "focusSnapshot", "renderCard", "restoreCardFocus", "$", "CSS", "byId", "nameOf",
    `${script.slice(start, end)} return patchSessionCard;`)(
    (session: { key: string }) => session.key, { timeline: [], view: "sessions" }, () => {}, () => {}, () => {}, { unobserve: () => {} },
    () => visible.map(key => ({ key })), container, () => null, (session: { key: string }) => card(session.key), () => {}, () => page,
    { escape: (value: string) => value }, () => undefined, () => "",
  ) as (dto: { key: string }, prior: unknown) => void;
  const draw = (keys: string[]) => {
    container.kids = keys.map(key => card(key, [scroller(), scroller(40, 0)], "120"));
    for (const drawn of container.kids) drawn.parentNode = container;
    container.queries = 0; container.moves = 0;
  };

  // Unchanged position: replaced in place with one lookup, no move, its row size kept, and only the scrolled offset written.
  draw(["a", "b", "c"]); visible = ["a", "b", "c"];
  const before = container.kids[1];
  patch({ key: "b" }, null);
  expect(order()).toBe("a,b,c");
  const replaced = container.kids[1];
  expect(replaced).not.toBe(before);
  expect(container.queries).toBe(1);
  expect(container.moves).toBe(0);
  expect(replaced.rows).toBe("120");
  expect(replaced.scrollers[0].writes).toEqual([]);
  expect(replaced.scrollers[1].writes).toEqual(["top 40 at a,b,c"]);
  // A new sort position: moved once, and the scroll offset restored after the move.
  draw(["a", "b", "c"]); visible = ["b", "a", "c"];
  patch({ key: "b" }, null);
  expect(order()).toBe("b,a,c");
  expect(container.queries).toBe(1);
  expect(container.moves).toBe(1);
  expect(container.kids[0].scrollers[1].writes).toEqual(["top 40 at b,a,c"]);
  // A card not drawn yet goes before the next drawn card, or last.
  draw(["a", "b", "c"]); visible = ["a", "d", "b", "c"];
  patch({ key: "d" }, null);
  expect(order()).toBe("a,d,b,c");
  visible = ["a", "d", "b", "c", "e"];
  patch({ key: "e" }, null);
  expect(order()).toBe("a,d,b,c,e");
  expect(container.kids[4].scrollers.flatMap(item => item.writes)).toEqual([]);
  // Hundreds of later cards still cost one lookup, not one page search each.
  draw(Array.from({ length: 300 }, (_, i) => `k${i}`)); visible = container.kids.map(drawn => drawn.dataset.key);
  patch({ key: "k0" }, null);
  expect(container.queries).toBe(1);
  expect(container.moves).toBe(0);
});
