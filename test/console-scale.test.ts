import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Each test runs real functions sliced out of public/app.js (as test/app-load.test.ts does) against small fakes.
// A change that puts work over the whole session list, the whole Feed, or the whole timeline back on a per-row,
// per-settle or per-event path fails here.
const script = readFileSync(join(import.meta.dir, "../public/app.js"), "utf8");
function slice(from: string, to: string): string {
  const start = script.indexOf(from), end = script.indexOf(to, start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}
// Builds the sliced source with named dependencies, so each call passes exactly the fakes it reads.
function load(body: string, deps: Record<string, unknown>): any {
  const names = Object.keys(deps);
  return new Function(...names, body)(...names.map(name => deps[name]));
}
const noop = () => {};
const N = 3000;
type Session = { key: string; title: string; status: string; responses: Array<{ id: number | string }> };
const sessionAt = (i: number): Session => ({ key: `host|claude|s${i}`, title: `Session ${i}`, status: "working", responses: [{ id: i }] });
const byId = (o: any, camel: string, snake = camel) => o?.[camel] ?? o?.[snake];
const nameOf = (s: Session) => s.title;
function fakeButton() {
  const attrs = new Map<string, string>();
  return { textContent: "", disabled: false, attrs, setAttribute: (name: string, value: string) => { attrs.set(name, value); } };
}

test("refreshing console pin buttons looks rows up by key, not by a search of every session", () => {
  const sessions = Array.from({ length: N }, (_, i) => sessionAt(i));
  const rowButtons = sessions.map(() => fakeButton());
  const rows = sessions.map((session, i) => ({
    dataset: { key: session.key }, querySelector: (selector: string) => selector === ".console-row-pin" ? rowButtons[i] : null,
  }));
  const selectedButton = fakeButton();
  const page: Record<string, unknown> = { "#console-pin-selected": selectedButton, "#console-rows": { querySelectorAll: () => rows } };
  let keyCalls = 0;
  const update = load(`${slice("  function updateConsolePinButtons() {", "  function historicalResponseBanner(")} return updateConsolePinButtons;`, {
    consoleState: { selectedKey: sessions[N - 1].key, pinInventoryLoading: false, allSessions: null, pinInventoryError: "" },
    consolePreferences: { writing: false, pins: [sessions[1500].key] },
    state: { sessions },
    $: (selector: string) => page[selector],
    responseKey: (session: Session) => { keyCalls++; return session.key; },
    nameOf,
  }) as () => void;
  update();
  // One key per session builds the map and one per row reads it. The old find-per-row made this about N²/2.
  expect(keyCalls).toBeLessThanOrEqual(2 * N + 10);
  // The labels still name the right session, and the pinned row reads Unpin.
  expect(rowButtons[N - 1].attrs.get("aria-label")).toBe(`Pin Session ${N - 1}; session key ${sessions[N - 1].key}`);
  expect(rowButtons[1500].textContent).toBe("Unpin");
  expect(rowButtons[1499].textContent).toBe("Pin");
  expect(selectedButton.attrs.get("aria-label")).toBe(`Pin selected session Session ${N - 1}; session key ${sessions[N - 1].key}`);
});

test("loading sessions finds each row's previous session by key once, and still reports new responses", async () => {
  const previous = Array.from({ length: N }, (_, i) => sessionAt(i));
  const fresh = previous.map((session, i) => ({
    ...session, title: `Renamed ${i}`, responses: i === N - 1 ? [...session.responses, { id: "new" }] : session.responses,
  }));
  const state = { sessions: previous, priorStatus: new Map(previous.map(session => [session.key, "working"] as [string, string])), repliesEnabled: false };
  const notified: string[][] = [];
  let keyCalls = 0;
  const fetchAll = async () => ({ ok: true, json: async () => fresh });
  const fields = { checked: false, value: "" };
  const refresh = load(`${slice("  let sessionFetchVersion = 0;", "  async function markSeen(")} return loadSessions;`, {
    state,
    consoleState: { inventorySelection: "", selectedKey: "", allSessions: null, pinInventoryError: "", historicalTarget: null, reading: new Map() },
    $: () => fields,
    fetch: fetchAll,
    responseKey: (session: Session) => { keyCalls++; return session.key; },
    recordCapabilityReceipt: noop,
    statusOf: (session: Session) => session.status,
    notificationPreference: (which: string) => which === "response",
    notify: (title: string, body: string) => { notified.push([title, body]); },
    nameOf,
    responsesOf: (session: Session) => byId(session, "responses") ?? [],
    byId,
    prunePicks: noop, refreshSessionFilters: noop, renderSessions: noop, renderPinnedSessions: noop,
    syncIdeaSessions: noop, refreshVisibleReplyLists: noop, historicalReading: noop, startHistoricalResponse: noop,
    dormantWanted: () => false,
  }) as () => Promise<boolean>;
  expect(await refresh()).toBe(true);
  // Keys: one per session when the previous list is keyed, one per row when it is read. The old find-per-row made this about N²/2.
  expect(keyCalls).toBeLessThanOrEqual(2 * N + 10);
  expect(state.sessions.length).toBe(N);
  expect(state.sessions[N - 1].title).toBe(`Renamed ${N - 1}`);
  // Only the session that gained a response is reported.
  expect(notified).toEqual([["Renamed 2999", "New response"]]);
});

test("a settled autopilot goal patches its own session card and never redraws the whole Feed", async () => {
  const sessions = Array.from({ length: N }, (_, i) => sessionAt(i));
  const patched: Array<[Session, Session]> = [];
  const autopilotUi = { settings: null, sessions: new Map<string, unknown>(), loading: new Set<string>() };
  let renders = 0, fetchOk = true;
  const loadGoal = load(`${slice("  async function loadAutopilotSession(key) {", "  function autopilotGoalControls(")} return loadAutopilotSession;`, {
    autopilotUi,
    state: { sessions },
    responseKey: (session: Session) => session.key,
    fetch: async () => fetchOk ? { ok: true, json: async () => ({ goal: null }) } : { ok: false },
    patchSessionCard: (dto: Session, prior: Session) => { patched.push([dto, prior]); },
    renderSessions: () => { renders++; },
  }) as (key: string) => Promise<void>;

  await loadGoal(sessions[7].key);
  expect(patched).toEqual([[sessions[7], sessions[7]]]);
  expect(renders).toBe(0);
  // A key the Feed does not hold patches nothing.
  await loadGoal("host|claude|gone");
  expect(patched.length).toBe(1);
  expect(renders).toBe(0);
  // A failed goal fetch still patches its own card, which is marked unavailable.
  fetchOk = false;
  await loadGoal(sessions[8].key);
  expect(patched.length).toBe(2);
  expect(patched[1][0]).toBe(sessions[8]);
  expect(autopilotUi.sessions.get(sessions[8].key)).toMatchObject({ unavailable: true });
  expect(renders).toBe(0);
  // N goals settling: N single-card patches and no page-wide redraw. The old code redrew the Feed N times.
  fetchOk = true;
  await Promise.all(sessions.map(session => loadGoal(session.key)));
  expect(patched.length).toBe(N + 2);
  expect(new Set(patched.slice(2).map(([dto]) => dto.key)).size).toBe(N);
  expect(renders).toBe(0);
});

// Stand-in element: children, parent links and remove() are all the timeline lists use.
function fakeNode(): any {
  const node: any = {
    children: [] as any[], dataset: {} as Record<string, string>, parent: null as any,
    textContent: "", hidden: false, value: "", checked: false, title: "", type: "", dateTime: "",
    get childElementCount() { return node.children.length; },
    addEventListener: noop, setAttribute: noop,
    append(...items: any[]) { for (const item of items) adopt(node, item, node.children.length); },
    prepend(...items: any[]) { items.forEach((item, i) => adopt(node, item, i)); },
    replaceChildren(...items: any[]) { for (const child of node.children) child.parent = null; node.children = []; node.append(...items); },
    remove() { if (node.parent) { node.parent.children.splice(node.parent.children.indexOf(node), 1); node.parent = null; } },
  };
  return node;
}
function adopt(parent: any, child: any, index: number) {
  if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1);
  child.parent = parent;
  parent.children.splice(index, 0, child);
}
const tsOf = (id: number) => 100_000 - id;
const rowAt = (id: number) => ({ id, ts: tsOf(id), sessionKey: "host|claude|s1", displayName: "Session 1" });
const freshPrepend = (...ids: number[]) => ({ key: "host|claude|s1", responses: ids.map(id => ({ id, ts: tsOf(id) })) });
const idsOf = (list: any): string[] => list.children.map((item: any) => item.dataset.responseId);

function timelineHarness() {
  const nodes = new Map<string, any>();
  const $ = (selector: string) => {
    if (!nodes.has(selector)) nodes.set(selector, fakeNode());
    return nodes.get(selector);
  };
  const timelineNode = fakeNode();
  const state: any = { timeline: [], before: null, timelineDone: false, timelineLoading: false, view: "console" };
  const urls: string[] = [];
  let served: unknown[] = [];
  const api = load(`${slice("  const timelineTargets = () => [", "  // Ideas inbox:")} return { renderTimeline, prependTimelineResponses, loadTimeline };`, {
    state, timelineNode, $, byId,
    responsesOf: (dto: any) => byId(dto, "lastResponses", "responses") ?? [],
    responseKey: (dto: any) => dto.key ?? "",
    nameOf: (dto: any) => dto.displayName ?? "Session",
    relative: () => "now",
    ageLabel: (tag: string, _cls?: string, _ts?: number) => Object.assign(fakeNode(), { tag, textContent: "now" }),
    harnessShortLabel: () => "Claude",
    responseBlock: () => fakeNode(),
    refreshProjectFilter: noop,
    el: (tag: string, _cls?: string, text?: string) => Object.assign(fakeNode(), { tag, textContent: text ?? "" }),
    fetch: async (url: string) => { urls.push(url); return { ok: true, json: async () => served }; },
    window: { scrollY: 0, scrollTo: noop },
  });
  return {
    ...api, state, urls, $,
    lists: () => [timelineNode, $("#console-timeline"), $("#console-pane-timeline-list")],
    setServed: (rows: unknown[]) => { served = rows; },
  } as {
    renderTimeline: (append?: boolean) => void;
    prependTimelineResponses: (dto: unknown, previous: unknown) => void;
    loadTimeline: (append?: boolean, preserveLoadedPages?: boolean) => Promise<void>;
    state: any; urls: string[]; $: (selector: string) => any; lists: () => any[]; setServed: (rows: unknown[]) => void;
  };
}
// Loads ids 1..count as a finished timeline, newest first, as the lists show it.
function loadedTimeline(count: number) {
  const h = timelineHarness();
  h.state.timeline = Array.from({ length: count }, (_, i) => rowAt(i + 1));
  h.state.timelineDone = true;
  h.state.before = String(tsOf(count));
  h.renderTimeline(false);
  return h;
}

test("a prepend under the timeline cap leaves the cursor and Load more state as they were", () => {
  const h = loadedTimeline(100);
  h.prependTimelineResponses(freshPrepend(-1), null);
  expect(h.state.timeline.length).toBe(101);
  expect(h.state.before).toBe(String(tsOf(100)));
  expect(h.state.timelineDone).toBe(true);
  for (const list of h.lists()) expect(list.children.length).toBe(101);
});

test("a prepend past the timeline cap trims the oldest rows from memory and every list, and moves the cursor", () => {
  const h = loadedTimeline(500);
  h.prependTimelineResponses(freshPrepend(-2, -1), null);
  expect(h.state.timeline.length).toBe(500);
  expect(h.state.timeline[0].id).toBe(-2);
  expect(h.state.timeline[499].id).toBe(498);
  for (const list of h.lists()) {
    expect(list.children.length).toBe(500);
    expect(idsOf(list).filter(id => id === "499" || id === "500")).toEqual([]);
  }
  // Load more fetches from the new last row, and is offered again.
  expect(h.state.before).toBe(String(tsOf(498)));
  expect(h.state.timelineDone).toBe(false);
  expect(h.$("#timeline-more").hidden).toBe(false);
});

test("merging a reloaded first page keeps the timeline at the cap", async () => {
  const h = loadedTimeline(500);
  h.setServed(Array.from({ length: 100 }, (_, i) => rowAt(i - 99)));
  await h.loadTimeline(false, true);
  expect(h.state.timeline.length).toBe(500);
  expect(h.state.timeline[0].id).toBe(-99);
  expect(h.state.timeline[499].id).toBe(400);
  expect(h.state.before).toBe(String(tsOf(400)));
  expect(h.state.timelineDone).toBe(false);
  for (const list of h.lists()) {
    expect(list.children.length).toBe(500);
    expect(idsOf(list).filter(id => Number(id) > 400)).toEqual([]);
  }
});

test("Load more fetches from the trimmed cursor and appends without trimming, so it can pass the cap", async () => {
  const h = loadedTimeline(500);
  h.prependTimelineResponses(freshPrepend(-2, -1), null);
  h.setServed([rowAt(499), rowAt(500)]);
  await h.loadTimeline(true);
  expect(new URL(h.urls[h.urls.length - 1], "http://local").searchParams.get("before")).toBe(String(tsOf(498)));
  expect(h.state.timeline.slice(-2).map((row: any) => row.id)).toEqual([499, 500]);
  expect(h.state.timeline.length).toBe(502);
  expect(h.state.timelineDone).toBe(true);
});
