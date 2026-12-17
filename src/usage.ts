// Claude Code's OTLP/HTTP JSON log export, reduced to per-request usage (docs/spec/design-usage-cost.md 4.3, 4.4).
// Only the attributes listed there are read. Nothing else from the body is kept, logged or echoed.
import { createHash } from "node:crypto";

export interface UsageRecord {
  sessionId: string;
  /** Kind-prefixed dedupe key: "r:" request_id, "c:" client_request_id, "h:" fallback hash. Scoped by session key in storage. */
  dedupeKey: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  costMicros: number;
}

export type UsageParse = { ok: true; records: UsageRecord[]; skipped: number } | { ok: false };

const API_REQUEST = "claude_code.api_request";
const MAX_COUNT = 2n ** 53n;
const READ = new Set(["session.id", "model", "input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens",
  "cost_usd_micros", "cost_usd", "request_id", "client_request_id", "event.timestamp", "event.sequence"]);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
/** Absent is empty (OTLP JSON omits empty arrays); present must be an array of objects. */
function objects(value: unknown): Record<string, unknown>[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isObject)) return null;
  return value;
}

/** The scalar an OTLP AnyValue carries, from the first of these fields present. */
function scalar(value: unknown): unknown {
  if (!isObject(value)) return undefined;
  for (const field of ["intValue", "stringValue", "doubleValue"]) if (Object.hasOwn(value, field)) return value[field];
  return undefined;
}

/** A non-negative integer no larger than 2^53, as a JSON number or a decimal string; undefined otherwise. */
function count(value: unknown): number | undefined {
  const raw = scalar(value);
  if (typeof raw === "number") return Number.isInteger(raw) && raw >= 0 && raw <= 2 ** 53 ? raw : undefined;
  if (typeof raw === "string" && /^\d+$/.test(raw) && raw.length <= 20 && BigInt(raw) <= MAX_COUNT) return Number(raw);
  return undefined;
}

/** A dollar amount in micros: finite, 0..1,000,000 dollars, as a JSON number or a decimal string. */
function dollarsAsMicros(value: unknown): number | undefined {
  const raw = scalar(value);
  const amount = typeof raw === "number" ? raw : typeof raw === "string" && /^\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(amount) && amount >= 0 && amount <= 1_000_000 ? Math.round(amount * 1e6) : undefined;
}

function boundedString(value: unknown, max: number): string | undefined {
  const raw = scalar(value);
  return typeof raw === "string" && raw.length >= 1 && raw.length <= max ? raw : undefined;
}

/** Text as received, for the fallback key only; a JSON number is written in decimal. */
function text(value: unknown): string | undefined {
  const raw = scalar(value);
  const written = typeof raw === "string" ? raw
    : typeof raw === "number" && Number.isFinite(raw) ? (Number.isInteger(raw) ? BigInt(raw).toString() : String(raw)) : undefined;
  return written !== undefined && written.length <= 64 ? written : undefined;
}

function isApiRequest(body: unknown): boolean {
  return isObject(body) && Object.keys(body).length === 1 && body.stringValue === API_REQUEST;
}

/** One api_request record, or null when a rule in 4.3 says to skip it. */
function usageRecord(attributes: Record<string, unknown>[]): UsageRecord | null {
  const values = new Map<string, unknown>();
  for (const attribute of attributes) {
    const key = attribute.key;
    if (typeof key === "string" && READ.has(key) && !values.has(key)) values.set(key, attribute.value);
  }
  const sessionId = boundedString(values.get("session.id"), 128);
  if (!sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  const inputTokens = count(values.get("input_tokens")), outputTokens = count(values.get("output_tokens"));
  const cacheReadTokens = count(values.get("cache_read_tokens")), cacheCreationTokens = count(values.get("cache_creation_tokens"));
  if (inputTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined || cacheCreationTokens === undefined) return null;
  let costMicros = 0;
  if (values.has("cost_usd_micros")) {
    const micros = count(values.get("cost_usd_micros"));
    if (micros === undefined) return null;
    costMicros = micros;
  } else if (values.has("cost_usd")) {
    const micros = dollarsAsMicros(values.get("cost_usd"));
    if (micros === undefined) return null;
    costMicros = micros;
  }
  const model = boundedString(values.get("model"), 100) ?? "unknown";
  const requestId = boundedString(values.get("request_id"), 200);
  const clientRequestId = boundedString(values.get("client_request_id"), 200);
  const dedupeKey = requestId !== undefined ? `r:${requestId}` : clientRequestId !== undefined ? `c:${clientRequestId}` :
    `h:${createHash("sha256").update(JSON.stringify([sessionId, text(values.get("event.timestamp")) ?? "",
      text(values.get("event.sequence")) ?? "", model, String(inputTokens), String(outputTokens),
      String(cacheReadTokens), String(cacheCreationTokens)])).digest("hex")}`;
  return { sessionId, dedupeKey, model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, costMicros };
}

/** Checks the whole envelope before returning anything: a malformed body yields no records at all. */
export function parseOtelUsage(body: unknown): UsageParse {
  if (!isObject(body)) return { ok: false };
  const resourceLogs = objects(body.resourceLogs);
  if (!resourceLogs) return { ok: false };
  const records: UsageRecord[] = [];
  let skipped = 0;
  for (const resource of resourceLogs) {
    const scopeLogs = objects(resource.scopeLogs);
    if (!scopeLogs) return { ok: false };
    for (const scope of scopeLogs) {
      const logRecords = objects(scope.logRecords);
      if (!logRecords) return { ok: false };
      for (const record of logRecords) {
        const attributes = objects(record.attributes);
        if (!attributes) return { ok: false };
        if (!isApiRequest(record.body)) continue;
        const usage = usageRecord(attributes);
        if (usage) records.push(usage); else skipped++;
      }
    }
  }
  return { ok: true, records, skipped };
}
