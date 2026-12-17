import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Each test slices the real functions out of public/app.js by their source markers and runs them against small fakes.
// The fakes implement only the DOM surface these functions use: children, parentNode, dataset, listeners, and a
// selector matcher for the tag, class, attribute and descendant forms the app writes.
const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
const slice = (from: string, to: string): string => {
  const start = script.indexOf(from), end = script.indexOf(to, start + from.length);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
};

type Fake = any;

function matchesCompound(node: Fake, compound: string): boolean {
  const tag = /^[a-z]+/i.exec(compound)?.[0];
  if (tag && node.tagName !== tag.toUpperCase()) return false;
  for (const cls of compound.match(/\.[\w-]+/g) ?? []) if (!String(node.className).split(" ").includes(cls.slice(1))) return false;
  for (const [, name, value] of compound.matchAll(/\[([\w-]+)(?:="([^"]*)")?\]/g)) {
    const prop = name.replace(/^data-/, "").replace(/-(\w)/g, (_match: string, letter: string) => letter.toUpperCase());
    const actual = node.dataset[prop];
    if (actual === undefined || (value !== undefined && actual !== value)) return false;
  }
  return true;
}
function matchesChain(node: Fake, parts: string[]): boolean {
  if (!matchesCompound(node, parts[parts.length - 1])) return false;
  let index = parts.length - 2, ancestor: Fake = node.parentNode;
  while (index >= 0 && ancestor) {
    if (matchesCompound(ancestor, parts[index])) index--;
    ancestor = ancestor.parentNode;
  }
  return index < 0;
}
function selectAll(root: Fake, selector: string): Fake[] {
  const parts = selector.trim().split(/\s+/), found: Fake[] = [];
  const walk = (node: Fake): void => {
    for (const child of node.children) {
      if (matchesChain(child, parts)) found.push(child);
      walk(child);
    }
  };
  walk(root);
  return found;
}
function element(tag: string, cls = "", text?: string): Fake {
  const listeners = new Map<string, Array<(event: unknown) => unknown>>();
  const node: Fake = {
    tagName: tag.toUpperCase(), className: cls, dataset: {} as Record<string, string>, style: {} as Record<string, string>,
    children: [] as Fake[], parentNode: null as Fake, textContent: text ?? "", value: "", hidden: false, disabled: false,
    scrollTop: 0, scrollLeft: 0, offsetHeight: 0,
    get firstElementChild(): Fake { return node.children[0] ?? null; },
    append(...nodes: Fake[]): void { for (const child of nodes) { child.parentNode = node; node.children.push(child); } },
    replaceChildren(...nodes: Fake[]): void {
      for (const child of node.children) child.parentNode = null;
      node.children = [];
      node.append(...nodes);
      // A select shows its selected option, as the browser does after setSelectOptions.
      if (node.tagName === "SELECT") node.value = (nodes.find((option: Fake) => option.selected) ?? nodes[0])?.value ?? "";
    },
    querySelector(selector: string): Fake { return selectAll(node, selector)[0] ?? null; },
    querySelectorAll(selector: string): Fake[] { return selectAll(node, selector); },
    addEventListener(type: string, fn: (event: unknown) => unknown): void { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    dispatch(type: string): Promise<unknown[]> { return Promise.all((listeners.get(type) ?? []).map(fn => fn({}))); },
    contains: (): boolean => false, setAttribute(): void {}, focus(): void {}, setSelectionRange(): void {},
  };
  return node;
}
const el = (tag: string, cls?: string, text?: string): Fake => element(tag, cls ?? "", text);
const find = (root: Fake, predicate: (node: Fake) => boolean): Fake => {
  if (predicate(root)) return root;
  for (const child of root.children) { const hit = find(child, predicate); if (hit) return hit; }
  return null;
};
// Runs sliced source with each stub bound to its name, so an argument cannot drift out of line with its parameter.
const run = (stubs: Record<string, Fake>, body: string): Fake => new Function(...Object.keys(stubs), body)(...Object.values(stubs));
const fieldByClass = (root: Fake, cls: string): Fake => {
  const hit = find(root, node => node.className === cls);
  expect(hit).not.toBeNull();
  return hit;
};
const buttonByText = (root: Fake, text: string): Fake => {
  const hit = find(root, node => node.tagName === "BUTTON" && node.textContent === text);
  expect(hit).not.toBeNull();
  return hit;
};

test("typed autopilot goal text survives a re-render, and a save or stop clears it", async () => {
  const source = slice("  const autopilotDelayOptions", "  async function refreshAutopilotDecisions(");
  const key = "host|claude|s1";
  const goal = { id: 7, status: "active", goalText: "Saved goal", stopCondition: "saved stop", delayMin: 5, maxTurns: 10, turnsUsed: 1, expiresAt: Date.now() + 3 * 3_600_000 };
  const session = { featureEnabled: true, goal, goals: [goal], decisions: [] };
  const autopilotUi = { settings: { flagEnabled: true, masterEnabled: true, delayMin: 0 }, sessions: new Map([[key, session]]), loading: new Set(), decisions: [], metrics: null, drafts: new Map<string, Record<string, string>>() };
  const posts: Array<{ action: string; body: Fake }> = [];
  const alerts: string[] = [];
  let saveOk = true;
  const app = run({ autopilotUi, state: { expanded: new Set<string>(), sessions: [] }, el,
    postJson: async (_url: string, body: Fake) => { posts.push({ action: body.action, body }); return { ok: saveOk, json: async () => (saveOk ? {} : { error: "Goal rejected" }) }; },
    refreshAutopilot: async () => {}, renderSessions: () => {}, fetch: async () => ({ ok: true, json: async () => session }),
    window: { alert: (message: string) => alerts.push(message) } }, `${source} return { autopilotGoalControls, postSessionAutopilot };`);
  const typeInto = async (node: Fake, value: string): Promise<void> => { node.value = value; await node.dispatch("input"); };

  const first = app.autopilotGoalControls(session, key);
  expect(fieldByClass(first, "autopilot-goal-text").value).toBe("Saved goal");
  await typeInto(fieldByClass(first, "autopilot-goal-text"), "Half-typed goal");
  await typeInto(fieldByClass(first, "autopilot-stop-condition"), "typed stop");

  // An SSE session event re-renders the section while the owner is typing: the typed values come back, not the saved ones.
  const second = app.autopilotGoalControls(session, key);
  expect(fieldByClass(second, "autopilot-goal-text").value).toBe("Half-typed goal");
  expect(fieldByClass(second, "autopilot-stop-condition").value).toBe("typed stop");
  expect(fieldByClass(second, "autopilot-turn-budget").value).toBe("10");
  expect(fieldByClass(second, "autopilot-goal-delay").value).toBe("5");
  // Each editable field has its own focus name, so restoreCardFocus can return focus and caret to it.
  const focusNames = ["autopilot-goal-text", "autopilot-stop-condition", "autopilot-goal-delay", "autopilot-turn-budget", "autopilot-expiry"]
    .map(cls => fieldByClass(second, cls).dataset.replyFocus);
  expect(new Set(focusNames).size).toBe(5);
  expect(focusNames.every(name => typeof name === "string" && name.startsWith("autopilot-"))).toBe(true);

  // A successful save sends the typed text and clears the draft.
  await buttonByText(second, "Save goal").dispatch("click");
  expect(posts.at(-1)?.body).toMatchObject({ action: "edit", id: 7, goalText: "Half-typed goal", stopCondition: "typed stop", maxTurns: 10 });
  expect(autopilotUi.drafts.has(key)).toBe(false);

  // A failed save keeps the typed text, and the owner sees the error.
  const third = app.autopilotGoalControls(session, key);
  await typeInto(fieldByClass(third, "autopilot-goal-text"), "Retry text");
  saveOk = false;
  await buttonByText(third, "Save goal").dispatch("click");
  saveOk = true;
  expect(alerts).toEqual(["Goal rejected"]);
  expect(autopilotUi.drafts.get(key)?.goalText).toBe("Retry text");

  // Pause changes the goal but not the unsaved text; Stop ends the goal, so the draft goes with it.
  const fourth = app.autopilotGoalControls(session, key);
  await buttonByText(fourth, "Pause").dispatch("click");
  expect(posts.at(-1)?.action).toBe("pause");
  expect(autopilotUi.drafts.get(key)?.goalText).toBe("Retry text");
  await buttonByText(fourth, "Stop").dispatch("click");
  expect(posts.at(-1)?.action).toBe("stop");
  expect(autopilotUi.drafts.has(key)).toBe(false);
});

test("age labels carry their timestamp and refresh in place as the clock moves", () => {
  const source = slice("  function relative(ts) {", "  function nameOf(") + slice("  function responseBlock(", "  // Usage (docs/spec/design-usage-cost.md") +
    slice("  function renderCard(", "  function readConsoleLocation(");
  let now = 1_700_000_000_000;
  class ClockDate extends Date { static override now(): number { return now; } }
  const page = element("main");
  const document = { querySelectorAll: (selector: string): Fake[] => selectAll(page, selector) };
  const byId = (object: Fake, camel: string, snake = camel): Fake => object?.[camel] ?? object?.[snake];
  const state = { view: "console", repliesEnabled: false, expanded: new Set<string>() };
  const app = run({
    el, document, Date: ClockDate, byId, appendMarkdown: () => {}, state, responsesOf: () => [], currentTurnResponse: () => undefined,
    responseKey: (session: Fake) => session.key, statusOf: () => "working",
    appendPill: (parent: Fake, cls: string, text: string) => parent.append(element("span", `pill ${cls}`, text)),
    statusLabel: () => "Working", harnessShortLabel: () => "CC", appendUsagePill: () => {}, nameOf: () => "Name", compactCwd: () => "",
    renderIdentity: () => element("div"), renderUsageDetails: () => null, renderSessionCapabilities: () => element("div"),
    autopilotUi: { settings: null }, renderReplyControls: () => null, cardSizes: {}, recordSessionCard: () => {}, markSeen: () => {},
    navigator: {}, setTimeout: () => {},
  }, `${source} return { relative, ageLabel, refreshAgeLabels, responseBlock, renderCard };`);

  // A response's time, a card's activity time and a timeline time all carry their timestamp.
  const response = { id: 3, ts: now - 3 * 60_000, text: "" };
  const article = app.responseBlock(response, { key: "host|claude|s1" });
  page.append(article);
  const responseTime = find(article, node => node.className === "response-time");
  expect(responseTime.textContent).toBe("3m ago");
  expect(responseTime.dataset.ts).toBe(String(response.ts));

  const session = { key: "host|claude|s1", status: "working", lastActivity: now - 4 * 60_000, lastResponses: [] };
  const card = app.renderCard(session);
  page.append(card);
  const activity = find(card, node => node.className === "activity-time");
  expect(activity.textContent).toBe("4m ago");
  expect(activity.dataset.ts).toBe(String(session.lastActivity));

  const timeline = app.ageLabel("time", "timeline-time", now - 30_000);
  page.append(timeline);
  expect(timeline.textContent).toBe("just now");
  const unlabelled = element("span", "", "static");
  page.append(unlabelled);

  // Two minutes later the labels read the new age, with no re-render; a node without data-ts is left alone.
  now += 2 * 60_000;
  app.refreshAgeLabels();
  expect(responseTime.textContent).toBe("5m ago");
  expect(activity.textContent).toBe("6m ago");
  expect(timeline.textContent).toBe("2m ago");
  expect(unlabelled.textContent).toBe("static");
  // The refresh is wired to a 30 second timer at startup.
  expect(script).toContain("window.setInterval(refreshAgeLabels, 30000);");
});

test("a failed mark-read shows a notice, never throws, and still refreshes the unread state", async () => {
  const source = slice("  function replyNotice(", "  function replyApiPath(") + slice("  async function markSeen(key) {", "  const timelineTargets");
  const key = "host|claude|s1";
  const state = { sessions: [{ key }], replyNotices: new Map<string, string>() };
  const status = element("span", "mark-all-status");
  status.hidden = true;
  const elements: Record<string, Fake> = { "#mark-all-status": status };
  const consoleState = { selectedKey: null as string | null, selectionVersion: 1 };
  const calls = { loads: 0, patched: [] as string[], reads: [] as string[], urls: [] as string[] };
  let respond: () => Promise<Fake> = async () => ({ ok: true, status: 200 });
  const app = run({
    state, responseKey: (session: Fake) => session.key, patchSessionCard: (session: Fake) => calls.patched.push(session.key),
    postJson: (url: string) => { calls.urls.push(url); return respond(); }, loadSessions: async () => { calls.loads++; },
    stopPendingUnreadResume: () => {}, fetchReadPosition: (readKey: string) => calls.reads.push(readKey), consoleState,
    $: (selector: string) => elements[selector] ?? null,
  }, `${source} return { markSeen, markAll };`);
  const serverError = async (): Promise<Fake> => ({ ok: false, status: 500 });
  const networkError = async (): Promise<Fake> => { throw new TypeError("Failed to fetch"); };
  const sessionNotice = "Could not mark this session read. Try again.";
  const allNotice = "Could not mark all read. Try again.";

  // Mark session read: a 500 and a rejected fetch both leave a notice on the session and still reload the sessions.
  respond = serverError;
  await expect(app.markSeen(key)).resolves.toBeUndefined();
  expect(state.replyNotices.get(key)).toBe(sessionNotice);
  expect(calls.patched).toEqual([key]);
  expect(calls.loads).toBe(1);
  respond = networkError;
  await expect(app.markSeen(key)).resolves.toBeUndefined();
  expect(state.replyNotices.get(key)).toBe(sessionNotice);
  expect(calls.loads).toBe(2);
  // A later success clears that notice.
  respond = async () => ({ ok: true, status: 200 });
  await app.markSeen(key);
  expect(state.replyNotices.has(key)).toBe(false);
  expect(calls.loads).toBe(3);
  // A success leaves another action's notice (here a failed reply) in place.
  state.replyNotices.set(key, "Could not send this reply.");
  await app.markSeen(key);
  expect(state.replyNotices.get(key)).toBe("Could not send this reply.");
  state.replyNotices.delete(key);
  // The displayed session's read position is re-read after the attempt, failed or not.
  consoleState.selectedKey = key;
  respond = serverError;
  await app.markSeen(key);
  expect(calls.reads).toEqual([key]);
  consoleState.selectedKey = null;

  // Mark all read: the status beside the button shows the failure, and clears on the next success.
  respond = serverError;
  await expect(app.markAll()).resolves.toBeUndefined();
  expect(status.hidden).toBe(false);
  expect(status.textContent).toBe(allNotice);
  expect(calls.loads).toBe(6);
  respond = networkError;
  await expect(app.markAll()).resolves.toBeUndefined();
  expect(status.textContent).toBe(allNotice);
  expect(calls.loads).toBe(7);
  respond = async () => ({ ok: true, status: 200 });
  await app.markAll();
  expect(status.hidden).toBe(true);
  expect(status.textContent).toBe("");
  expect(calls.loads).toBe(8);
  const seen = `/api/sessions/${encodeURIComponent(key)}/seen`;
  expect(calls.urls).toEqual([seen, seen, seen, seen, seen, "/api/seen-all", "/api/seen-all", "/api/seen-all"]);
});

test("renderConsoleDetail restores the reply editor's size and scroll when a goal textarea comes first", () => {
  const source = slice("  function focusSnapshot(", "  async function cancelReply(") + slice("  function renderConsoleDetail(", "  function renderConsoleHistory() {");
  const key = "host|claude|s1";
  // A card as renderCard builds it: the goal section (with its textarea) comes before the reply composer.
  const buildCard = (goalHeight: string, goalScroll: number, composerHeight: string, composerScroll: number, withGoal = true): Fake => {
    const card = element("article", "session-card");
    card.dataset.key = key;
    const goal = element("textarea", "autopilot-goal-text");
    goal.style.height = goalHeight; goal.scrollTop = goalScroll;
    if (withGoal) { const section = element("details", "session-autopilot"); section.append(goal); card.append(section); }
    const controls = element("section", "reply-controls");
    const composer = element("textarea", "reply-input");
    composer.dataset.replyFocus = "input"; composer.dataset.sessionKey = key;
    composer.style.height = composerHeight; composer.scrollTop = composerScroll;
    controls.append(composer);
    card.append(controls);
    return { card, goal, composer };
  };
  const root = element("div"), pane = element("div");
  const $ = (selector: string): Fake => selector === "#console-detail" ? root : selector === ".console-pane" ? pane : null;
  let fresh = buildCard("", 0, "", 0);
  const app = run({
    document: { activeElement: null }, CSS: { escape: (value: string) => value }, $, responseKey: (session: Fake) => session.key,
    renderCard: () => fresh.card, historicalResponseBanner: () => element("p"), consoleState: { historicalTarget: null },
    window: { scrollY: 0, scrollTo() {}, scrollBy() {}, innerHeight: 800 }, getComputedStyle: () => ({ overflowY: "auto" }),
  }, `${source} return { renderConsoleDetail };`);

  // The old card has a goal textarea (40px, scrolled 5) before a composer (300px, scrolled 120). The rebuilt card starts unsized.
  const old = buildCard("40px", 5, "300px", 120);
  root.replaceChildren(old.card);
  fresh = buildCard("", 0, "", 0);
  app.renderConsoleDetail({ key }, { key }, false, false);
  expect(fresh.composer.style.height).toBe("300px");
  expect(fresh.composer.scrollTop).toBe(120);
  // The goal textarea keeps its own size and scroll; the composer's size is not applied to it.
  expect(fresh.goal.style.height).toBe("40px");
  expect(fresh.goal.scrollTop).toBe(5);

  // A card without the goal section still restores the composer.
  root.replaceChildren(buildCard("", 0, "180px", 33, false).card);
  fresh = buildCard("", 0, "", 0, false);
  app.renderConsoleDetail({ key }, { key }, false, false);
  expect(fresh.composer.style.height).toBe("180px");
  expect(fresh.composer.scrollTop).toBe(33);
});

test("postJson gives a send a 15 second deadline, lets a long call opt out, and reports a silent hub as an unknown outcome", async () => {
  const source = slice("  const postJson =", "  // One-pixel grid tracks");
  const requests: Fake[] = [];
  const deadlines: number[] = [];
  const signal = { label: "deadline" };
  const app = run({
    fetch: async (_url: string, init: Fake) => { requests.push(init); return { ok: true, status: 200 }; },
    AbortSignal: { timeout: (ms: number) => { deadlines.push(ms); return signal; } },
  }, `${source} return postJson;`);
  await app("/api/a", { x: 1 });
  expect(deadlines).toEqual([15_000]);
  expect(requests.at(-1)?.signal).toBe(signal);
  await app("/api/autopilot/brief", {}, null);
  expect(deadlines).toEqual([15_000]);
  expect(requests.at(-1)?.signal).toBeUndefined();
  await app("/api/b", {}, 5_000);
  expect(deadlines).toEqual([15_000, 5_000]);
  // The autopilot brief runs a judge call of up to minutes, so its caller opts out of the deadline.
  expect(script).toContain("postJson('/api/autopilot/brief',{}, null)");

  // A hub that never answers: the real AbortSignal rejects at the deadline, and the caller gets an unknown-outcome error.
  const silent = run({
    fetch: (_url: string, init: Fake) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason))),
    AbortSignal,
  }, `${source} return postJson;`);
  const timedOut = await silent("/api/reply", {}, 20).then(() => null, (error: Fake) => error);
  expect(timedOut?.name).toBe("TimeoutError");
  expect(timedOut?.message).toBe("The hub did not answer in time. The change may have been applied; check before trying again.");

  // Any other failure reaches the caller unchanged.
  const offline = run({ fetch: async () => { throw new TypeError("Failed to fetch"); }, AbortSignal }, `${source} return postJson;`);
  const networkError = await offline("/api/reply").then(() => null, (error: Fake) => error);
  expect(networkError?.name).toBe("TypeError");
});

const TIMEOUT_REPLY = "The hub did not answer in time. The reply may have been sent; check the session before sending again.";
const TIMEOUT_CANCEL = "The hub did not answer in time. The cancel may not have gone through, and the reply may have been sent; check the session before sending again.";
const TIMEOUT_SELECTIVE = "The hub did not answer in time. Acceptance unknown: the reply may have been sent. No retry was made. Check this session before submitting again.";
const TIMEOUT_QUESTION = "The hub did not answer in time. The answer may have been sent; check the session before answering again.";
const TIMEOUT_APPROVAL = "The hub did not answer in time. The decision may have been recorded; check the session before deciding again.";
const timeoutError = (): Error => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });

test("a reply send that times out says the outcome is unknown, never failed, and keeps the draft", async () => {
  const source = slice("  async function submitReply(", "  async function submitQuestion(");
  const key = "host|claude|s1";
  const state = { sessions: [{ key, status: "your_turn", harness: "claude" }], replyPending: new Set<string>(), replyNotices: new Map<string, string>(), drafts: new Map([[key, "hello"]]), picks: new Map() };
  const calls = { saved: [] as string[], refreshed: 0 };
  let respond: () => Promise<Fake> = async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  const app = run({
    state, responseKey: (session: Fake) => session.key, statusOf: (session: Fake) => session.status,
    byId: (object: Fake, camel: string, snake = camel) => object?.[camel] ?? object?.[snake],
    messageCapability: () => ({ allowed: true }), actionCapability: () => ({ allowed: true }), replyDialogCopy: () => "",
    replyNotice: (replyKey: string, message: string) => state.replyNotices.set(replyKey, message),
    loadSessions: async () => true, replyApiPath: (replyKey: string, suffix = "/reply") => `/api/sessions/${replyKey}${suffix}`,
    postJson: () => respond(), saveDraft: (draftKey: string, text: string) => calls.saved.push(`${draftKey}=${text}`),
    refreshReplyList: async () => { calls.refreshed++; }, patchSessionCard: () => {}, renderSessions: () => {}, stopAllReplyRefreshes: () => {},
  }, `${source} return { submitReply };`);

  // No answer in time: the hub may have queued the reply, so the notice says so and the draft is not cleared.
  respond = async () => { throw timeoutError(); };
  await app.submitReply(key, "hello");
  expect(state.replyNotices.get(key)).toBe(TIMEOUT_REPLY);
  expect(state.replyPending.has(key)).toBe(false);
  expect(calls.saved).toEqual([]);
  expect(calls.refreshed).toBe(0);

  // A 200 whose body never arrives is not a confirmed send either.
  respond = async () => ({ ok: true, status: 200, json: async () => { throw timeoutError(); } });
  await app.submitReply(key, "hello");
  expect(state.replyNotices.get(key)).toBe(TIMEOUT_REPLY);
  expect(calls.saved).toEqual([]);
  expect(calls.refreshed).toBe(0);

  // Other network failures keep the existing failure wording.
  respond = async () => { throw new TypeError("Failed to fetch"); };
  await app.submitReply(key, "hello");
  expect(state.replyNotices.get(key)).toBe("Could not send this reply.");

  // A confirmed send clears the draft and refreshes the list.
  respond = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, replyId: 4 }) });
  await app.submitReply(key, "hello");
  expect(state.replyNotices.has(key)).toBe(false);
  expect(calls.saved).toEqual([`${key}=`]);
  expect(calls.refreshed).toBe(1);
});

test("a cancel that times out says the outcome is unknown, and a refused cancel keeps the existing wording", async () => {
  const source = slice("  async function cancelReply(", "  function persistDraftRecovery()");
  const key = "host|claude|s1";
  const state = { sessions: [{ key }], cancelPending: new Set<string>(), replyNotices: new Map<string, string>() };
  let respond: () => Promise<Fake> = async () => ({ ok: true, status: 200 });
  let refreshed = 0;
  const app = run({
    state, responseKey: (session: Fake) => session.key, patchSessionCard: () => {}, replyApiPath: (replyKey: string) => `/api/sessions/${replyKey}/cancel`,
    postJson: () => respond(), replyNotice: (replyKey: string, message: string) => state.replyNotices.set(replyKey, message),
    refreshReplyList: async () => { refreshed++; },
  }, `${source} return { cancelReply };`);

  respond = async () => { throw timeoutError(); };
  await app.cancelReply(key, 9);
  expect(state.replyNotices.get(key)).toBe(TIMEOUT_CANCEL);
  expect(state.cancelPending.size).toBe(0);
  expect(refreshed).toBe(0);

  respond = async () => ({ ok: false, status: 409 });
  await app.cancelReply(key, 9);
  expect(state.replyNotices.get(key)).toBe("Could not cancel this reply.");
});

test("a selective send that times out is recorded as an unknown outcome, not a rejection", async () => {
  const source = slice("  async function confirmSelectiveSend() {", "  function outputSearchFilterParams() {");
  const key = "host|claude|s1";
  const snapshot = { identity: "host · s1", turn: 3, capability: { allowed: true, status: "supported", reason: "" } };
  const target = { snapshot, replyId: null, receipt: null, outcome: "", message: "" };
  const selectiveSendState = { phase: "preview", targets: new Map([[key, target]]), text: "hello", submitted: 0 };
  const state = { sessions: [{ key }], repliesEnabled: true, replyStates: new Map() };
  let respond: () => Promise<Fake> = async () => ({ ok: true, status: 200 });
  const app = run({
    selectiveSendState, state, responseKey: (session: Fake) => session.key, renderSelectiveSend: () => {}, selectiveSnapshot: () => snapshot,
    refreshReplyList: async () => {}, postJson: () => respond(),
  }, `${source} return { confirmSelectiveSend };`);

  respond = async () => { throw timeoutError(); };
  await app.confirmSelectiveSend();
  expect(target.outcome).toBe("unknown");
  expect(target.message).toBe(TIMEOUT_SELECTIVE);
  expect(selectiveSendState.phase).toBe("complete");
});

test("a question answer or approval decision that times out says the outcome is unknown", async () => {
  const key = "host|claude|s1";
  const question = { id: "q1" };
  const approval = { id: "a".repeat(43), inputHash: "f".repeat(64) };
  const state = { sessions: [{ key, status: "needs_input", harness: "claude", pendingQuestion: question, approvals: [approval] }], replyPending: new Set<string>(), replyNotices: new Map<string, string>(), picks: new Map() };
  const shared = {
    state, responseKey: (session: Fake) => session.key, statusOf: (session: Fake) => session.status, byId: (object: Fake, camel: string, snake = camel) => object?.[camel] ?? object?.[snake],
    replyDialogCopy: () => "", loadSessions: async () => true, patchSessionCard: () => {}, renderSessions: () => {}, stopAllReplyRefreshes: () => {},
    replyNotice: (replyKey: string, message: string) => state.replyNotices.set(replyKey, message), questionPicks: new Map(),
  };
  const answer = run({ ...shared, postJson: async () => { throw timeoutError(); } }, `${slice("  async function submitQuestion(", "  async function releaseQuestionToTerminal(")} return { submitQuestion };`);
  await answer.submitQuestion(key, "q1", []);
  expect(state.replyNotices.get(key)).toBe(TIMEOUT_QUESTION);
  expect(state.replyPending.has(key)).toBe(false);

  const decide = run({ ...shared, postJson: async () => { throw timeoutError(); } }, `${slice("  async function decideApproval(", "  async function releaseQuestionToTerminal(")} return { decideApproval };`);
  await decide.decideApproval(key, approval, "allow");
  expect(state.replyNotices.get(key)).toBe(TIMEOUT_APPROVAL);
  expect(state.replyPending.has(key)).toBe(false);
});

test("a resync after a reconnect shows Live and reloads the unread position only once the session list loads, and retries a failed one with a capped backoff", async () => {
  const source = slice("  let streamEpoch = 0;", "  function connect() {");
  const states: Array<[string, boolean]> = [];
  const timers: Array<{ run: () => void; delay: number }> = [];
  const reads: string[] = [];
  let listOk = false, loads = 0;
  const app = run({
    setConnection: (text: string, ok: boolean) => states.push([text, ok]),
    refreshReplyAvailability: async () => {},
    loadSessions: async () => { loads++; if (!listOk) throw new Error("sessions 502"); return true; },
    consoleState: { selectedKey: "host|claude|s1", selectionVersion: 1 },
    fetchReadPosition: (key: string) => reads.push(key),
    setTimeout: (callback: () => void, delay: number) => { timers.push({ run: callback, delay }); return timers.length; },
  }, `${source} return { resyncSessions, bumpEpoch: () => ++streamEpoch };`);
  const settle = () => new Promise(resolve => setImmediate(resolve));

  // The first resync fails: the indicator says the data may be stale, and a retry is scheduled after 1 s.
  app.resyncSessions(app.bumpEpoch());
  await settle();
  expect(states).toEqual([["Resyncing", false], ["Data may be stale · retrying", false]]);
  expect(timers.map(timer => timer.delay)).toEqual([1_000]);
  // A failed attempt leaves the unread position to the retry.
  expect(reads).toEqual([]);

  // Each further failure doubles the wait, up to 30 s.
  for (let attempt = 0; attempt < 6; attempt++) { timers.at(-1)?.run(); await settle(); }
  expect(timers.map(timer => timer.delay)).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]);
  expect(states.every(([text, ok]) => ok === false)).toBe(true);
  expect(reads).toEqual([]);

  // The next attempt succeeds: Live is shown only now.
  listOk = true;
  timers.at(-1)?.run(); await settle();
  expect(states.at(-1)).toEqual(["Live", true]);
  expect(states.filter(([text]) => text === "Live")).toHaveLength(1);
  expect(loads).toBe(8);
  // The unread position is reloaded once, after the list loads.
  expect(reads).toEqual(["host|claude|s1"]);

  // A stream that has moved on (an error or a newer open) ends the old resync: its retry does nothing.
  listOk = false;
  const stale = app.bumpEpoch();
  app.resyncSessions(stale);
  await settle();
  const before = states.length, timersBefore = timers.length;
  app.bumpEpoch();
  timers.at(-1)?.run(); await settle();
  expect(states.length).toBe(before);
  expect(timers.length).toBe(timersBefore);
  // A resync whose list loads after its stream has moved on neither shows Live nor reloads the unread position.
  listOk = true;
  const superseded = app.bumpEpoch();
  app.resyncSessions(superseded);
  app.bumpEpoch();
  const statesBefore = states.length;
  await settle();
  expect(states.slice(statesBefore)).toEqual([]);
  expect(reads).toEqual(["host|claude|s1"]);
  // The stream's open and error handlers drive this: an open starts a resync, an error moves the epoch on.
  expect(script).toContain("source.onopen=()=>{ resyncSessions(++streamEpoch);");
  expect(script).toContain("source.onerror=()=>{ streamEpoch++;");
});

test("a draft is dropped when its goal changes or ends, and kept while the goal stays the same", async () => {
  const source = slice("  const autopilotDelayOptions", "  async function refreshAutopilotDecisions(");
  const key = "host|claude|s1";
  const goal = (id: number, status = "active") => ({ id, status, goalText: `Saved goal ${id}`, stopCondition: "saved stop", delayMin: 5, maxTurns: 10, turnsUsed: 1, expiresAt: Date.now() + 3 * 3_600_000 });
  const session = { featureEnabled: true, goal: goal(7), goals: [], decisions: [] };
  const autopilotUi = { settings: { flagEnabled: true, masterEnabled: true, delayMin: 0 }, sessions: new Map([[key, session]]), loading: new Set(), decisions: [], metrics: null, drafts: new Map<string, Record<string, unknown>>() };
  const app = run({ autopilotUi, state: { expanded: new Set<string>(), sessions: [] }, el, postJson: async () => ({ ok: true, json: async () => ({}) }),
    refreshAutopilot: async () => {}, renderSessions: () => {}, fetch: async () => ({ ok: true, json: async () => session }), window: { alert() {} } },
  `${source} return { autopilotGoalControls };`);
  const typeInto = async (node: Fake, value: string): Promise<void> => { node.value = value; await node.dispatch("input"); };
  const goalText = (section: Fake): string => fieldByClass(section, "autopilot-goal-text").value;
  const setGoal = (next: Fake): void => { session.goal = next; autopilotUi.sessions.set(key, { ...session }); };

  // Typed for goal 7: the same goal keeps the draft through a re-render.
  await typeInto(fieldByClass(app.autopilotGoalControls(session, key), "autopilot-goal-text"), "Draft for 7");
  expect(goalText(app.autopilotGoalControls(session, key))).toBe("Draft for 7");

  // Another client replaces goal 7 with goal 8: the old draft is not shown in the new goal's editor.
  setGoal(goal(8));
  expect(goalText(app.autopilotGoalControls(session, key))).toBe("Saved goal 8");
  expect(autopilotUi.drafts.has(key)).toBe(false);

  // Typed for goal 8, then goal 8 is done: the draft goes with the ended goal.
  await typeInto(fieldByClass(app.autopilotGoalControls(session, key), "autopilot-goal-text"), "Draft for 8");
  setGoal(goal(8, "done"));
  expect(goalText(app.autopilotGoalControls(session, key))).toBe("Saved goal 8");
  expect(autopilotUi.drafts.has(key)).toBe(false);

  // Typed with no goal, then a goal is started elsewhere: the draft was for a new goal, so it is dropped.
  setGoal(null);
  await typeInto(fieldByClass(app.autopilotGoalControls(session, key), "autopilot-goal-text"), "Draft with no goal");
  setGoal(goal(9));
  expect(goalText(app.autopilotGoalControls(session, key))).toBe("Saved goal 9");
  expect(autopilotUi.drafts.has(key)).toBe(false);
});

test("an age cell's title follows its relative label on refresh, and an absolute time title is left alone", () => {
  const source = slice("  function relative(ts) {", "  function nameOf(");
  let now = 1_700_000_000_000;
  class ClockDate extends Date { static override now(): number { return now; } }
  const page = element("main");
  const document = { querySelectorAll: (selector: string): Fake[] => selectAll(page, selector) };
  const app = run({ Date: ClockDate, document, state: {} }, `${source} return { refreshAgeLabels, ageLabel };`);

  const cell = element("td", "age");
  cell.textContent = "3m ago"; cell.title = "3m ago"; cell.dataset.ts = String(now - 3 * 60_000);
  const absolute = element("time", "timeline-time");
  absolute.textContent = "3m ago"; absolute.title = "Tue 12/16/2026, 5:48 PM"; absolute.dataset.ts = String(now - 3 * 60_000);
  page.append(cell, absolute);

  now += 2 * 60_000;
  app.refreshAgeLabels();
  expect(cell.textContent).toBe("5m ago");
  expect(cell.title).toBe("5m ago");
  expect(absolute.textContent).toBe("5m ago");
  expect(absolute.title).toBe("Tue 12/16/2026, 5:48 PM");
});
