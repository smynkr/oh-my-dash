#!/usr/bin/env bun
import { chmod, copyFile, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { hostname, homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const EVENTS: Array<[string, string?]> = [
  ["SessionStart"], ["UserPromptSubmit"], ["PreToolUse", "AskUserQuestion"],
  ["PostToolUse", "AskUserQuestion"], ["PermissionRequest"], ["Notification"],
  ["Stop"], ["StopFailure"], ["SessionEnd"],
];
const URL_RE = /^https?:\/\/[A-Za-z0-9._:[\]%-]+(?::\d+)?(?:\/[A-Za-z0-9._~:/?#[\]@!&*+,=%-]*)?$/;

type Args = {
  settings: string; url: string; host: string; replyBase: string; replyScript: string;
  questionHelper: string; autopilotDialogHelper: string; autopilotFenceHelper: string; python3: string; questionTimeoutMs: number;
  approvalHelper: string; approvalTimeoutMs: number;
  remoteQuestions: boolean; remoteApprovals: boolean; autopilotDialogs: boolean; autopilotFence: boolean;
  noReply: boolean; dryRun: boolean; uninstall: boolean;
  usage: boolean; hostGiven: boolean;
};

export function parseArgs(argv: string[]): Args {
  const result: Args = {
    settings: join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".claude", "settings.json"),
    url: "http://127.0.0.1:4777/ingest/claude",
    host: hostname().split(".")[0] || "localhost",
    replyBase: "",
    replyScript: join(homedir(), ".local/share/dash/scripts/reply-wait.sh"),
    questionHelper: join(homedir(), ".local/share/dash/scripts/claude-question.py"),
    autopilotDialogHelper: join(homedir(), ".local/share/dash/scripts/claude-autopilot-dialog.py"),
    autopilotFenceHelper: join(homedir(), ".local/share/dash/scripts/claude-autopilot-fence.py"),
    python3: "/usr/bin/python3",
    questionTimeoutMs: 120_000,
    approvalHelper: join(homedir(), ".local/share/dash/scripts/claude-approval.py"),
    approvalTimeoutMs: 900_000,
    remoteQuestions: false,
    remoteApprovals: false,
    autopilotDialogs: false,
    autopilotFence: false,
    noReply: false,
    dryRun: false,
    uninstall: false,
    usage: false,
    hostGiven: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--dry-run") result.dryRun = true;
    else if (flag === "--uninstall") result.uninstall = true;
    else if (flag === "--usage") result.usage = true;
    else if (flag === "--no-reply") result.noReply = true;
    else if (flag === "--remote-questions") result.remoteQuestions = true;
    else if (flag === "--remote-approvals") result.remoteApprovals = true;
    else if (flag === "--autopilot-dialogs") result.autopilotDialogs = true;
    else if (flag === "--autopilot") result.autopilotFence = true;
    else if (["--settings", "--url", "--host", "--reply-base", "--reply-script",
      "--question-helper", "--autopilot-dialog-helper", "--autopilot-fence-helper", "--python3", "--question-timeout-ms",
      "--approval-helper", "--approval-timeout-ms"].includes(flag)) {
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value`);
      if (flag === "--settings") result.settings = value;
      if (flag === "--url") result.url = value;
      if (flag === "--host") {
        result.host = value.split(".")[0];
        result.hostGiven = true;
      }
      if (flag === "--reply-base") result.replyBase = value;
      if (flag === "--reply-script") result.replyScript = value;
      if (flag === "--question-helper") result.questionHelper = value;
      if (flag === "--approval-helper") result.approvalHelper = value;
      if (flag === "--autopilot-dialog-helper") result.autopilotDialogHelper = value;
      if (flag === "--autopilot-fence-helper") result.autopilotFenceHelper = value;
      if (flag === "--python3") result.python3 = value;
      if (flag === "--question-timeout-ms") {
        if (!/^\d+$/.test(value)) throw new Error("--question-timeout-ms must be an integer");
        result.questionTimeoutMs = Number(value);
      }
      if (flag === "--approval-timeout-ms") {
        if (!/^\d+$/.test(value)) throw new Error("--approval-timeout-ms must be an integer");
        result.approvalTimeoutMs = Number(value);
      }
    } else throw new Error(`Unknown option: ${flag}`);
  }
  if (result.autopilotDialogs && result.remoteQuestions)
    throw new Error("--autopilot-dialogs cannot be combined with --remote-questions");
  if (result.autopilotDialogs) result.autopilotFence = true;
  if (!URL_RE.test(result.url)) {
    throw new Error("--url must be an http(s) URL without shell-sensitive characters");
  }
  if (!result.replyBase) result.replyBase = new URL(result.url).origin;
  if (!URL_RE.test(result.replyBase)) throw new Error("--reply-base must be an http(s) URL without shell-sensitive characters");
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(result.host)) throw new Error("--host must be a short alphanumeric host label");
  if (!isAbsolute(result.replyScript)) throw new Error("--reply-script must be an absolute path");
  if (!isAbsolute(result.questionHelper)) throw new Error("--question-helper must be an absolute path");
  if (!isAbsolute(result.approvalHelper)) throw new Error("--approval-helper must be an absolute path");
  if (!isAbsolute(result.autopilotDialogHelper)) throw new Error("--autopilot-dialog-helper must be an absolute path");
  if (!isAbsolute(result.autopilotFenceHelper)) throw new Error("--autopilot-fence-helper must be an absolute path");
  if (!isAbsolute(result.python3)) throw new Error("--python3 must be an absolute path");
  if (!Number.isSafeInteger(result.questionTimeoutMs) || result.questionTimeoutMs < 1000 || result.questionTimeoutMs > 600_000)
    throw new Error("--question-timeout-ms must be between 1000 and 600000");
  if (!Number.isSafeInteger(result.approvalTimeoutMs) || result.approvalTimeoutMs < 10_000 || result.approvalTimeoutMs > 3_600_000)
    throw new Error("--approval-timeout-ms must be between 10000 and 3600000");
  return result;
}

function shellQuote(value: string): string { return `'${value.replaceAll("'", "'\\''")}'`; }

function dashGroups(options: Pick<Args, "url" | "host" | "replyBase" | "replyScript" | "noReply" |
  "remoteQuestions" | "autopilotDialogs" | "autopilotFence" | "questionTimeoutMs" | "questionHelper" |
  "remoteApprovals" | "approvalTimeoutMs" | "approvalHelper" |
  "autopilotDialogHelper" | "autopilotFenceHelper" | "python3">) {
  const { url, host } = options;
  const command = `curl -s -m 3 -o /dev/null -X POST -H 'Content-Type: application/json' -H 'X-Dash-Host: ${host}' -H "X-Dash-Account-Alias: \${DASH_ACCOUNT_ALIAS:-}" -H "X-Dash-Entrypoint: \${CLAUDE_CODE_ENTRYPOINT:-}" -H "X-Dash-Attended: \${CLAUDE_CODE_SESSION_ATTENDED:-}" -H "X-Dash-Kind: \${CLAUDE_CODE_SESSION_KIND:-}" --data-binary @- ${shellQuote(url)} >/dev/null 2>&1; true # dash-hook`;
  return EVENTS.flatMap(([event, matcher]) => {
    const groups: Array<readonly [string, unknown]> = [[event, { ...(matcher ? { matcher } : {}), hooks: [{ type: "command", async: true, timeout: 5, command }] }]];
    if (event === "PreToolUse" && options.autopilotFence) {
      const fenceCommand = `${shellQuote(options.python3)} ${shellQuote(options.autopilotFenceHelper)} --hub-url ${shellQuote(options.replyBase)} --host ${shellQuote(host)} # dash-hook-autopilot-fence`;
      groups.push([event, {
        matcher: ".*",
        // Without onFailure a hook that cannot start, crashes or times out is a non-blocking error and the tool runs.
        hooks: [{ type: "command", timeout: 5, onFailure: "block", command: fenceCommand }],
      }]);
    }
    if (event === "PreToolUse" && options.autopilotDialogs) {
      const dialogCommand = `${shellQuote(options.python3)} ${shellQuote(options.autopilotDialogHelper)} --hub-url ${shellQuote(options.replyBase)} --host ${shellQuote(host)} # dash-hook-autopilot-dialog`;
      groups.push([event, { matcher: "AskUserQuestion", hooks: [{ type: "command", timeout: 605, command: dialogCommand }] }]);
    } else if (event === "PreToolUse" && options.remoteQuestions) {
      const timeoutSeconds = Math.ceil(options.questionTimeoutMs / 1000) + 5;
      const questionCommand = `${shellQuote(options.python3)} ${shellQuote(options.questionHelper)} --hub-url ${shellQuote(options.replyBase)} --host ${shellQuote(host)} --timeout-ms ${shellQuote(String(options.questionTimeoutMs))} # dash-hook-question`;
      groups.push([event, { matcher: "AskUserQuestion", hooks: [{ type: "command", timeout: timeoutSeconds, command: questionCommand }] }]);
    }
    if (event === "PermissionRequest" && options.remoteApprovals) {
      // Asks the hub and waits for the owner's answer while the terminal dialog stays open (docs/spec/design-remote-approvals.md).
      // No onFailure: a failed or timed-out helper must leave the prompt to the terminal, and "block" would deny it.
      // No matcher: every prompt can be answered remotely; the helper itself skips AskUserQuestion and ExitPlanMode.
      const approvalCommand = `${shellQuote(options.python3)} ${shellQuote(options.approvalHelper)} --hub-url ${shellQuote(options.replyBase)} --host ${shellQuote(host)} --timeout-ms ${shellQuote(String(options.approvalTimeoutMs))} # dash-hook-approval`;
      groups.push([event, { hooks: [{ type: "command", timeout: Math.ceil(options.approvalTimeoutMs / 1000) + 10, command: approvalCommand }] }]);
    }
    if (event === "Stop" && !options.noReply) {
      const pythonArgument = ` ${shellQuote(options.python3)}`;
      groups.push([event, { hooks: [{
        type: "command", async: true, asyncRewake: true, timeout: 21600,
        command: `/bin/sh ${shellQuote(options.replyScript)} ${shellQuote(options.replyBase)} ${shellQuote(host)}${pythonArgument} # dash-hook`,
      }] }]);
    }
    return groups;
  });
}

// --usage points Claude Code's telemetry log exporter at the hub (docs/spec/design-usage-cost.md, 4.1 and 4.7).
// Only these five variables are ever written, and none of the content switches (OTEL_LOG_USER_PROMPTS and the rest).
const USAGE_FIXED_ENV: Record<string, string> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  OTEL_LOGS_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
};
const USAGE_ENDPOINT = "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT";
const USAGE_HEADERS = "OTEL_EXPORTER_OTLP_LOGS_HEADERS";
const USAGE_PATH = "/ingest/otel/v1/logs";
const USAGE_NAMES = [...Object.keys(USAGE_FIXED_ENV), USAGE_ENDPOINT, USAGE_HEADERS];
// Generic exporter settings apply to every signal, logs included, so their presence means telemetry already goes elsewhere.
const USAGE_GENERIC_ENV = ["OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS"];

// A value dash wrote: the fixed value, a hub logs path with no query or fragment, or a host header.
function isDashUsageValue(name: string, value: unknown): boolean {
  if (typeof value !== "string") return false;
  if (name === USAGE_ENDPOINT) {
    if (value.includes("?") || value.includes("#")) return false;
    try { return new URL(value).pathname === USAGE_PATH; } catch { return false; }
  }
  if (name === USAGE_HEADERS) return /^X-Dash-Host=[A-Za-z0-9_-]{1,64}$/.test(value);
  return value === USAGE_FIXED_ENV[name];
}

// The endpoint is dash's when it is the hub logs path on the origin of --url, or on another origin together with dash's
// host header (an earlier hub address on a remote machine). A collector elsewhere that uses the same path is never claimed.
function ownsUsageEndpoint(env: Record<string, unknown>, url: string): boolean {
  if (!Object.hasOwn(env, USAGE_ENDPOINT) || !isDashUsageValue(USAGE_ENDPOINT, env[USAGE_ENDPOINT])) return false;
  if (new URL(env[USAGE_ENDPOINT] as string).origin === new URL(url).origin) return true;
  return Object.hasOwn(env, USAGE_HEADERS) && isDashUsageValue(USAGE_HEADERS, env[USAGE_HEADERS]);
}

// Install with --usage: refuse when telemetry is already configured for another destination, set, keep or replace each
// variable, and throw on any value dash did not write. Every check runs before the first change, and the caller's clone
// is discarded when this throws, so nothing is written. Without --usage (and with --uninstall): remove dash's values,
// but only when the endpoint is dash's, so telemetry that points elsewhere is never touched.
function mergeUsageEnv(doc: Record<string, unknown>, options: Pick<Args, "url" | "host" | "hostGiven" | "usage" | "uninstall">): void {
  const install = options.usage && !options.uninstall;
  if (doc.env === undefined) {
    if (!install) return;
    doc.env = {};
  }
  if (doc.env === null || typeof doc.env !== "object" || Array.isArray(doc.env)) {
    if (install) throw new Error("settings env must be an object");
    return;
  }
  const env = doc.env as Record<string, unknown>;
  if (install) {
    // Telemetry already on for another destination: any of the fixed variables without dash's logs endpoint.
    const endpointIsDash = ownsUsageEndpoint(env, options.url);
    const configured = Object.keys(USAGE_FIXED_ENV).find((name) => Object.hasOwn(env, name));
    if (!endpointIsDash && configured !== undefined)
      throw new Error(`Refusing to change Claude telemetry settings: telemetry is already configured (${configured} is set without dash's logs endpoint). Remove the existing telemetry settings, or run without --usage.`);
    for (const name of USAGE_GENERIC_ENV) {
      if (Object.hasOwn(env, name))
        throw new Error(`Refusing to change Claude telemetry settings: ${name} is set, so telemetry is already configured for another destination. Remove it, or run without --usage.`);
    }
    const wanted: Record<string, string | undefined> = {
      ...USAGE_FIXED_ENV,
      [USAGE_ENDPOINT]: `${new URL(options.url).origin}${USAGE_PATH}`,
      [USAGE_HEADERS]: options.hostGiven ? `X-Dash-Host=${options.host}` : undefined,
    };
    for (const name of USAGE_NAMES) {
      const desired = wanted[name];
      if (!Object.hasOwn(env, name)) {
        if (desired !== undefined) env[name] = desired;
        continue;
      }
      const current = env[name];
      if (current === desired) continue;
      if (name === USAGE_ENDPOINT ? !endpointIsDash : !isDashUsageValue(name, current))
        throw new Error(`Refusing to change Claude telemetry settings: ${name} is already set to another value. Remove it, or run without --usage.`);
      if (desired === undefined) delete env[name];
      else env[name] = desired;
    }
    return;
  }
  if (!ownsUsageEndpoint(env, options.url)) return;
  delete env[USAGE_ENDPOINT];
  if (Object.hasOwn(env, USAGE_HEADERS) && isDashUsageValue(USAGE_HEADERS, env[USAGE_HEADERS])) delete env[USAGE_HEADERS];
  for (const [name, value] of Object.entries(USAGE_FIXED_ENV))
    if (Object.hasOwn(env, name) && env[name] === value) delete env[name];
  if (Object.keys(env).length === 0) delete doc.env;
}

// Dash-written telemetry variables in a settings document; the dry run reports this count the way it reports hooks.
// Only an endpoint dash owns makes the fixed variables dash's, the same rule removal uses.
function countUsageVariables(input: unknown, url: string): number {
  const env = input && typeof input === "object" ? (input as Record<string, unknown>).env : undefined;
  if (env === null || typeof env !== "object" || Array.isArray(env)) return 0;
  const record = env as Record<string, unknown>;
  if (!ownsUsageEndpoint(record, url)) return 0;
  return USAGE_NAMES.filter((name) => isDashUsageValue(name, record[name])).length;
}

export function mergeSettings(input: unknown, options: Pick<Args, "url" | "host" | "hostGiven" | "usage" | "replyBase" | "replyScript" | "noReply" |
  "remoteQuestions" | "autopilotDialogs" | "autopilotFence" | "questionTimeoutMs" | "questionHelper" |
  "remoteApprovals" | "approvalTimeoutMs" | "approvalHelper" |
  "autopilotDialogHelper" | "autopilotFenceHelper" | "python3" | "uninstall">): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("settings JSON must be an object");
  const doc = structuredClone(input) as Record<string, unknown>;
  // Before the hooks: a settings file with no hooks returns early on uninstall, and its env must still be cleaned.
  mergeUsageEnv(doc, options);
  if (doc.hooks === undefined) {
    if (options.uninstall) return doc;
    doc.hooks = {};
  }
  if (doc.hooks === null || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) throw new Error("settings hooks must be an object");
  const hooks = doc.hooks as Record<string, unknown>;
  const preexistingEmptyArrays = new Set(Object.entries(hooks).filter(([, value]) => Array.isArray(value) && value.length === 0).map(([event]) => event));
  for (const [event, value] of Object.entries(hooks)) {
    if (!Array.isArray(value)) continue;
    hooks[event] = value.flatMap((group) => {
      if (!group || typeof group !== "object" || Array.isArray(group)) return [group];
      const item = group as Record<string, unknown>;
      if (!Array.isArray(item.hooks)) return [group];
      const retained = item.hooks.filter((hook) => !(hook && typeof hook === "object" && !Array.isArray(hook) && typeof (hook as Record<string, unknown>).command === "string" && ((hook as Record<string, unknown>).command as string).includes("# dash-hook")));
      return retained.length ? [{ ...item, hooks: retained }] : [];
    });
  }
  if (!options.uninstall) {
    for (const [event, group] of dashGroups(options)) {
      if (!Array.isArray(hooks[event])) hooks[event] = [];
      (hooks[event] as unknown[]).push(group);
    }
  }
  for (const [event, value] of Object.entries(hooks)) if (Array.isArray(value) && value.length === 0 && !preexistingEmptyArrays.has(event)) delete hooks[event];
  if (options.uninstall && Object.keys(hooks).length === 0) delete doc.hooks;
  return doc;
}

async function backupPath(path: string): Promise<string> {
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}${String(now.getSeconds()).padStart(2, "0")}`;
  let candidate = `${path}.bak-dash-${stamp}`;
  let suffix = 1;
  while (await Bun.file(candidate).exists()) candidate = `${path}.bak-dash-${stamp}-${suffix++}`;
  return candidate;
}

const questionHelperSource = fileURLToPath(new URL("./claude-question.py",import.meta.url));
const questionHelperMarker = "Synchronous Claude PreToolUse bridge";

function hasQuestionHook(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const hooks = (input as Record<string, unknown>).hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const preToolUse = (hooks as Record<string, unknown>).PreToolUse;
  if (!Array.isArray(preToolUse)) return false;
  return preToolUse.some(group => {
    if (!group || typeof group !== "object" || Array.isArray(group)) return false;
    const entries = (group as Record<string, unknown>).hooks;
    return Array.isArray(entries) && entries.some(hook => {
      if (!hook || typeof hook !== "object" || Array.isArray(hook)) return false;
      const command = (hook as Record<string, unknown>).command;
      return typeof command === "string" && command.includes("# dash-hook-question");
    });
  });
}
function hasAutopilotDialogHook(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const hooks = (input as Record<string, unknown>).hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return false;
  const preToolUse = (hooks as Record<string, unknown>).PreToolUse;
  if (!Array.isArray(preToolUse)) return false;
  return preToolUse.some(group => {
    if (!group || typeof group !== "object" || Array.isArray(group)) return false;
    const entries = (group as Record<string, unknown>).hooks;
    return Array.isArray(entries) && entries.some(hook => {
      if (!hook || typeof hook !== "object" || Array.isArray(hook)) return false;
      const command = (hook as Record<string, unknown>).command;
      return typeof command === "string" && command.includes("# dash-hook-autopilot-dialog");
    });
  });
}

const approvalHelperSource = fileURLToPath(new URL("./claude-approval.py", import.meta.url));
const approvalHelperMarker = "Synchronous Claude PermissionRequest bridge for remote Dash approvals.";

function hasApprovalHook(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const hooks = (input as Record<string, unknown>).hooks;
  const permissionRequest = hooks && typeof hooks === "object" && !Array.isArray(hooks)
    ? (hooks as Record<string, unknown>).PermissionRequest : undefined;
  return Array.isArray(permissionRequest) && permissionRequest.some(group => {
    if (!group || typeof group !== "object" || Array.isArray(group)) return false;
    const entries = (group as Record<string, unknown>).hooks;
    return Array.isArray(entries) && entries.some(hook =>
      !!hook && typeof hook === "object" && !Array.isArray(hook) &&
      typeof (hook as Record<string, unknown>).command === "string" &&
      ((hook as Record<string, unknown>).command as string).includes("# dash-hook-approval"));
  });
}

const autopilotDialogHelperSource = fileURLToPath(new URL("./claude-autopilot-dialog.py", import.meta.url));
const autopilotDialogHelperMarker = "Synchronous Claude goal-aware AskUserQuestion hook";

const autopilotFenceHelperSource = fileURLToPath(new URL("./claude-autopilot-fence.py", import.meta.url));
const autopilotFenceHelperMarker = "Synchronous Claude PreToolUse deny-fence hook";
const autopilotCacheSource = fileURLToPath(new URL("./autopilot_fence_cache.py", import.meta.url));
const autopilotCacheMarker = "Private per-session autopilot fence cache shared by Claude hooks.";

function hasAutopilotFenceHook(input: unknown): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const hooks = (input as Record<string, unknown>).hooks;
  const preToolUse = hooks && typeof hooks === "object" && !Array.isArray(hooks)
    ? (hooks as Record<string, unknown>).PreToolUse : undefined;
  return Array.isArray(preToolUse) && preToolUse.some(group => {
    if (!group || typeof group !== "object" || Array.isArray(group)) return false;
    const entries = (group as Record<string, unknown>).hooks;
    return Array.isArray(entries) && entries.some(hook =>
      !!hook && typeof hook === "object" && !Array.isArray(hook) &&
      typeof (hook as Record<string, unknown>).command === "string" &&
      ((hook as Record<string, unknown>).command as string).includes("# dash-hook-autopilot-fence"));
  });
}

async function installManagedHelper(path: string, source: string, marker: string, label: string): Promise<void> {
  try { if (await realpath(path) === await realpath(source)) return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  let current: string | undefined;
  try { current = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (current !== undefined && !current.includes(marker))
    throw new Error(`Refusing to overwrite a non-Dash ${label}: ${path}`);
  const temp = join(dirname(path), `.${process.pid}.${Date.now()}.${label.replaceAll(" ", "-")}.tmp`);
  try {
    await copyFile(source, temp);
    await chmod(temp, 0o700);
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function removeManagedHelper(path: string, source: string, marker: string): Promise<void> {
  try { if (await realpath(path) === await realpath(source)) return; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  let current: string;
  try { current = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (current.includes(marker)) await unlink(path);
}

async function isQuestionHelperSource(path: string): Promise<boolean> {
  try { return await realpath(path) === await realpath(questionHelperSource); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
async function installQuestionHelper(path: string): Promise<void> {
  if (await isQuestionHelperSource(path)) return;
  await mkdir(dirname(path),{ recursive:true,mode:0o700 });
  let current: string | undefined;
  try { current = await readFile(path,"utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (current !== undefined && !current.includes(questionHelperMarker))
    throw new Error(`Refusing to overwrite a non-Dash Claude question helper: ${path}`);
  const temp = join(dirname(path),`.${process.pid}.${Date.now()}.claude-question.tmp`);
  try {
    await copyFile(questionHelperSource,temp);
    await chmod(temp,0o700);
    await rename(temp,path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}
async function removeQuestionHelper(path: string): Promise<void> {
  if (await isQuestionHelperSource(path)) return;
  let current: string;
  try { current = await readFile(path,"utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (current.includes(questionHelperMarker)) await unlink(path);
}
export async function updateSettings(args: Args): Promise<{ output: string; changed: boolean; backup?: string; telemetry: { before: number; after: number } }> {
  const target = await realpath(args.settings);
  const originalStat = await stat(target);
  const original = await readFile(target, "utf8");
  const parsed = JSON.parse(original) as unknown;
  const merged = mergeSettings(parsed, args);
  const telemetry = { before: countUsageVariables(parsed, args.url), after: countUsageVariables(merged, args.url) };
  const output = `${JSON.stringify(merged, null, 2)}\n`;
  JSON.parse(output);
  const changed = output !== `${JSON.stringify(parsed, null, 2)}\n`;
  const removeHelper = hasQuestionHook(parsed) && (args.uninstall || !args.remoteQuestions);
  const removeApprovalHelper = hasApprovalHook(parsed) && (args.uninstall || !args.remoteApprovals);
  const removeDialogHelper = hasAutopilotDialogHook(parsed) && (args.uninstall || !args.autopilotDialogs);
  const removeFenceHelper = hasAutopilotFenceHook(parsed) && (args.uninstall || !args.autopilotFence);
  const removeCache = (removeDialogHelper || removeFenceHelper) && (args.uninstall || (!args.autopilotDialogs && !args.autopilotFence));
  // The cache sits beside each script that loads it: the reply waiter runs the copy next to itself and each helper
  // imports the one in its own directory. A directory whose script this run neither installs nor removes is left alone.
  const cacheWanted = new Set<string>();
  if (!args.uninstall && args.autopilotFence) cacheWanted.add(dirname(args.autopilotFenceHelper));
  if (!args.uninstall && args.autopilotFence && !args.noReply) cacheWanted.add(dirname(args.replyScript));
  if (!args.uninstall && args.autopilotDialogs) cacheWanted.add(dirname(args.autopilotDialogHelper));
  // Removal cannot tell whether the earlier install had a reply waiter, so it always looks beside the reply script.
  const cacheStale = new Set<string>();
  if (removeCache && removeFenceHelper) cacheStale.add(dirname(args.autopilotFenceHelper)).add(dirname(args.replyScript));
  // The dialog helper can go while the fence stays. Its copy goes with it unless this run still wants one there.
  if (removeDialogHelper && !cacheWanted.has(dirname(args.autopilotDialogHelper))) cacheStale.add(dirname(args.autopilotDialogHelper));
  if (args.dryRun) return { output, changed, telemetry };
  if (!args.uninstall && args.remoteQuestions) await installQuestionHelper(args.questionHelper);
  if (!args.uninstall && args.remoteApprovals)
    await installManagedHelper(args.approvalHelper,approvalHelperSource,approvalHelperMarker,"Claude approval helper");
  if (!args.uninstall && args.autopilotDialogs)
    await installManagedHelper(args.autopilotDialogHelper,autopilotDialogHelperSource,autopilotDialogHelperMarker,"Claude dialog helper");
  if (!args.uninstall && args.autopilotFence)
    await installManagedHelper(args.autopilotFenceHelper,autopilotFenceHelperSource,autopilotFenceHelperMarker,"Claude deny-fence helper");
  for (const directory of cacheWanted)
    await installManagedHelper(join(directory,"autopilot_fence_cache.py"),autopilotCacheSource,autopilotCacheMarker,"autopilot fence cache");
  if (!changed) {
    if (removeHelper) await removeQuestionHelper(args.questionHelper);
    if (removeApprovalHelper) await removeManagedHelper(args.approvalHelper,approvalHelperSource,approvalHelperMarker);
    if (removeDialogHelper) await removeManagedHelper(args.autopilotDialogHelper,autopilotDialogHelperSource,autopilotDialogHelperMarker);
    if (removeFenceHelper) await removeManagedHelper(args.autopilotFenceHelper,autopilotFenceHelperSource,autopilotFenceHelperMarker);
    for (const directory of cacheStale)
      await removeManagedHelper(join(directory,"autopilot_fence_cache.py"),autopilotCacheSource,autopilotCacheMarker);
    return { output, changed, telemetry };
  }
  const backup = await backupPath(target);
  await copyFile(target, backup);
  const temp = join(dirname(target), `.${process.pid}.${Date.now()}.dash-settings.tmp`);
  try {
    await writeFile(temp, output, { encoding: "utf8", mode: originalStat.mode & 0o7777 });
    await chmod(temp, originalStat.mode & 0o7777);
    JSON.parse(await readFile(temp, "utf8"));
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  if (removeHelper) await removeQuestionHelper(args.questionHelper);
  if (removeApprovalHelper) await removeManagedHelper(args.approvalHelper,approvalHelperSource,approvalHelperMarker);
  if (removeDialogHelper) await removeManagedHelper(args.autopilotDialogHelper,autopilotDialogHelperSource,autopilotDialogHelperMarker);
  if (removeFenceHelper) await removeManagedHelper(args.autopilotFenceHelper,autopilotFenceHelperSource,autopilotFenceHelperMarker);
  for (const directory of cacheStale)
    await removeManagedHelper(join(directory,"autopilot_fence_cache.py"),autopilotCacheSource,autopilotCacheMarker);
  return { output, changed, backup, telemetry };
}

if (import.meta.main) {
  try {
    const args = parseArgs(Bun.argv.slice(2));
    const result = await updateSettings(args);
    if (args.dryRun) {
      const count = result.output.match(/# dash-hook/g)?.length ?? 0;
      // The telemetry part appears when this run or the file involves dash's variables, so other dry runs read as before.
      const telemetry = args.usage || result.telemetry.before + result.telemetry.after > 0
        ? ` and ${result.telemetry.after} dash telemetry variables` : "";
      console.log(`${args.uninstall ? "Would uninstall" : "Would install"}: ${count} dash hook entries${telemetry}; ${result.changed ? "settings would change" : "no change"}.`);
    } else if (result.changed) console.log(`${args.uninstall ? "Uninstalled" : "Installed"} dash hooks. Backup: ${result.backup}`);
    else console.log("Settings already up to date; no changes made.");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
