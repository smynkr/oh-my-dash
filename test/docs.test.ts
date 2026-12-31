import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createDashServer } from "../src/server.ts";
import { PUBLIC_META_PATHS } from "../scripts/export-public.ts";

// Keeps the public documents true: setting names, flags, routes, response shapes and links.
const root = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const readme = read("README.md");
const runbook = read("docs/runbook.md");
const skill = read("skills/dash/SKILL.md");
const docs = [readme, runbook, skill];

const SHIPPED_DIRS = ["src", "scripts", "omp-extension", "agy-plugin", "launchd", "public"];
function filesUnder(dir: string): string[] {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}
const shippedFiles = [...SHIPPED_DIRS.flatMap(filesUnder), "package.json"];

// A template placeholder such as __DASH_PUBLIC_HOST__ is replaced when the template is rendered. It is not a name the code
// reads; the template also sets the variable itself as a literal key, and that key is what the test counts.
const PLACEHOLDER = /__[A-Z0-9_]+__/g;
const shippedCode = shippedFiles.map(file => read(file).replace(PLACEHOLDER, " ")).join("\n");
const NAME = /(?<![A-Za-z0-9])DASH_[A-Z0-9]+(?:_[A-Z0-9]+)*/g;
const namesIn = (content: string) => new Set([...content.matchAll(NAME)].map(match => match[0]));
const codeNames = namesIn(shippedCode);
const mentions = (content: string, name: string) => new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(content);

/** Names that shipped code reads and the documents leave out on purpose. Each must still exist in code and must not be documented. */
const INTERNAL: Record<string, string> = {
  DASH_TELEGRAM_API_BASE: "test seam that points src/telegram.ts at a fake Telegram API; not an operator setting",
};

describe("setting names", () => {
  test("each DASH_ name that shipped code reads is documented in the README or runbook, unless it is internal", () => {
    const documented = new Set([...namesIn(readme), ...namesIn(runbook)]);
    const missing = [...codeNames].filter(name => !documented.has(name) && !Object.hasOwn(INTERNAL, name)).sort();
    expect(missing).toEqual([]);
  });

  test("each internal setting still exists in code and is not documented", () => {
    for (const name of Object.keys(INTERNAL)) {
      expect(codeNames.has(name)).toBe(true);
      expect(mentions(readme, name) || mentions(runbook, name)).toBe(false);
    }
  });

  test("each template placeholder has a literal key of the same name in its own file", () => {
    for (const file of shippedFiles) {
      const content = read(file);
      for (const match of content.matchAll(/__(DASH_[A-Z0-9_]+?)__/g)) {
        expect(content).toContain(`<key>${match[1]}</key>`);
      }
    }
  });

  test("each DASH_ name in the README, runbook or skill exists in shipped code", () => {
    const unknown = [...new Set(docs.flatMap(doc => [...namesIn(doc)]))].filter(name => !codeNames.has(name)).sort();
    expect(unknown).toEqual([]);
  });

  test("each on/off flag in the runbook settings table is named in the README, except owner attestations", () => {
    const flags = [...runbook.matchAll(/^\| `(DASH_[A-Z0-9_]+)=1` \|/gm)].map(match => match[1]!).filter(name => !name.endsWith("_PASS"));
    expect(flags.length).toBeGreaterThan(5);
    expect(flags.filter(name => !mentions(readme, name))).toEqual([]);
  });
});

describe("routes and responses against a seeded hub", () => {
  const SESSION = "synthetic-session";
  const KEY = `synthetic-host|claude|${SESSION}`;
  const INGEST_HEADERS = { "Content-Type": "application/json", "X-Dash-Host": "synthetic-host", "X-Dash-Entrypoint": "cli", "X-Dash-Attended": "1" };
  // POST /api/backfill would read the owner's real transcripts into this test hub, so it is checked in the server source instead.
  const NOT_PROBED = new Set(["POST /api/*", "POST /api/backfill"]);
  const UNKNOWN_ROUTE = '{"error":"not found"}';

  let app: ReturnType<typeof createDashServer> | undefined;
  let base = "";
  let dataDir = "";
  let ref = "";
  let responseId = 0;
  let ideaId = 0;
  const savedEnv: Record<string, string> = {};

  const getJson = async (path: string): Promise<any> => (await fetch(`${base}${path}`)).json();
  const postJson = (path: string, body: unknown) => fetch(`${base}${path}`, {
    method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });

  /** A documented route with placeholders replaced by seeded values; placeholder query values are dropped. */
  function concrete(route: string): { method: string; url: string } {
    const [method = "GET", target = ""] = route.split(" ");
    const [pathPart = "", query = ""] = target.split("?");
    const path = pathPart
      .replace(/:key\b/g, () => encodeURIComponent(KEY))
      .replace(/:responseId\b/g, () => String(responseId))
      .replace(/:id\b/g, () => String(ideaId))
      .replace(/\bs1042\b/g, ref);
    const kept = new URLSearchParams([...new URLSearchParams(query)].filter(([, value]) => !/[<>]|\.\.\./.test(value)));
    const search = kept.toString();
    return { method, url: `${base}${path}${search ? `?${search}` : ""}` };
  }

  async function probe(route: string): Promise<{ status: number; body: string }> {
    const { method, url } = concrete(route);
    const init: RequestInit = method === "POST" ? { method, headers: { Origin: base, "Content-Type": "application/json" }, body: "{}" } : { method };
    const response = await fetch(url, init);
    return { status: response.status, body: await response.text() };
  }

  beforeAll(async () => {
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("DASH_")) { savedEnv[name] = process.env[name]!; delete process.env[name]; }
    }
    dataDir = mkdtempSync(join(tmpdir(), "dash-docs-"));
    process.env.DASH_DATA = dataDir;
    process.env.DASH_REPLIES = "1";
    app = createDashServer({ port: 0, dataPath: ":memory:", backfill: false, liveness: false });
    base = `http://127.0.0.1:${app.server.port}`;
    const ingest = (body: Record<string, unknown>) => fetch(`${base}/ingest/claude`, {
      method: "POST", headers: INGEST_HEADERS, body: JSON.stringify({ session_id: SESSION, cwd: "/synthetic/project", ...body }),
    });
    await ingest({ hook_event_name: "UserPromptSubmit", prompt: "synthetic prompt" });
    await ingest({ hook_event_name: "Stop", last_assistant_message: "synthetic response" });
    ref = (await getJson(`/api/sessions/${encodeURIComponent(KEY)}`)).session.ref;
    responseId = (await getJson(`/api/sessions/${encodeURIComponent(KEY)}/responses`)).responses[0].id;
    const created = await (await postJson("/api/ideas", { text: "synthetic idea" })).json() as { idea: { id: number } };
    ideaId = created.idea.id;
    if (!/^s\d+$/.test(ref) || !(responseId > 0) || !(ideaId > 0)) throw new Error(`seeding failed: ref=${ref} response=${responseId} idea=${ideaId}`);
  });

  afterAll(() => {
    app?.close();
    for (const name of Object.keys(process.env)) if (name.startsWith("DASH_")) delete process.env[name];
    Object.assign(process.env, savedEnv);
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  test("every GET and POST /api route written in backticks in the docs exists", async () => {
    const routes = [...new Set(docs.flatMap(doc => [...doc.matchAll(/`((?:GET|POST) \/api\/[^`\s]*)`/g)].map(match => match[1]!)))]
      .filter(route => !NOT_PROBED.has(route));
    expect(routes.length).toBeGreaterThan(10);
    const unknown: string[] = [];
    for (const route of routes) {
      const answer = await probe(route);
      if (answer.status === 404 && answer.body === UNKNOWN_ROUTE) unknown.push(route);
    }
    expect(unknown).toEqual([]);
  });

  test("POST /api/backfill is routed by the server source", () => {
    expect(read("src/server.ts")).toContain('path === "/api/backfill"');
  });

  test("each documented GET route that says it returns { a, b } returns exactly those top-level keys", async () => {
    const mismatches: string[] = [];
    let checked = 0;
    for (const doc of docs) {
      for (const line of doc.split("\n")) {
        const route = /`(GET \/api\/[^`\s]*)`/.exec(line)?.[1];
        const shape = /returns `\{ ([^{}:`]+?) \}`/.exec(line)?.[1];
        if (!route || !shape) continue;
        const documented = shape.split(",").map(key => key.trim()).sort();
        const response = await fetch(concrete(route).url);
        const actual = Object.keys(await response.json() as Record<string, unknown>).sort();
        checked++;
        if (JSON.stringify(actual) !== JSON.stringify(documented)) mismatches.push(`${route}: documented {${documented.join(", ")}}, got {${actual.join(", ")}}`);
      }
    }
    expect(checked).toBeGreaterThan(5);
    expect(mismatches).toEqual([]);
  });

  test("each request in the skill's Read table answers 200", async () => {
    const section = skill.slice(skill.indexOf("## Read"), skill.indexOf("## Rules"));
    const routes = section.split("\n").filter(line => line.startsWith("|"))
      .map(line => /`(GET \/api\/[^`\s]*)`/.exec(line)?.[1]).filter((route): route is string => Boolean(route));
    expect(routes.length).toBeGreaterThan(2);
    const failed: string[] = [];
    for (const route of routes) {
      const response = await fetch(concrete(route).url);
      if (response.status !== 200) failed.push(`${route} -> ${response.status}`);
    }
    expect(failed).toEqual([]);
  });

  /** The backticked field names after a marker, up to the first full stop of that sentence. */
  function fieldsAfter(doc: string, marker: string): string[] {
    const line = doc.split("\n").find(entry => entry.includes(marker));
    if (!line) throw new Error(`no line contains "${marker}"`);
    const segment = line.slice(line.indexOf(marker) + marker.length).split(".")[0]!;
    return [...segment.matchAll(/`([A-Za-z]+)`/g)].map(match => match[1]!).sort();
  }
  async function briefKeys(): Promise<string[]> {
    const payload = await getJson("/api/sessions?brief=1");
    return Object.keys(payload.sessions[0]).sort();
  }

  test("the runbook's brief field list is exactly the keys brief=1 returns", async () => {
    expect(fieldsAfter(runbook, "each session has only")).toEqual(await briefKeys());
  });

  test("the skill's brief field list is exactly the keys brief=1 returns", async () => {
    expect(fieldsAfter(skill, "Each brief row has")).toEqual(await briefKeys());
  });
});

describe("links and anchors", () => {
  /** GitHub's heading anchor: lower case, punctuation dropped, spaces to hyphens, and -1, -2 for repeats. */
  function anchorsOf(doc: string): Set<string> {
    const seen = new Map<string, number>();
    const anchors = new Set<string>();
    let fenced = false;
    for (const line of doc.split("\n")) {
      if (line.startsWith("```")) { fenced = !fenced; continue; }
      const heading = fenced ? undefined : /^#{1,6} (.+?)\s*$/.exec(line)?.[1];
      if (!heading) continue;
      const base = heading.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, "").replace(/ /g, "-");
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      anchors.add(count === 0 ? base : `${base}-${count}`);
    }
    return anchors;
  }

  test("relative links and #anchors in the README and runbook resolve to a file and a heading", () => {
    const broken: string[] = [];
    for (const doc of ["README.md", "docs/runbook.md"]) {
      // Fenced code is not prose: its regular expressions and shell text are not links.
      const prose = read(doc).replace(/^```[\s\S]*?^```/gm, "");
      for (const href of [...prose.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!).filter(link => !/^[a-z]+:/i.test(link))) {
        const hash = href.indexOf("#");
        const target = hash < 0 ? href : href.slice(0, hash);
        const fragment = hash < 0 ? "" : href.slice(hash + 1);
        const file = target === "" ? doc : relative(root, resolve(root, dirname(doc), target));
        // Public-owned metadata (LICENSE, CONTRIBUTING.md, SECURITY.md) is exported with the mirror and is not kept in this repository.
        if (PUBLIC_META_PATHS.includes(file)) continue;
        if (!existsSync(join(root, file))) { broken.push(`${doc} -> ${href}: no such file`); continue; }
        if (fragment && file.endsWith(".md") && !anchorsOf(read(file)).has(fragment)) broken.push(`${doc} -> ${href}: no such heading`);
      }
    }
    expect(broken).toEqual([]);
  });
});
