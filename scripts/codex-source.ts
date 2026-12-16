import { createCodexAdapter, codexHealthLine, codexHostFromEnv, codexIdentitiesFromEnv } from "../src/codex.ts";

if (process.env.DASH_CODEX !== "1") throw new Error("Set DASH_CODEX=1 to run the Codex source adapter");
const hubUrl = process.env.DASH_URL?.trim();
if (!hubUrl) throw new Error("DASH_URL must point to the existing Dash hub from this source machine");

const adapter = createCodexAdapter({
  host: codexHostFromEnv(),
  identities: codexIdentitiesFromEnv(),
  hubUrl,
  forwardEvents: true,
  repliesEnabled: process.env.DASH_REPLIES === "1",
  onEvent: () => {},
  onLiveness: () => {},
  onError: (area, code) => console.error(`[dash-codex] ${area}: ${code}`),
}).start();

// Each error above prints once. While a profile is not ready, its sync is failing or events were dropped,
// a status line repeats every minute, and one more says when it has recovered.
let lastEvictions = 0, unhealthy = false;
const status = setInterval(() => {
  const health = adapter.health();
  if (!health.enabled) return;
  const line = codexHealthLine(health, lastEvictions);
  lastEvictions = health.forwardEvictions;
  if (line) console.error(`[dash-codex] health: ${line}`);
  else if (unhealthy) console.error("[dash-codex] health: ok");
  unhealthy = line !== null;
}, 60_000);
status.unref?.();

const close = () => { clearInterval(status); adapter.close(); };
process.once("SIGINT", close);
process.once("SIGTERM", close);
void adapter.waitForReady().catch(() => {
  console.error("[dash-codex] no identity reached ready state");
  adapter.close();
  process.exitCode = 1;
});
