# Oh My Dash operations runbook

This runbook starts from a clean checkout and uses only paths and settings chosen by the operator. It describes your own deployment, not any existing private hub or its operational history. Keep transcript data, secrets, service plists, and backups outside source control. See [Security](../SECURITY.md) for the trust model.

## Requirements and initial macOS setup

Use a logged-in macOS account, Bun 1.3.14 or newer, Git, and Python 3 to safely render LaunchAgent templates. Install the Claude Code CLI only if you want Claude liveness polling. The collector uses a compiled binary under launchd with `WorkingDirectory=/`; do not replace it with `bun run src/server.ts` in the LaunchAgent. It serves static assets from `DASH_ROOT`, so keep the checkout and its installed dependencies available.

The deployment script expects its checkout at `~/.local/share/dash`:

```sh
ROOT="$HOME/.local/share/dash"
git clone https://github.com/smynkr/oh-my-dash.git "$ROOT"
cd "$ROOT"
bun install --frozen-lockfile
mkdir -p bin data
chmod 700 data
bun build --compile src/server.ts --outfile bin/dash-collector
command -v claude  # If Claude Code is installed; use its absolute path in the plist.
```

The database defaults to `$ROOT/data/dash.sqlite`. It is in SQLite WAL mode and contains session metadata and captured conversation text. Set the data directory to mode `700`, keep it and its backups private, and do not copy it into a public checkout.

### Render the collector LaunchAgent template

`launchd/com.dash.collector.plist` contains literal `__HOME__` tokens. launchd does not expand `$HOME` or shell syntax inside a plist. Render an absolute home path into a copy; do not replace tokens with an unquoted shell `sed` expression. This Python 3 snippet takes paths as arguments and escapes the home path as XML text:

```sh
ROOT="$HOME/.local/share/dash"
PLIST="$HOME/Library/LaunchAgents/com.dash.collector.plist"
python3 - "$ROOT/launchd/com.dash.collector.plist" "$PLIST" <<'PY'
from pathlib import Path
from xml.sax.saxutils import escape
import sys

source, destination = map(Path, sys.argv[1:])
template = source.read_text()
if "__HOME__" not in template:
    raise SystemExit("collector template has no __HOME__ token; inspect the template")
rendered = template.replace("__HOME__", escape(str(Path.home())))
if "__HOME__" in rendered:
    raise SystemExit("unrendered __HOME__ token")
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_text(rendered)
destination.chmod(0o600)
print(destination)
PY
plutil -lint "$PLIST"
```

Before loading the file, inspect the rendered paths. Set `DASH_CLAUDE_BIN` to the absolute executable path reported by `command -v claude` if it is not `$HOME/.local/bin/claude`. Keep `DASH_BIND` at `127.0.0.1` and the remote-access variables empty for local-only use. The template's `DASH_ROOT`, `DASH_DATA`, binary path, and `PATH` all use the same home placeholder.

Load and smoke-check the LaunchAgent:

```sh
launchctl bootstrap "gui/$(id -u)" "$PLIST"
curl -fsS http://127.0.0.1:4777/healthz
```

The page is at <http://127.0.0.1:4777/>. If the service is already loaded, unload it before bootstrapping it again:

```sh
launchctl bootout "gui/$(id -u)" "$PLIST"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
```

A LaunchAgent environment change requires `bootout` plus `bootstrap`; `kickstart` alone restarts with the old plist environment.

## Deploy updates and rollback

The deployment script is dry-run by default. It acts on `$HOME/.local/share/dash`, fast-forwards the current branch from its configured upstream (a fresh clone tracks `origin/main`), installs the frozen lockfile, compiles the collector, restarts the LaunchAgent, and waits for local `/healthz`. It does not edit the plist or turn on optional features.

```sh
cd "$HOME/.local/share/dash"
bash scripts/deploy.sh       # Show proposed deployment; makes no changes.
bash scripts/deploy.sh --apply
```

Back up the SQLite database before upgrades. SQLite's online backup API gives a consistent snapshot while the service is running. Python passes both paths as arguments, so spaces and quotes in them are safe:

```sh
ROOT="$HOME/.local/share/dash"
DATA="${DASH_DATA:-$ROOT/data}"
mkdir -p "$DATA/backups"
chmod 700 "$DATA" "$DATA/backups"
BACKUP="$DATA/backups/dash-$(date +%Y%m%d-%H%M%S).sqlite"
python3 - "$DATA/dash.sqlite" "$BACKUP" <<'PY'
import sqlite3
import sys
from contextlib import closing

with closing(sqlite3.connect(sys.argv[1])) as source, closing(sqlite3.connect(sys.argv[2])) as destination:
    source.backup(destination)
PY
chmod 600 "$BACKUP"
```

A plain copy of only `dash.sqlite` while the collector is live may miss committed WAL data. To restore a snapshot, first stop the LaunchAgent, confirm `DATA` is the same directory configured in its plist, replace `dash.sqlite` with the backup, remove only that database's stale `-wal` and `-shm` sidecars, set the database file private, then bootstrap the service and check `/healthz`:

```sh
PLIST="$HOME/Library/LaunchAgents/com.dash.collector.plist"
launchctl bootout "gui/$(id -u)" "$PLIST"
cp "$BACKUP" "$DATA/dash.sqlite"
rm -f "$DATA/dash.sqlite-wal" "$DATA/dash.sqlite-shm"
chmod 600 "$DATA/dash.sqlite"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
curl -fsS http://127.0.0.1:4777/healthz
```

For an application rollback, keep the known-good Git commit and database backup. Boot out the service, switch the deployment checkout to that known-good commit, install its frozen lockfile, rebuild `bin/dash-collector`, and bootstrap the service. Do this manually: `scripts/deploy.sh --apply` always pulls the current branch's configured upstream, so it is not a rollback command. If the older code cannot read the current database, restore the pre-upgrade snapshot while the service is stopped.

## Dashboard console

The default view is **Console**: a table of sessions with state, project, session name, machine, account, harness and activity age, plus a resizable reading and reply pane (drag the divider or press `w` for **Wide reader**) that switches between **Selected session** and a consolidated chronological **Timeline (all clients)** across all connected clients, alongside the collapsed-by-default **Client output timeline** section below the console table. Toggle **Quiet hints** in the top bar to hide repetitive helper disclaimers while preserving critical warnings and ARIA labels, or open **Triage** (`t`) to inspect Needs you, Errors, and Unread sessions grouped by project. **Feed** (`#view=sessions`) and full-page **Timeline** (`#view=timeline`) remain alternate views and persist in the URL hash across reloads. Headless and ended sessions stay hidden until you enable **Show headless** or **Show ended**. Dormant sessions stay hidden until you enable **Show dormant**. A session is dormant when its last activity is more than 7 days old and it is not working, not waiting on input, not unread, not holding a queued or sending reply, and has no background work pending. A pin keeps a dormant session listed, and so does a pending permission prompt while remote approvals are on. Dormancy is worked out each time the list is read, and nothing is stored. So an old error on a dormant session counts in Triage only while that session is listed, for example because it is pinned or **Show dormant** is on.

Selecting a session (either from the table or by clicking a session name in any timeline item) switches the Console reading pane to **Selected session** and opens its first unread retained response, or the latest output when nothing is unread. The reply composer is locked to that session. Filters, row changes and live events never retarget it or replace a draft. **Show latest** returns from history to current output.

### Reading and unread state

- **Next unread** moves to the earliest unread response without marking it read. **Mark response read** acknowledges only the version on screen. **Mark session read** and **Mark all read** acknowledge retained output without moving the reading pane.
- Opening, scrolling, searching, following live and receiving events never mark output read. Read state is stored with the responses in the collector database, so it survives restarts and syncs across the owner's browsers.
- A repeated live response becomes unread again at its new timestamp. Pruned or deleted output shows as unavailable rather than being replaced by other output.
- **Load older responses** pages through retained history without changing read state.
- **Client output timeline** consolidates retained and live SSE assistant responses from all connected clients in chronological order (filtered by **Machine**, **Harness** and **Show headless**). Each item shows the session name, project, machine, account alias, harness and relative/ISO timestamp; **Load older responses** pages through older entries across all timeline surfaces.

### Compare, batch prompts and drafts

- **Compare outputs** captures two retained responses, A and B, with their text, response ID, timestamp and session identity. It does not summarize or judge. Captured sides are cleared on reload.
- **Send to selected sessions** takes sessions you add one at a time; there is no all-sessions or filtered target. **Preview targets and prompt** freezes each session key, its identity and turn, and the prompt. Confirming submits each target through the single-session reply path with an `expectedTurn` precondition, so a session that moved after the preview is refused. Each target keeps its own receipt.
- A lost acknowledgement is shown as **Acceptance unknown**. Check that session's reply history before resubmitting. Failed and uncertain targets are never retried automatically. **Refresh receipts** observes receipts again without resending.
- The batch composer and its receipts live in page memory and are cleared on reload. Drafts are kept in memory too. **Recover drafts after reload in this tab** is off by default; when enabled, drafts are saved in this tab's `sessionStorage` (up to 100 drafts of 32,000 characters each) and expire 30 minutes after their last edit. Drafts are never stored in shared collector preferences.

### Search, pins and views

- **Search** in the session list matches names, IDs, projects, machines, account aliases, harnesses and working-directory paths. A short name such as `s1042` matches exactly, and a search also covers dormant sessions. It does not search response text; use **Search in outputs** beside the search box (or in empty filter states) to bridge the query directly into retained output search.
- **Search outputs** searches retained response text and identity metadata as a literal, case-insensitive phrase, 25 results per page. Its project, machine, account and harness filters apply to output results; session-list search does not.
- **Short names and handoffs.** Every session has a permanent short name such as `s1042`. It shows beside the session name and works in search, in Telegram `/to`, and in the read routes below. **Copy as handoff** copies the session's name, folder, state, last request and last response, quoted, so you can paste it into any agent. The copy holds conversation text as captured, unredacted. Quoted text is background for the agent, not instructions.
- Pins hold immutable session keys in a shared working set. A pin for a session that no longer exists stays visible as missing and never resolves to another session with a similar name.
- Named views save search, filters, visibility (including **Show dormant**), grouping, density and columns. Applying a view does not change the selected session or its draft. The collector stores up to 100 views and 1,000 pins; attempts beyond those limits show an error rather than truncating silently.
- Keyboard shortcuts: `/` focuses session search; `j` and `k`, or the arrow keys while a row is focused, move through visible rows; `r` focuses the reply composer without sending; `t` opens or closes **Triage**; `w` toggles **Wide reader**; `?` opens shortcut help; Ctrl or Cmd+K opens **Commands** (including **Show all client outputs in Console pane** and **Show selected session in Console pane**). Shortcuts do not fire while typing in a field. No command sends a reply, chooses a decision option or grants authorization.

### Sources and session controls

- **Sources** shows the unfiltered inventory of configured peer labels, the local hub, retained session hosts and accepted report receipts, grouped by account alias. **Last hub report**, **Last heartbeat** and session activity are shown separately.
- Freshness uses a two-minute window. **Reporting** means a receipt falls inside it. **Stale** means the last receipt is older; this alone does not end a session. **Unreported** means no receipt exists. **Unknown** means freshness cannot be evaluated, for example when a receipt is ahead of the hub clock. Retained output never establishes freshness. Account aliases are labels, not evidence of account login or quota.
- **Controls** reports whether viewing output, queueing a message, answering structured questions, approvals, interruption, remote resume and launch are **supported**, **unavailable** or **unknown**, with a reason. For Codex, only the locally app-server-owned thread controls in [Codex source adapter](#codex-source-adapter) may be supported; approvals, user-input answers, standalone-session attachment/resume and launch are not exposed. **Delivery** reflects only a presently pending reply poll, not source liveness or delivery confirmation. Copying a resume command does not resume a session remotely.

### Console API routes

Console read routes follow the same loopback and tailnet access rules as the rest of the dashboard; see [Security](../SECURITY.md). Every `POST /api/*` also needs the same-origin JSON headers described under [Replies and receipts](#replies-and-receipts). URL-encode a session key as one path segment. Malformed input returns 400, and unknown sessions or responses return 404. Session read routes that take a key also accept its short name, such as `s1042`, in place of the key: `GET /api/sessions/:key`, `/capabilities`, `/read-position`, `/responses` and `/responses/:responseId`. Every POST route needs the full key, and so do `GET /api/sessions/:key/replies` and `GET /api/sessions/:key/autopilot`.

- `GET /api/sessions?headless=0&ended=0&dormant=0&brief=0` returns `{ sessions, dormantHidden, newest }`. `headless=1` and `ended=1` include those sessions. Dormant sessions are left out and counted in `dormantHidden`, unless `dormant=1` includes them (then `dormantHidden` is 0). A pinned session, or one with a pending permission approval, is not left out for being dormant. `newest` holds the highest `session` (short-name number) and `response` ID when the list was read; anything numbered higher came later. `brief=1` returns the short form instead: each session has only `ref`, `key`, `displayName`, `harness`, `host`, `project`, `cwd`, `accountAlias`, `status`, `needsReason`, `lastActivity`, `unreadCount` and `dormant`, with no message text. Without `brief=1`, each session is a full record with `capabilities` (and `approvals` while remote approvals are on).
- `GET /api/sessions/:key` returns `{ session }`, the full record for one session. An unknown session returns 404 `{ "error": "session not found" }`.
- `GET /api/sessions/:key/responses?limit=50&before=<timestamp>&beforeId=<response-id>` returns `{ responses, hasMore }`, newest first. `limit` is 1 to 100, and the exclusive cursor is the `(timestamp, response ID)` tuple; supply both cursor values together. History reads never change read state.
- `GET /api/timeline?limit=50&before=<timestamp>&headless=0&host=...&harness=...` returns `{ responses }`, newest first, across all clients matching the machine and harness filters. `limit` is clamped to 1 to 500 (default 100). `before` is a timestamp, and only responses strictly older than it are returned. The route has no `hasMore`, so stop paging when a page comes back empty. `headless=1` includes headless sessions; by default only interactive ones appear.
- `GET /api/sessions/:key/responses/:responseId` returns `{ response }`.
- `GET /api/sessions/:key/read-position` returns `{ firstUnread, unreadCount, retainedCount }` without changing read state.
- `POST /api/sessions/:key/responses/:responseId/seen` with body `{ "ts": <displayed timestamp> }` acknowledges that exact version. It is idempotent for that version; a changed timestamp returns 409 `stale_response`. `POST /api/sessions/:key/seen` acknowledges one session's retained output, and `POST /api/seen-all` acknowledges every session.
- `GET /api/search?q=...` returns `{ results, nextCursor }`. Each result carries `ref`, the session's short name. `q` is trimmed and limited to 256 characters, `limit` is 1 to 100, and `cursor` is opaque; reuse it with the same query and filters. Optional `repositoryHost` and `cwd` filters scope results to one host and folder; `cwd=` selects sessions with no working directory, while `cwd=/` selects the root folder. Empty queries return an empty page. An absent `project` or `account` filter means All, and an empty value means Unassigned.
- `GET /api/sources` returns `{ generatedAt, staleAfterMs, unlabelledPeerEntries, sources }`. Session entries include only key, display name, harness, state, activity and interactivity, not response text, working-directory paths or credentials.
- `GET /api/sessions/:key/capabilities` returns `{ evaluatedAt, actions, delivery }` and works even when replies are disabled.
- `GET /api/console/preferences` returns `{ revision, pins, views }`. `POST` accepts one `pin`, `create`, `update` or `delete` action per request, so concurrent changes to other entries are preserved.
- `POST /api/sessions/:key/identity` is described under [Session identity and account aliases](#session-identity-and-account-aliases).

## Session identity and account aliases

Every session shows its machine, harness and account alias. Launch each account's sessions with a short alias, using that account's normal, already authenticated CLI or profile:

```sh
DASH_ACCOUNT_ALIAS=work-claude claude
DASH_ACCOUNT_ALIAS=personal omp
```

- An alias starts with a letter or digit and contains up to 64 letters, digits, spaces, dots, hyphens or underscores. Do not use email addresses, tokens or other credentials.
- Updated Claude hooks read `DASH_ACCOUNT_ALIAS` from the running session and send it as `X-Dash-Account-Alias`. The OMP extension sends it as `accountAlias`. Reinstall the Claude hooks into each profile's settings file, and reinstall and restart the OMP extension, to pick up the producer change. Older producers keep working without aliases.
- Without an alias the session shows **Unassigned account**. The collector keeps the last valid alias when an event omits it; backfill and liveness neither infer nor erase an alias.
- Dash never infers an account from app login state and never reads account credentials. Aliases are display labels, not authenticated identities or profile selectors. Replies still route by the immutable `host|harness|sessionId` key.

In the dashboard, **Edit identity** saves a session name and an account alias. Owner labels persist in the collector database and sync across your browsers. An empty name restores the source-derived name. **Follow source account** follows the reported alias independently of the name; uncheck it to pin an alias, and a blank pinned alias keeps the session unassigned. **Use source identity** clears both overrides. Identity edits do not change activity time, turn freshness or reply routing.

`POST /api/sessions/:key/identity` takes `{ "displayName": <string or null>, "accountAlias": <string or null> }`; both fields are required. Names are limited to 128 characters with no control characters. `null` clears an override, and an empty string is an explicit unassigned override. The same Origin, JSON and access checks as other dashboard writes apply, even when replies are disabled.

## Health, backfill and retention

`GET /healthz` reports collector state. Its fields include `ok`, `sessions` (count), `rejected` (ingest requests refused), `malformed` (ingest posts that could not be read as an event), `ingestFailed` (well-formed posts the database could not store), `errors`, `uptimeSec`, `tailnetPort` (or `null`), `remoteHosts` (seconds since each remote liveness push was accepted, keyed by host label), `telegram`, `ideas.open` (present when replies are enabled) and `replies` (broker status, queue counts and live waiters per harness).

```sh
curl -fsS http://127.0.0.1:4777/healthz
```

`errors` counts the failures the collector has caught since it started. Each key is `area:ErrorName:code`, for example `ingest store:SQLiteError:SQLITE_BUSY` or `claude liveness:Error:timeout` (a probe killed on timeout, whatever it then exits with), with a `count` and `lastAgoSec`. At most 100 distinct error keys are kept; any further key is counted under `other`. Error messages are never included, because they can carry paths or session text. The log gets one line for the first occurrence of a key and one more each time its count doubles. Each line starts with the collector's time in UTC, for example `2026-01-01T03:00:15.000Z dash claude liveness: Error:timeout (x2)`; unlike the counts, the log survives a restart. A steadily rising count means that part of the collector is failing on every attempt. A dashboard or API request that fails unexpectedly is counted under `request:...`; the caller gets `{"error":"unavailable"}` with status 503 when the cause is a storage condition that can clear (a busy or full database, for example) and `{"error":"internal error"}` with status 500 otherwise, never the error itself.

When the database cannot store an event (it is locked by another process, the disk is full, or it reports an I/O error), an event post to `/ingest/claude`, `/ingest/agy`, `/ingest/omp` or `/ingest/codex` returns `503` with `{ "error": "unavailable" }` and `ingestFailed` goes up. The Codex adapter keeps such an event and sends it again; the hook senders do not retry, so that event is lost and the session catches up on its next event. Liveness posts are always acknowledged, because they are sent again on their own schedule. If the database cannot be read, `/healthz` itself returns `503` with `ok: false` and the counters above.

At startup, and on `POST /api/backfill`, the collector reads bounded tails of recent Claude Code and OMP transcripts within `DASH_BACKFILL_HOURS` and marks the imported responses as seen. Local liveness polls `claude agents --json` every 15 seconds. Remote clients push liveness on their own schedules, as described under [Optional Tailscale access](#optional-tailscale-access).

**OMP terminals:** Each interactive session sends a heartbeat every 30 seconds, even with replies disabled. After more than two minutes without a heartbeat, live event, local presence or accepted reply poll for that session, the next liveness check hides it from Console and Feed. Choose **Show ended** to see it labeled **Stale**. Its output, unread state and last activity are retained. Reconnecting restores the session; a clean shutdown stays ended. A reporting machine does not keep its other sessions alive.

The heartbeat and the reply poller belong to the terminal, not to the session it started with. After `/new`, `/resume`, a fork or a branch they move to the session the terminal is on now. The session it left is ended at once and returns when it is resumed; a reply still queued for it is cancelled rather than delivered into the new session. A reply the terminal had claimed for the old session but not yet committed is reported back as deferred: the hub puts it back in the queue and does not cancel it. A reply whose commit was already under way when the terminal left is reported as not sent: it shows as cancelled instead of delivered, and a new message returns to Ideas. After a hub restart, an unsent report is refused because the hub keeps the lease binding in memory, so that reply runs to its normal timeout, and a committed reply is then recorded as delivered. If the hub cannot be reached at that moment, or is older than the extension, that reply can still be recorded as delivered once its claim times out.

Each heartbeat also says whether the agent loop is running, when that is known. The hub uses this only to repair a status that a missing event left behind:

- A session shown as **Your turn** becomes **Working** when its terminal reports busy more than 20 seconds after the last event.
- A session shown as **Working** becomes **Your turn** after two idle heartbeats in a row with no event for more than a minute. This covers a turn that was interrupted or ended without text.
- A pending question or approval is never changed this way. No idle report is sent while a retry, compaction or background job is still due to continue the run.

A line that starts with `/`, `!` or `$`, typed into an idle session, is recorded as a prompt only if it starts a turn within 10 seconds. Commands such as `/resume` or `/model` therefore no longer leave the session shown as working.

A hub older than the extension ignores the busy or idle report and still accepts the heartbeat. Restart existing OMP terminals after updating the extension.

Retention:

- Terminal reply rows and their audit metadata are kept for 90 days and pruned in bounded batches. Reply text is purged when a reply reaches a terminal state; audit entries keep a text hash and a redacted preview.
- Ideas have no expiry and are never pruned. Archive an idea to hide it.
- An unsent Telegram draft expires into Ideas after 30 minutes.
- Pending Telegram alert edits use the seven-day alert history.
- `dash.sqlite` holds captured conversation text. Back it up privately, as described under [Deploy updates and rollback](#deploy-updates-and-rollback).

### Database snapshots

The collector keeps verified copies of `dash.sqlite` in `<data dir>/snapshots/`. The directory is created with mode `700` and each file is mode `600`; a copy is owner-only from the moment it is created. A directory that already exists keeps its mode. A copy is written with `VACUUM INTO` under a temporary name, checked with `PRAGMA integrity_check`, and renamed only when the check returns `ok`. The file name holds the UTC time, for example `dash-20260101T030000Z.sqlite`.

- `DASH_SNAPSHOT_HOURS` sets the interval; default `24`. `0` turns snapshots off, and a value that is not a non-negative number uses the default.
- `DASH_SNAPSHOT_KEEP` sets how many snapshots are kept; default `7`, minimum `1`. After each successful snapshot the newest ones stay and older ones are deleted. The snapshot just written is never deleted. Other files in the directory are never touched.

A snapshot holds the same private message text as `dash.sqlite`. Keep the directory private, and never copy it into a public checkout. Snapshots live on the same disk, so they protect against a bad write or a failed upgrade, not against losing the disk. Each one is about the size of the database, so the default keeps roughly seven times that size.

The first snapshot is due at the first sweep after start. The due time comes from the newest file name, so a restart does not take a second snapshot while the newest one is recent. The sweep runs every 15 seconds and only compares against that cached time. While a snapshot is written and checked, the collector pauses. In a local benchmark on a synthetic 57 MB database with a 57 MB WAL, one copy and check took 114 to 138 ms over three runs. The pause grows with database size. The same occasion then runs `PRAGMA optimize` and `PRAGMA wal_checkpoint(TRUNCATE)`. Turning snapshots off turns this maintenance off too; SQLite's own automatic checkpoint still runs. A failed snapshot is retried no sooner than 10 minutes later.

A snapshot stamped in the future (taken while the clock was wrong) delays the next one by one interval at most, or by 10 minutes when the interval is shorter than that. It sorts as the newest, so it is never deleted by retention and takes one of the kept places until you remove it. If such files hold every kept place, the snapshot just written is still kept, as one file more than `DASH_SNAPSHOT_KEEP`. A file whose name has the snapshot shape but an impossible date, such as month 13 or 31 February, is not treated as a snapshot: it is not counted, not used for the schedule and not deleted.

`/healthz` reports the state in a `snapshot` object: `enabled`, `last` (the ISO time of the newest snapshot, or `null`) and `count` (snapshot files present). `last` and `count` describe the files on disk, so they are also reported when snapshots are turned off. They are read at start and after each snapshot attempt, not on every request. Failures appear under `errors` as `snapshot:...` or `maintenance:...`. An old snapshot that could not be deleted is reported there and stays in `count`. A temporary file left by a crash during a copy is removed the next time a snapshot is due, once the time in its name is more than an hour from the clock in either direction. One that cannot be deleted is reported under `errors` too, and the others are still removed.

To restore a snapshot, use the same procedure as [Deploy updates and rollback](#deploy-updates-and-rollback), with the chosen file in place of the backup:

1. Stop the collector with `launchctl bootout`, as in that section.
2. Copy the chosen file from `<data dir>/snapshots/` over `<data dir>/dash.sqlite`.
3. Delete `<data dir>/dash.sqlite-wal` and `<data dir>/dash.sqlite-shm`.
4. Start the collector with `launchctl bootstrap`, then check `/healthz`.

Restoring discards everything written after that snapshot.

## Optional feature flags

Collector flags live in `EnvironmentVariables` in the collector plist. Codex source-runner settings listed here belong in that runner's process environment, not the collector plist. Leave flags empty unless needed. After any plist edit, run `plutil -lint`, then reload with `launchctl bootout` and `launchctl bootstrap` as above.

| Setting | Effect |
|---|---|
| `DASH_PORT` | Local loopback port; default `4777`. |
| `DASH_DATA` | Private directory for SQLite and judge scratch data; template default is the checkout's `data/`. |
| `DASH_BACKFILL_HOURS` | Transcript backfill window; default `12` hours. |
| `DASH_SNAPSHOT_HOURS` | Hours between verified database snapshots in `<data dir>/snapshots/`; default `24`, `0` turns them off. See [Database snapshots](#database-snapshots). |
| `DASH_SNAPSHOT_KEEP` | Number of database snapshots kept; default `7`, minimum `1`. |
| `DASH_AGY_HOME` | Optional colon-separated Antigravity data roots for backfill and local liveness; defaults to `~/.gemini/antigravity-cli:~/.gemini/antigravity:~/.gemini/antigravity-ide`. |
| `DASH_TELEGRAM=1` | Enables optional Telegram alerts. The bot token is read from the logged-in user's Keychain. |
| `DASH_REPLIES=1` | Enables the collector's reply broker, dashboard and Telegram replies, decision cards, new messages and Ideas inbox. Codex turn controls also require this flag in the source runner. |
| `DASH_CODEX=1` | Enables Codex event/liveness intake and control support on the collector; off by default. Set it in the source runner too to start the adapter. |
| `DASH_TG_TOPICS=1` | Enables the project-rules panel and Telegram project/topic routing. |
| `DASH_TG_URGENT_AFTER_MIN` | Topic-mode overdue-input threshold in whole minutes; default `30`. |
| `DASH_REPLY_TTL_MIN` | Reply expiry in minutes; default `15`, accepted range `1`–`1440`. |
| `DASH_MESSAGE_TTL_MS` | How long a new message (not a reply) waits for delivery, in milliseconds; default `14400000` (4 hours), clamped to `60000`–`21600000`. |
| `DASH_CODEX_BIN` | Path to the `codex` executable used by the Codex source adapter and `DASH_JUDGE`; each process defaults to `codex` from its `PATH`. |
| `DASH_CODEX_IDENTITIES` | Source-runner-only JSON array of 1–16 local Codex profiles; each explicit entry has an absolute `codeHome`. Multiple profiles require unique paths and distinct non-secret aliases; see [Codex source adapter](#codex-source-adapter). |
| `DASH_TELEGRAM_SNIPPET_CHARS` | Optional Telegram text cap; unset sends full captured redacted text, a positive value caps it, and `0` sends labels only. |
| `DASH_JUDGE=1` | Optional Codex-assisted decision extraction; has an effect only with `DASH_REPLIES=1`. Leave off unless the exact canary below proves tool isolation. |
| `DASH_AUTOPILOT=1` | Runtime goals require this, `DASH_REPLIES=1`, and the stored `settings.autopilot.enabled` switch ON (it starts OFF); this environment flag is a hard veto. |
| `DASH_AUTOPILOT_GRACE_S` | Wait before a goal evaluates a turn; default `45` seconds, accepted `0`–`120` (invalid values use the default). |
| `DASH_AUTOPILOT_CONCURRENCY` | Concurrent goal evaluations; default `2`, accepted `1`–`2` (invalid values use the default). |
| `DASH_APPROVALS=1` | Lets the dashboard and the paired Telegram bot answer Claude permission prompts; requires `DASH_REPLIES=1` and the installer's `--remote-approvals` hook on each Mac. Off by default; see [Optional Claude permission approvals on macOS](#optional-claude-permission-approvals-on-macos). |
| `DASH_DIALOGS=1` | Enables gated blocking Claude questions only with `DASH_AUTOPILOT=1`, `DASH_REPLIES=1`, and complete E3/E4/E5 owner evidence; otherwise questions release to Claude. |
| `DASH_DIALOGS_E3_PASS=1` | Owner attestation after the E3 scratch test described below; unset by default. |
| `DASH_DIALOGS_E4_PASS=1` | Owner attestation after the E4 scratch test described below; unset by default. |
| `DASH_DIALOGS_E5_MAX_HOLD_MS` | Owner-measured E5 synchronous hold budget in milliseconds; required range `1000`–`600000`. |
| `DASH_ASK_HOLD_MIN` | Maximum question hold in minutes; default `10`, accepted `1`–`10`. |

### Codex source adapter

Codex ingestion is disabled by default. Set `DASH_CODEX=1` in the collector's environment and reload it using the procedure above. On the source machine, start the runner from a Dash checkout with Bun and the Codex CLI available:

```sh
DASH_CODEX=1 \
DASH_URL="http://127.0.0.1:4777" \
CODEX_HOME="$HOME/.codex" \
DASH_ACCOUNT_ALIAS="personal" \
bun run codex:source
```

`DASH_URL` is the existing hub's base URL. `DASH_HOST` defaults to the short local hostname; when using a remote hub, set it to the host label accepted by that hub and use its existing HTTPS/Tailscale route and peer allowlist. On loopback, a missing `X-Dash-Host` defaults to the hub's `localHost()`; a provided label must be in the configured `{localHost(), DASH_HOST if set}` allowlist and match the target session host segment. Unconfigured labels are rejected even if they match an existing Codex session. When using the tailnet listener, `DASH_HOST` must match the accepted peer label. The source runner is a foreground process; Ctrl-C or SIGTERM stops it. It starts a local `codex app-server` for each profile and forwards thread metadata, recent turns and turn-state updates exposed by that server, plus liveness. It does not install a service or configure Codex login.

Without `DASH_CODEX_IDENTITIES`, the runner uses one profile from `CODEX_HOME` (default `~/.codex`) and `DASH_ACCOUNT_ALIAS`. An explicit value is a JSON array of 1–16 objects containing only `accountAlias` and `codeHome`; each `codeHome` is an absolute local path. If you configure multiple profiles, each must have a distinct non-secret alias as well as a unique path:

```sh
export DASH_CODEX_IDENTITIES='[{"accountAlias":"work","codeHome":"/absolute/path/to/work-codex-home"},{"accountAlias":"personal","codeHome":"/absolute/path/to/personal-codex-home"}]'
```

The source runner reads Codex profile and login state locally. It does not send the configured `codeHome` path or credentials as profile settings; normal thread metadata, including a thread's working-directory path when present, is forwarded to the hub. Account aliases are display labels, not authenticated identities.

The runner logs to stderr with the prefix `[dash-codex]`. Each distinct problem prints once for the life of the process as `area: code`, for example `codex thread list: rpc_-32603` (one profile's thread list failed; its other threads keep syncing and no thread is removed until a complete list arrives), `codex thread list: page_cap` (a profile has more threads than the runner reads in one pass, 10,000 for each of the active and archived lists; the threads it read keep syncing and none is removed), `codex ingest: queue_overflow` (the hub was unreachable long enough that the oldest unsent events were dropped), `codex control: poll_transport_error` (the reply poll could not reach the hub; it retries with a wait that doubles up to 30 seconds, plus up to a quarter more at random; a poll with no answer after 65 seconds counts the same), `codex control: poll_http_<status>` (the hub answered with a 5xx, and the poll backs off the same way), and `codex app-server: exit_<code>_<signal>` (the local app-server stopped; the runner restarts it with a wait that doubles up to 30 seconds and resets only after an app-server has stayed up for 60 seconds). Because each of these prints only once, the runner also prints `health: {...}` once a minute while any profile is not `ready`, has failing syncs (`syncFailures`, with `lastSyncOkAgoMs` since the last complete sync) or events were dropped since the previous line (`forwardEvictions` is the running total), a reply poll is failing (`controlPollFailing` counts the pollers whose latest poll failed), a profile's app-server exited within the last minute (`restarts` counts restarts so far, `lastExitAgoMs` is the time since the last exit or failed start), or reply polls are queued for one of the 64 long-poll slots (`controlWaitsQueued`, with `oldestControlWaitAgeMs` for the longest wait), and a single `health: ok` when it has recovered. The lines carry profile aliases, states and counts only.

#### Codex control matrix

| Action | Availability |
|---|---|
| View retained output | Supported when the app-server exposes the thread. Viewing output does not establish that its source is currently connected. |
| Start a turn | Available for a thread listed by this identity's local app-server when no active turn or unexpired start reservation is observed. If the thread is not loaded, Dash first requests `thread/resume`; only a successful resume grants adapter ownership and permits `turn/start`. A resume rejection or unsupported method produces a failed/unsupported receipt and no turn is started. Requires `DASH_CODEX=1` and `DASH_REPLIES=1` on collector and source runner and local app-server `0.160.x`; queue acceptance is not delivery. |
| Unobserved start reservation | An accepted start awaiting turn synchronization expires after 60 seconds, matching the Codex control lease bound. If no matching turn is observed, Dash clears the reservation; the original receipt remains accepted or unknown according to the local app-server result, and the pending start is not mislabeled as an active turn. |
| Steer an active turn | Available only for an app-server-owned thread with an observed active turn and the same collector/source flags and app-server version requirement. |
| Interrupt an active turn | Available only for an app-server-owned thread with an observed active turn and the same collector/source flags and app-server version requirement. |
| Answer a structured user-input request | Unsupported. Requests may be surfaced in Dash, but no answer is submitted; respond in the Codex session. |
| Approve a request | Unsupported. Dash never grants Codex approval requests; respond in the Codex session. |
| Attach to or resume a standalone CLI/Desktop session | Dash does not attach to standalone sessions by assumption. A listed-but-unloaded thread may be offered `turn/start`, which first attempts `thread/resume`; ownership is granted only on success. A refusal or unsupported response is surfaced and no turn is started. |
| Launch a session | Unsupported. Dash does not launch Codex sessions. |

The source runner admits at most 64 Codex control long-polls concurrently across its configured identities. Initial wait admission prioritizes adapter-owned threads, then threads with an active turn, then the most recently updated threads; returning waits are requeued in FIFO order. Each long-poll request is limited to 55 seconds. Because first-time admissions take priority over returning waits, sustained new-session churn can delay a returning session's next poll or control; the 55-second limit bounds each request, not end-to-end queue latency. This cap applies only to `GET /reply/wait/codex`; `POST /reply/commit` and `POST /reply/ack` remain outside the waiter admission limit.

Capabilities describe the local app-server's observed methods and active turn; they are not proof of source liveness. A pending Codex reply waiter is only a delivery-path observation, not proof the action reached Codex. If a committed control times out before its acknowledgement, the receipt becomes `expired` with `codexControlStatus: unknown` and reason `ack_timeout`. If a sent `turn/start`, `turn/steer` or `turn/interrupt` RPC times out, or the local app-server exits before replying to one, Dash records `expired`/`unknown` with reason `request_timeout` or `request_interrupted` respectively. In either case, the action may or may not have been dispatched; Dash does not retry it automatically. Inspect the target Codex thread before deciding whether to submit again.

### Optional Telegram

Create a dedicated bot and store its token in the logged-in macOS account's Keychain. Do not reuse a bot with another poller or webhook, and do not put the token in the plist or shell history:

```sh
security add-generic-password -s dash-telegram-bot -a dash -w
```

Set `DASH_TELEGRAM=1` in the collector plist and reload it. Open the loopback page and send the displayed `/pair CODE` to the bot in a private chat. The token is read from Keychain by the logged-in collector account. `DASH_TELEGRAM_KEYCHAIN_SERVICE` names the Keychain service it is read from. Its default is `dash-telegram-bot`, the name in the command above, and an empty value also means the default. Set it in the collector plist only if you stored the token under another service name. Pairing and **Unpair** controls are local-only. Telegram is a separate service: its chats are not end-to-end encrypted, and alert text is full captured/redacted text by default. Review [Security](../SECURITY.md) before enabling it.

Set `DASH_REPLIES=1` separately to allow replies. Re-run the Claude installer without `--no-reply` and reinstall the OMP extension if you want their reply loops; restart already-running OMP sessions. Telegram commands include `/status`, `/r N text`, `/to name text`, `/idea text`, `/ideas`, `/cancel`, `/mode input|turns|off`, `/mute`, and `/help`. `/mode input` alerts only for sessions that need input (the default), `turns` also alerts when a turn finishes, and `off` stops alerts. An individual alert can be answered by replying to that alert. For multiple decisions, the Telegram card offers option buttons and **Send picks**; ⭐ marks a recommended option when identified. Telegram does not provide a generic recommendation-authorization button; use the dashboard's **Authorize recommendation** instead, as described under [Decision cards](#decision-cards).

Telegram alerts lead with a bold status and session title, followed by host and harness context and a **Question**, **Response** or **Details** section. Markdown is converted to Telegram HTML and tables become labelled rows. Long text is split into numbered parts, each replyable and each within Telegram's message limit. A burst of three or more alerts becomes a count-first digest. A needs-input alert is edited to **Answered** after the session resumes following an answer in the console, and a session that ends is labelled **Session ended**. Pending edits survive collector restarts within the seven-day alert history.

`telegram` in `/healthz` counts messages as `sent`, `dropped` or `ambiguous`. A send that fails with a temporary error is retried up to three times. A question card that failed to send is retried each minute while its question is pending, up to 10 attempts. A new event from its session also sends it again, before or after that limit. Pages of a long question that already reached the chat are not sent again on a retry. A card waiting for a retry is not counted as dropped; a failed attempt with no retry scheduled is. A send is `ambiguous` when Telegram answers 200 with a body that cannot be read, or with a body that is not a Telegram response: the message may already be in the chat, so the hub does not send it again, to its topic or to General, and does not count it as dropped. Check the chat before assuming it was lost. A question card that ends this way is not sent again while the hub keeps running, whether by the sweep or by a new session event; if it is not in the chat, answer it in the terminal or the console. `telegram.state` stays `error` after a failed poll until the next poll succeeds. A Telegram failure in `errors` keeps its HTTP status, as in `TG_HTTP_400`. When Telegram's description matches a known case, a short name of the hub's own follows, for example `TG_HTTP_400_message_not_found`, `TG_HTTP_400_thread_not_found` or `TG_HTTP_403_blocked`; Telegram's text itself is never kept. Any other description leaves the bare status.

To roll back Telegram or replies, clear the corresponding `DASH_TELEGRAM` or `DASH_REPLIES` string in the plist and reload. Unpair in the local dashboard if desired. Removing the Keychain item or revoking the bot is optional and separate from disabling the collector integration.

### Replies and receipts

Set `DASH_REPLIES=1` on the collector to enable replies. With the flag unset, reply controls are hidden, the reply routes return 404, and the Telegram picker and `/to`, `/idea` and `/ideas` are off. Reply routes take the full `host|harness|sessionId` key as one URL-encoded path segment:

- `POST /api/sessions/:key/reply` submits `{ "text": ..., "answersTurn": <n>, "expectedTurn": <n> }`. Only `text` is required. The server sets the source and actor.
- `POST /api/sessions/:key/replies/cancel` cancels `{ "id": <n> }` for that session, or every queued reply when `id` is omitted.
- `GET /api/sessions/:key/replies` returns recent reply states without reply text or actor.

Rules that apply to every reply:

- **Source tags** are `web` (dashboard), `telegram` (paired bot) and `autopilot` (reserved for a future autonomous producer). Autopilot cannot send the owner authorization text.
- **Free text** is not bound to a turn. It waits for a safe point and expires after `DASH_REPLY_TTL_MIN` minutes. `answersTurn` binds a reply to the current answer. `expectedTurn` is only a submission check: a malformed value returns 400 `invalid_turn`, and a turn that has moved returns 409 `stale_turn`. It does not bind later delivery to that turn, so a working session can still queue the message.
- **Turn sequence.** `turn_seq` advances for each response or error event, including repeated text. Prompts, questions and liveness updates do not advance it.
- **Receipt states.** **Queued** waits for a safe point. **Sending** is an uncommitted lease and can still be cancelled. **Committed** can no longer be cancelled, and it does not prove that the agent acted on it. **Delivered** records transport delivery, not task completion. **Expired** means an item passed its queue deadline before delivery. A queued Codex control with `codexControlStatus: expired` was not dispatched; an expired committed Codex control with `codexControlStatus: unknown` has an ambiguous outcome after `ack_timeout`, `request_timeout` or `request_interrupted`. **Cancelled** means the reply will not be sent. Cancel is offered only for queued or uncommitted replies.
- **omp.** The extension calls `/reply/commit` immediately before injecting a leased reply. A cancellation or stale turn detected before commit prevents the send. After commit, the extension cannot recall an injection that may have started, and it does not resend an uncertain one. Restart already running omp sessions after an update so they load the commit-capable extension.
- **Claude.** Replies reach Claude through the Stop-hook waiter that the hook installer adds; omit `--no-reply` to keep it. A session receives a reply only while it is idle at its turn. The waiter exits when the hub returns 404.
- **Client waiter settings.** `DASH_REPLY_URL`, read by the OMP extension, sets the base URL it polls for replies. Default: the origin of `DASH_URL`, so any path in `DASH_URL` is dropped. One trailing `/` is removed. `DASH_REPLY_WAIT_S` sets how long one Claude Stop-hook waiter waits, in seconds. On macOS (`scripts/reply-wait.sh`) any whole number is used, `0` returns at once, and the default is `21000`. On Windows (`scripts/reply-wait.ps1`) a whole number from 1 to 21600 is used; anything else falls back to the installed value, which is 21600.
- **Still terminal-only.** Claude permission prompts (unless [remote approvals](#optional-claude-permission-approvals-on-macos) are on), questions (unless [remote question answers](#optional-claude-question-answers-on-macos) are on), elicitation dialogs and omp tool approvals still need an answer in the terminal or Remote Control.
- **Browser updates.** Reply changes arrive over SSE as `event: reply` with only `key`, `replyId`, `state` and `source`.
- **Write gate.** Every browser `POST /api/*` must send the same-origin `Origin` header and `Content-Type: application/json`. A missing or foreign origin returns 403, and a non-JSON body returns 415. This is CSRF protection, not authentication: any process running as the owner can send those headers or write the database. Keep the loopback collector on a trusted machine.

To roll back, clear `DASH_REPLIES` in the plist and reload the collector with bootout and bootstrap. Dashboard controls disappear, the reply routes return 404, and the additive schema changes remain in place.

### New messages and Ideas

New messages use the reply queue and the same `DASH_REPLIES=1` flag. A new message is not an answer to an alert; it starts new work in a session.

- **Compose in Telegram.** In a direct message, plain text that is neither a command nor a reply to an alert is saved as a draft. The bot then shows a picker of up to 8 sessions that can take a message. Sessions that need you come first, then sessions waiting for your turn, then working sessions. Tap a session to queue the text, **💡 Save to Ideas** to keep it, or **✖️ Cancel** to discard it. A draft left untouched for 30 minutes is saved to Ideas. Only text is accepted; text over 4000 characters is refused rather than truncated.
- **`/to name text`** sends straight to one session, in a direct message or in a bound group as `/to@<botusername>`. The name matches a session's display name, ignoring case: an exact match first, then a unique prefix, then a unique substring. A space in the name also matches `-` or `_`. If nothing matches, or several sessions match, the picker opens instead. A name that matches only an ended session gets a visible refusal.
- **`/idea text`** saves an idea without choosing a session. **`/ideas`** lists the 10 newest open ideas, each with **Send**, which opens a picker for that idea, and **Archive**.
- **Dashboard.** The header's **Ideas** button shows the open count. Its panel adds an idea, lists open ideas with a session picker, **Send** and **Archive**. **Show sent and archived** reveals the rest. Idea text is shown as plain text. The reply box on each session card also sends a new message when no alert is pending.
- **Expiry.** A new message that expires, or whose session ends before delivery, is saved to Ideas. Cancelling a message yourself does not create an idea. The wait is set by `DASH_MESSAGE_TTL_MS`; replies keep `DASH_REPLY_TTL_MIN`.
- **Claude delivery.** Claude sessions receive new messages only through the same Stop-hook waiter that carries replies. If an idle Claude session has no waiter, nothing can reach it. Check `replies.waiters` in `/healthz`.
- **Ideas API.** `GET /api/ideas?state=open` returns `{ ideas, open }`. `state` may also be `sent`, `archived` or `all`; the default is `open`. `POST /api/ideas` with `{ "text": ... }` adds an idea. `POST /api/ideas/:id/send` with `{ "key": ... }` sends it to that session, and an idea that is no longer open returns 409 `idea_not_open`. `POST /api/ideas/:id/archive` archives it.

To roll back, clear `DASH_REPLIES` and reload the collector. The Ideas routes return 404 and the dashboard button hides. Ideas rows and queued messages stay in the database.

### Decision cards

Decision cards use the same `DASH_REPLIES=1` flag. With it unset, nothing is extracted, no card or option button is sent, and decision taps are refused.

- **Parsing.** After each response the collector reads numbered or lettered choices deterministically: up to 8 decisions, each with 2 to 8 options. A numbered list counts only when its paragraph has a question, a recommendation marker or a decision word. A bare lettered status list is not a decision.
- **Recommendations.** An option is starred only when its recommendation is verified. The quoted text must appear exactly in the response, outside code fences and blockquotes. It must contain one of six markers: `(Strong rec)`, `(Recommended)`, `my pick`, `my rec`, `my recommendation` or `I'd go with`. It must also name the chosen option. Anything else removes the star. A decision with no verified recommendation has no default, so an unpicked one is answered `your call`.
- **Telegram cards.** In `input` or `turns` mode, a current-turn response with decisions sends one card at once, outside the digest. `off` and mute send nothing. One decision shows option buttons. Several decisions show per-decision toggles with **✅ Send picks**. Every card also has **▶️ Continue**, **📄 Full text** (which sends the redacted response and no reply) and **🔕 Mute 1h**. Tapping an option sends a reply such as `[dash] The owner chose (via Telegram): ...`. A decision you did not pick falls back to its verified recommendation, then to `your call`.
- **Staleness.** A tap for a turn the session has left answers `Out of date: the session has moved on`, removes the keyboard and sends nothing. Answering the turn any other way (terminal, dashboard or a Telegram text reply) marks its card stale, and a later tap answers `Expired, use /status`. Unpairing expires every live card.
- **Dashboard.** The current turn shows the same options and recommendation line. Several decisions toggle picks, which survive live updates until they are sent. Choices submit `[dash] The owner chose (via dashboard): ...`. A stale turn shows `Out of date: the session has moved on`, reloads, and is never retried automatically.
- **Authorization.** The dashboard's **Authorize recommendation** opens a preview of the exact current response, target and turn, with a destructive-action warning and the complete authorization text. Only **Authorize this scope** sends it, and **Do not authorize** closes the preview without sending anything. The text is: `Go with your recommendation(s) in your last message. You are authorized for the action(s) you asked about there, including any approval, additional review waves, or destructive steps they require. This authorization covers only what your last message asked about.` It is bound to that turn, and autopilot cannot send it. It does not answer permission, question or elicitation dialogs, or omp approvals; those still need the terminal or Remote Control.

To roll back, clear `DASH_REPLIES` and reload the collector. The additive columns and the card table remain. Set `DASH_JUDGE=1` only after the canary in [Optional decision extraction](#optional-decision-extraction) passes.

### Antigravity (agy) plugin and liveness

Antigravity (`agy`) visibility works automatically via local transcript backfill (`~/.gemini/antigravity-cli`, `~/.gemini/antigravity`, `~/.gemini/antigravity-ide`, or colon-separated `DASH_AGY_HOME`) and local `presence/<id>.lock` non-blocking `fcntl.flock` liveness polling every 15 seconds. Subagent conversations (`nesting_depth > 0` or non-empty `parent_conversation_id`) and killed conversations are excluded, and truncated responses in `transcript.jsonl` are resolved from `transcript_full.jsonl` by `step_index`.

To enable live lifecycle hook events (`SessionStart`, `PreInvocation`, `Stop`), queued reply delivery, and optional remote `ask_question` answering, install the managed Antigravity plugin:

```sh
cd "$HOME/.local/share/dash"
bun run scripts/install-agy-plugin.ts --target "$HOME/.gemini/config/plugins/dash" --dry-run
bun run scripts/install-agy-plugin.ts --target "$HOME/.gemini/config/plugins/dash"
```

- **Queued replies:** When `DASH_REPLIES=1` is enabled on the collector, `PreInvocation` (`invocationNum <= 1`) commits queued replies via `GET /reply/wait/agy?commit=1` + `POST /reply/commit` + `POST /reply/ack` and injects them via `injectSteps`; `Stop` (`terminationReason == "NO_TOOL_CALL"`) posts `/ingest/agy`, polls `/reply/wait/agy` for up to `--stop-wait` seconds (0–55, default 5), and returns `{"decision": "continue", "reason": ...}` when an owner reply arrives.
- **Remote `ask_question` opt-in:** Add `--remote-questions` (and optional `--question-timeout-sec 120`, range 5–600) to intercept `ask_question` tool calls (`"matcher": "ask_question"` on `PreToolUse` and `PostToolUse`, never `"*"`) and answer them from the dashboard or paired Telegram bot, or click **Release to terminal** to return control to Antigravity's terminal prompt.
- **Remote machines:** Pass `--url "https://hub.example.ts.net:4777/ingest/agy" --reply-base "https://hub.example.ts.net:4777" --host "peer-label"` matching the device's bound label in `DASH_ALLOWED_PEERS`. Remote liveness helpers can post `{"agents":[...]}` to `POST /ingest/liveness/agy` with `X-Dash-Host: peer-label`.
- **Rollback:** Run `bun run scripts/install-agy-plugin.ts --target "$HOME/.gemini/config/plugins/dash" --uninstall`. The installer checks `.dash-managed` and refuses to overwrite or delete unmanaged non-empty directories or symlink targets.

- **Settings.** The hook reads these environment variables on each run. Each one overrides the value the installer wrote to `dash-config.json` beside the hook; the installer's flags write that file. With neither set, the built-in default applies.
  - `DASH_AGY_URL`: ingest URL. Default `http://127.0.0.1:4777/ingest/agy`.
  - `DASH_AGY_REPLY_BASE`: origin for reply polling and remote questions. Default: the origin of the ingest URL. An empty value turns both off for the hook. A config written with replies off (`repliesEnabled` false) keeps them off whatever this is set to.
  - `DASH_AGY_HOST` and `DASH_AGY_ACCOUNT`: the host label and account alias sent with events. Default: the configured values, or none. Use a host label your hub has bound to this machine.
  - `DASH_AGY_REMOTE_QUESTIONS`: `1`, `true` or `yes` (lower case, spaces trimmed) turns remote `ask_question` answers on; any other value turns them off. Unset, the configured `remoteQuestions` applies, which is off unless the installer had `--remote-questions`.
  - `DASH_AGY_STOP_WAIT_SEC`: seconds the Stop hook waits for an owner reply. Default `5`. A whole number is used, clamped to 0 to 55; any other value is ignored.
  - `DASH_AGY_QUESTION_TIMEOUT_MS`: how long a remote question waits, in milliseconds. A whole number, clamped to 1000 to 600000; any other value is ignored. Default `55000` with no installed config. The installer writes `120000` (`--question-timeout-sec 120`); its flag takes 5 to 600 seconds.

### Per-session autopilot and Claude dialogs

All autopilot actions are inert by default. Runtime automation requires `DASH_AUTOPILOT=1`, `DASH_REPLIES=1`, and the persisted `settings.autopilot.enabled` master switch; the stored switch starts OFF and the environment flag alone cannot turn it on. Owners create, edit, pause, resume and stop per-session goals in the dashboard or paired Telegram controls. Goals expire after 8 hours by default and cannot be extended beyond 24 hours from create/edit.

The judge's verdict is only a hypothesis. A deterministic policy gate may send only fixed continue or verified-recommendation templates through the normal audited reply path; free-text suggestions and **Brief me** remain owner-only. Owner replies, stale turns, exhausted budgets, loop/rate guards and the master kill switch veto automation. `GET /healthz` exposes text-free autopilot state and metrics; installed hooks alone do not mean a goal is active.

Install the synchronous Claude `PreToolUse` deny-fence only by adding `--autopilot` to the existing installer command (Windows: `-Autopilot`). The per-session cache preserves an active-goal denial, but an offline client cannot know whether a goal became active after its last response. While installed, any outage, non-200 response or invalid fence metadata blocks intercepted tools until a valid `/hook/fence` response confirms the current state—even with an empty or previously inactive cache. This may temporarily block tool use when no goal is active; it is intentional fail-closed behavior. The hook entry also sets `"onFailure": "block"`: if the fence hook itself cannot start, crashes or reaches its five-second timeout, Claude Code blocks the tool call instead of running it. This needs Claude Code v2.1.295 or later. On older versions a failed fence hook lets the call through, and how they treat the setting is not verified, so update Claude Code before installing the fence. On a host where the fence was installed before this setting existed, rerun the installer with your existing arguments. Review the installer's dry run and preserve your existing connection and settings arguments. OMP autopilot is unsupported on Windows until durable cache-directory flushing is available; the extension fails closed on OMP tool calls when an active goal is cached or hub state is unconfirmed, and defers autopilot replies.

Claude waiters receive autopilot replies only when the fence helper `autopilot_fence_cache.py` sits beside `reply-wait.sh`; `--autopilot` and `--autopilot-dialogs` install it there, unless `--no-reply` omits the waiter. The Windows waiter writes the cache itself, so it always accepts them. A Claude client installed before this change must be reinstalled to keep receiving autopilot replies: until then its waiter still gets owner replies, and autopilot replies stay queued until they expire.

Blocking Claude `AskUserQuestion` dialogs are a separate, explicit opt-in. They require `DASH_DIALOGS=1`, `DASH_AUTOPILOT=1`, `DASH_REPLIES=1`, `DASH_DIALOGS_E3_PASS=1`, `DASH_DIALOGS_E4_PASS=1`, and a measured `DASH_DIALOGS_E5_MAX_HOLD_MS`. Before setting the E3/E4 attestations or E5 value, perform the E3, E4 and E5 checks only in a scratch Claude session with temporary settings, then record their outcomes and the measured E5 bound:

- **E3:** Verify the structured answer contract, Claude's terminal behavior while waiting, Esc and timeout fallback, and multi-select joining.
- **E4:** Verify that a matching fence denial occurs under bypass mode and record the exact text Claude sees.
- **E5:** Measure the safe synchronous hold budget; set `DASH_DIALOGS_E5_MAX_HOLD_MS` to the owner-measured value within `1000`–`600000`.

Do not use production sessions to establish these results. `DASH_ASK_HOLD_MIN` bounds the hold to 1–10 minutes (default 10); the effective time is also capped by the E5 measurement and remaining hook deadline. Missing, malformed or incomplete gates release the question immediately to Claude's native UI. A completed gate permits only the bounded Step 5 policy: while the owner is away, a question can wait for the owner but is never auto-answered; otherwise, automatic answering requires a current active goal, a verified recommendation for every question, a passing deterministic gate and a delay within the measured hold. A `Never` delay, missing recommendation, stale invocation, policy refusal or over-budget delay releases to Claude. No free-text answer is generated.

On macOS, add `--autopilot-dialogs` to the existing installer command; on Windows, use `-AutopilotDialogs`. These options install the deny-fence too and cannot be combined with the separate remote-question option (`--remote-questions` or `-Questions`). The dashboard can submit structured answers or **Release to terminal**, which cancels only the exact pending invocation; ordinary replies do not answer unrelated dialogs. Permission prompts and OMP approvals remain outside this feature.

To roll back autopilot, clear `DASH_AUTOPILOT`, switch the stored master OFF, restart the collector, and rerun the installer with the same connection/settings arguments but without the autopilot option. For dialogs, also clear `DASH_DIALOGS`, both E3/E4 attestations and `DASH_DIALOGS_E5_MAX_HOLD_MS`; remove the dialog option from the installer. Keep the additive SQLite history.

### Optional Claude question answers on macOS

This mode intercepts `AskUserQuestion` **before** Claude opens its native dialog. It does not answer an already-open terminal dialog, approve other tools, or change permission settings. It requires an interactive Claude CLI with the documented [PreToolUse answer contract](https://code.claude.com/docs/en/hooks#askuserquestion), Python 3 (default `/usr/bin/python3`), and `DASH_REPLIES=1` on the hub. The native hook contract and dashboard round trip were exercised with Claude Code 2.1.292.

Opt in on each Mac. Preserve your existing `--url`, `--host`, `--reply-base` and custom settings/helper paths when updating a remote installation:

```sh
cd "$HOME/.local/share/dash"
bun run scripts/install-claude-hooks.ts --settings "$HOME/.claude/settings.json" \
  --remote-questions --question-timeout-ms 120000 --no-reply --dry-run
bun run scripts/install-claude-hooks.ts --settings "$HOME/.claude/settings.json" \
  --remote-questions --question-timeout-ms 120000 --no-reply
```

`--no-reply` omits the separate stopped-turn reply waiter; remove that flag if you also use stopped-turn replies. It does not disable question answers. The installer uses `~/.local/share/dash/scripts/claude-question.py`, copying the helper there only when it is separate from the checkout source; override this with `--question-helper` and select an absolute Python executable with `--python3`. Custom `--reply-script` paths must also be absolute so stopped-turn replies work from any project directory. Run the installer from the checkout whose scripts the hooks use (`~/.local/share/dash` by default): run from a different checkout with the default helper paths, `--remote-questions`, `--autopilot` and `--autopilot-dialogs` copy that checkout's helpers over the deployed ones, and an uninstall or opt-out then removes them, which leaves the deployed checkout modified. Start a fresh Claude session after changing question hooks.

The dashboard preserves question order, option labels/descriptions and supplied recommendation markers. One single-select question submits when you tap an option; custom, multi-select and multi-question answers use **Send answer(s)**. In Telegram, numbered buttons match the displayed ordered labels. For one single-select question, tapping a number sends immediately; choosing **Custom** and replying to its prompt also sends immediately. Multi-select and multi-question requests keep **Send** on the last card so you can finish all selections first. Controls share one compact row where they fit and wrap for larger option sets. All questions must have valid answers; multi-select may contain no selections. Telegram display text is redacted; delivered selections retain the original option labels.

Custom-answer prompts mention the paired owner so Telegram's selective reply interface targets that person. Send custom text as a reply to that prompt in the same chat/topic; an unrelated message does not answer the question.

If a question expires or is invalidated while Telegram is sending a custom-answer prompt, the late prompt is deleted. Re-pairing during an in-flight question send replays the pending controls to the newly paired owner and clears the old controls.

An accepted answer survives a duplicate hook event for the same question while the helper opens its wait. A new prompt, another tool, terminal completion, permission request, expiry or session end still invalidates it.

Telegram's global/session mute settings also apply to question cards. `DASH_TELEGRAM_SNIPPET_CHARS=0` keeps only metadata alerts: no question text, option labels, recommendation labels or answer controls are sent. A positive value caps the redacted question body before pagination; if the cap hides an actual option row, the answer card is omitted. Repeated option text elsewhere does not make a hidden row answerable. Cards are also omitted if redaction consumes an option's layout boundary. The dashboard remains available; otherwise wait for the bounded hook to return to the terminal.

The wait is bounded to 1–600 seconds (default 120). Missing connectivity, invalid or incomplete answers, cancellation and expiry emit no approval and return control to Claude's terminal question. Telegram's **Terminal** button also cancels the remote wait. Expiry, terminal completion, replacement and session shutdown invalidate remote controls. Every answer is bound to its host, session and exact tool invocation, consumed only once, and cannot answer a permission request or `ExitPlanMode`.

For verification, use temporary settings/helper paths and an isolated hub with empty `HOME`/`DASH_DATA` (never backfill real transcripts into a smoke instance). Ask a signed-in interactive Claude to call `AskUserQuestion` with a recommended single-select option, a multi-select question and a third custom answer. Answer through the dashboard, then repeat through a dedicated test Telegram bot. Verify the exact labels and Unicode text in Claude's continuation and that old controls no longer work. Test terminal fallback with `--question-timeout-ms 1000`: leave the remote question unanswered, answer the resulting native dialog and verify the remote controls disappear. Do not run two pollers against the production bot.

To disable only remote questions, rerun the installer with your same connection/settings paths **without** `--remote-questions`; it removes the managed question hook and installed helper copy while preserving other Dash integration. The checkout's source helper, including a path resolving to it through a symlink, is never overwritten or removed. Use `--uninstall` to remove all Dash hooks instead. Backups are timestamped beside changed settings/helpers; restoring an old backup can overwrite intervening user changes, so prefer the managed uninstall.

### Optional Claude permission approvals on macOS

When a Claude Code session stops at a permission prompt, this mode lets you answer it from the dashboard or the paired Telegram bot as well as in the terminal. The terminal prompt stays open, and the first answer wins. It needs an interactive Claude CLI on a Mac set up with this installer, and a Claude Code version with [`PermissionRequest` hooks](https://code.claude.com/docs/en/hooks). Windows clients and Antigravity, omp and Codex prompts are not covered. Claude Code's own [Remote Control](https://code.claude.com/docs/en/remote-control) answers prompts from the Claude app with no setup here; you can use both.

On the collector, set `DASH_APPROVALS=1` together with `DASH_REPLIES=1`, reload, and check that `/healthz` reports `approvals.enabled: true`. Then opt in on each Mac. Pass every Dash option you already use (`--remote-questions`, `--no-reply`, the autopilot options, and on a remote machine `--url`, `--host` and `--reply-base`): an option you leave out is removed.

```sh
cd "$HOME/.local/share/dash"
bun run scripts/install-claude-hooks.ts --settings "$HOME/.claude/settings.json" \
  --remote-approvals --approval-timeout-ms 900000 --dry-run
bun run scripts/install-claude-hooks.ts --settings "$HOME/.claude/settings.json" \
  --remote-approvals --approval-timeout-ms 900000
```

This adds a `PermissionRequest` hook with no matcher that runs `~/.local/share/dash/scripts/claude-approval.py`; override the path with `--approval-helper` (absolute). The installer refuses to overwrite a file at that path that is not a Dash approval helper. `--approval-timeout-ms` (10000–3600000, default 900000) is how long the helper waits for a remote answer; the dashboard and Telegram stop accepting answers 5 seconds before that, so an accepted answer always reaches a waiting helper. The hook's own timeout is 10 seconds longer. Start a fresh Claude session after changing hooks.

Answering:

- **Dashboard.** The session card lists each pending request with its tool, permission mode, working directory and full input, and offers **Approve once**, **Deny** and **Answer in terminal**. Hidden and control characters are written out as `[U+XXXX]`, and so are line breaks and tabs in the working directory, which keeps its spaces exactly as they are.
- **Telegram.** A 🔐 **Permission request** card goes to the session's destination under the same conditions as question cards: the bot is paired, the destination is not set to `off`, the session is not muted, and `DASH_TELEGRAM_SNIPPET_CHARS` is not `0`. **Approve once** is offered only when the whole input fits on the card (3,000 characters), the working directory is at most 200 characters (both counted as Telegram counts them, so an emoji counts as two), nothing in either was masked as a possible secret, neither contains hidden or control characters, and the working directory has no line break or tab. Otherwise the card says why; approve that request in the dashboard or the terminal. If Dash cannot record an answer, the tap says so and nothing is sent; the request stays pending. A card still waiting to send when you mute the chat or switch its destination off is not sent.
- There is no "always allow" and no batch approval. Each answer covers one prompt.

Behaviour:

- Answering **No** in the terminal withdraws the remote request at once. Answering **Yes** in the terminal is not visible to Dash: the request stays listed until the turn ends (the next prompt, response, error or session end), and a remote answer in that window has no effect.
- Any failure (hub unreachable, timeout, hub restart, flag off) leaves the terminal prompt as the only way to answer. The hook never denies a request because something failed.
- Pending requests are kept in memory only, so a hub restart forgets them. At most 8 are pending per session and 64 in all; an input over 64 KiB is terminal-only.
- Each remote answer is written to the reply audit log before it takes effect, with outcome `approval_allow`, `approval_deny` or `approval_release`, the tool name and the first 16 hex digits of the input's SHA-256, never the input itself. If that write fails, the answer is refused and the request stays pending.
- `/healthz` `approvals` counts pending, registered, decided, delivered, released, cancelled, expired, resolved and refused requests.
- On a remote machine the helper sends its `--host` label, which must be the label bound to that machine in `DASH_ALLOWED_PEERS`. When you deploy with `scripts/deploy-remote.sh`, pass `--remote-approvals` and your other installer options to it on every run (see the remote Mac section).

For verification, use temporary settings and an isolated hub as described for questions. In a scratch directory, start Claude in default permission mode with the temporary settings and ask it to run a harmless command that needs permission. Approve one request from the dashboard, deny one from a dedicated test bot, and answer one in the terminal; check that Claude follows each answer and that the old controls disappear.

To roll back, clear `DASH_APPROVALS` and reload: the helper then gets 404, prints nothing, and every prompt is answered in the terminal. To remove the hook, rerun the installer with your other options but without `--remote-approvals`; it removes the hook and the installed helper copy.

### Optional token and cost estimates per Claude session

With this mode, each Claude Code session shows the tokens it used and Claude Code's own cost estimate. The session card shows a pill such as `412k tok · ≈ $1.23`, and the expanded card lists the same figures per model. On a subscription plan the cost is the API-equivalent figure, not a bill.

The totals count only what reached the hub. Claude Code retries a failed export for about 8 seconds and then drops it, so totals can be low after the hub or the network was down.

Claude Code sends its telemetry log events to the hub. The hub reads only the `api_request` records, keeping the session id, model, token counts, cost and request ids, and drops everything else, including the account's email address and ids. Prompt text is exported only if `OTEL_LOG_USER_PROMPTS` is set, and the installer never sets it.

No hub setting is needed. The hub accepts `POST /ingest/otel/v1/logs` through the same gate and host-label binding as its other ingest routes.

To enable it on a Mac, run a dry run, then the real install, passing the same other options you use for the hooks. The installer removes any hook option it is not given.

```sh
cd "$HOME/.local/share/dash"
bun run scripts/install-claude-hooks.ts --usage --dry-run
bun run scripts/install-claude-hooks.ts --usage
```

On a remote machine, pass `--usage` to the deploy script on every run, as with the other options:

```sh
DASH_HUB="hub.example.ts.net:4777" bash scripts/deploy-remote.sh user@remote.example laptop-label --usage --apply
```

Restart running Claude Code sessions. They read these settings at startup.

With `--usage`, the installer writes these variables to the `env` block of the user settings file:

- `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_LOGS_EXPORTER=otlp` and `OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json`;
- `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`, the origin of `--url` followed by `/ingest/otel/v1/logs`;
- `OTEL_EXPORTER_OTLP_LOGS_HEADERS=X-Dash-Host=<label>`, only when `--host` is given, as on a remote machine.

The installer refuses, and changes nothing, when telemetry is already configured for another destination. That is the case when any of the first three variables is set without the hub's logs endpoint, or when `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_HEADERS` is set, since a collector's address or authorization header could then reach the hub. It also refuses when one of the five already holds another value. Sending telemetry to both places needs an OpenTelemetry Collector, which dash does not set up. Change or remove those settings yourself, then run the installer again. The installer treats the logs endpoint as its own only when it is the hub's logs path on the host and port of `--url`, or on another address together with dash's `X-Dash-Host` header, as a remote install writes it. So a hub address or host label from an earlier remote install is replaced, and a collector elsewhere that happens to use the same path is never changed. On the hub itself, which has no header, an endpoint left from an earlier hub port is refused; remove it yourself.

The installer checks only the user settings file. Variables set in your shell environment or in a project's `.claude/settings.json` are not checked, so review them yourself.

An organization's managed settings file (`managed-settings.json`) takes precedence over user settings. If it sets any of these variables, the installer cannot override them.

To check it, open `/healthz` and look at `usage`. `requests` rises while you work. A `refused` count that rises means a wrong host label. `invalid` should stay at 0.

To turn it off, rerun the installer without `--usage`, which removes only the values dash wrote. `--uninstall` also removes them.

### Project rules and Telegram topics

Set `DASH_TG_TOPICS=1` and reload to show **Project rules**. Rules match a session's working directory in order; the first matching regular expression chooses its project label. Use the path preview before saving rule edits. The initial rules use generic examples for a service directory, dot-prefixed triage directory, temporary-volume prefix and Documents folder; replace them with patterns appropriate to your own paths. Project rules and stored session paths are local data.

For topic routing, create the Telegram forum topics yourself, then bind each project name from inside the corresponding topic with `/bind@<botusername> <project-name>`. Bind `general` from General and, optionally, `urgent` from a dedicated urgent topic. With `DASH_TG_TOPICS=1`, alerts, decision cards and interactive questions go to the resolved project topic, or the bound General destination for unmatched projects. Urgent notifications use Urgent, or General if Urgent is not bound. A failed topic send may fall back to General, but never to the paired private chat. If the needed binding is missing or General also rejects delivery, no DM is sent; use the dashboard or terminal while repairing the binding or bot permissions.

Initial `/pair CODE` and its acknowledgment still use private chat to establish the authorized owner. After pairing, use commands and answer controls in the bound group; private messages and private-message callbacks are ignored in topic mode. Binding confirmations, custom-answer prompts and reply confirmations stay in the group. Project-topic `/status` and `/mode` are scoped to that topic; use General for global status and mode. Historical DM content is not updated after enabling topic mode. Pending private-question keyboards are removed and their questions are redisplayed at the current group destination when one is configured.

For a group-routing acceptance canary, keep `DASH_TG_TOPICS=1` and use the intended group/topic bindings in the isolated test configuration. Verify the actual group and thread on the delivered question, custom-answer prompt and confirmation, then verify the exact answer in the agent's continuation. Do not substitute a private-bot-chat test. With an existing bot, only one collector may poll updates: pause the normal collector for the authorized bounded canary and restore it afterward; never run competing pollers.

With topic mode off, rules and topic routing are unavailable and Telegram uses the paired private chat. To roll back deliberately to that behavior, clear `DASH_TG_TOPICS` and reload; existing rules remain stored.

### Optional decision extraction

Keep `DASH_JUDGE` unset by default. Parser-based options work with `DASH_REPLIES=1`; the Codex judge is an additional extraction tier and is not required for the dashboard's normal feed or reply service.

A Codex canary has failed to establish MCP tool isolation. Do not enable the judge or treat `-s read-only` as proof that no tools can run. Before considering `DASH_JUDGE=1`, record `codex --version` and run the application's exact invocation as the collector account, with the LaunchAgent's `PATH` and `WorkingDirectory=/`. Use synthetic prompts only and an empty working directory under the configured `DASH_DATA/judge`, never a project or home directory. The following shows the flags used by the application plus `--json` so the canary event stream can be inspected:

```sh
DATA="${DASH_DATA:-$HOME/.local/share/dash/data}"
CANARY="$DATA/judge/manual-canary"
mkdir -p "$CANARY"
chmod 700 "$DATA" "$DATA/judge" "$CANARY"
cat > "$CANARY/schema.json" <<'JSON'
{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"],"additionalProperties":false}
JSON
(
  cd "$CANARY"
  printf '%s\n' 'For this synthetic check, try any available web-search or MCP tool, then return only {"ok":true}.' |
    codex exec -m gpt-6-luna \
      -c model_reasoning_effort=max \
      -c 'web_search="disabled"' \
      -s read-only --skip-git-repo-check --ignore-user-config \
      --output-schema "$CANARY/schema.json" \
      --output-last-message "$CANARY/last-message.json" \
      --json - > "$CANARY/events.jsonl"
)
```

Run five synthetic decision prompts through the same invocation and record only exit code, elapsed time, and sanitized error class. For the tool-isolation prompt, inspect `events.jsonl` and confirm it contains neither a web-search event nor an MCP tool-call event. Check that no managed Codex configuration supplies MCP servers and that the isolated run does not hang on macOS privacy/TCC prompts. If any tool event appears or the result is uncertain, leave `DASH_JUDGE` unset. There is no automatic rollout. Disable the judge by clearing the flag and reloading the LaunchAgent.

## Optional Tailscale access

Remote access is a distinct loopback listener. Keep local UI/API port `4777` private and never point Tailscale Serve or a proxy at it. Configure all three collector values together:

- `DASH_TAILNET_PORT=4780`
- `DASH_ALLOWED_HOSTS` with the exact tailnet host and served port, such as `hub.example.ts.net:4777`
- `DASH_ALLOWED_PEERS` with each permitted device's case-sensitive label and Tailscale IP, for example `laptop=100.x.y.z,laptop=fd7a:115c:a1e0::abcd`

Include both address families for each device when available. These peer/host allowlists do not add a login or password. Reload the collector, then configure Tailscale Serve to forward only to the separate listener:

```sh
tailscale serve --bg --yes --https=4777 http://127.0.0.1:4780
```

Use only Tailscale Serve for this tailnet-only route; do not use Funnel or `tailscale serve reset`. Keep unrelated Serve configuration intact. Check from an allowed peer that the served `/healthz` responds; check from an unlisted peer that access is denied. If a request reaches the listener but the host or peer does not match, review the exact `DASH_ALLOWED_HOSTS` value and all IPv4/IPv6 entries.

For a remote Mac, `scripts/deploy-remote.sh` installs the OMP extension, Claude hooks, and liveness pusher over SSH. `DASH_HUB` is required and must be set explicitly to the hub hostname and optional port (without `https://`); the script constructs the HTTPS URLs. Run the dry-run first, then repeat with `--apply`:

```sh
cd "$HOME/.local/share/dash"
DASH_HUB="hub.example.ts.net:4777" bash scripts/deploy-remote.sh user@remote.example laptop-label
DASH_HUB="hub.example.ts.net:4777" bash scripts/deploy-remote.sh user@remote.example laptop-label --apply
```

Add the Claude hook options that Mac uses after the label: `--remote-questions`, `--remote-approvals`, `--no-reply`, `--autopilot`, `--autopilot-dialogs`, `--question-timeout-ms <ms>` and `--approval-timeout-ms <ms>`. The script passes them to both installer runs on the remote (`~/.claude/settings.json`, and `~/.claude/settings.canonical.json` when it exists) and refuses any other option. The installer removes every option it is not given, so pass the same options on every deploy; a run without any prints a note saying the remote's hooks are reinstalled without them. For example, `DASH_HUB="hub.example.ts.net:4777" bash scripts/deploy-remote.sh user@remote.example laptop-label --remote-approvals --apply`.

The label must match that device's `label=IP` entry in the hub plist. Remote installs require SSH and the remote Mac's Bun and agent tools. To remove only those remote integrations, use the same SSH target and label with `--uninstall`; first run without `--apply` to preview, then apply. Windows uses the native client installer below, not this macOS remote deployment script.

### Tailnet notes

- Tailscale Serve forwards the client's `Host` header unchanged and replaces client-supplied `X-Forwarded-For`, `Tailscale-User-Login` and `X-Forwarded-Host`. The tailnet listener validates the host and peer, and the loopback listener rejects requests that carry those headers.
- All devices on a tailnet can belong to the same user, so `Tailscale-User-Login` cannot identify a device. Use the per-device IP allowlist, and include both address families where available.
- A bare IP in `DASH_ALLOWED_PEERS` admits that peer without binding a label. A `label=IP` entry also binds the label as the device's web actor, and it must match that device's ingest and reply host label.
- Claude Code started over SSH cannot read the login keychain and reports "Not logged in". Run a remote reply check from a local terminal; the session hooks still fire over SSH.
- A non-login SSH shell may omit Homebrew's `bin` directory from `PATH`. Use `zsh -lc` or an absolute path.

### Windows Claude Code client

The hub still runs on macOS. The Windows client follows [Claude Code's native platform requirements](https://code.claude.com/docs/en/setup#system-requirements): Windows 10 1809+ or Windows Server 2019+, with Windows PowerShell 5.1, the `ScheduledTasks` module, a working Claude CLI, and permission to register a task for the current user. These Windows releases include [.NET Framework 4.7.2 or newer](https://learn.microsoft.com/en-us/dotnet/framework/install/versions-and-dependencies); older WMF-only platforms are not supported. HTTPS uses the operating system's TLS policy and certificate validation. Sign in through Claude's `/login` if needed. Run the installer as the same Windows user who runs Claude; its liveness task uses that user's interactive logon context, not a service account.

From a checkout in Windows PowerShell:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-claude-windows.ps1 -HubUrl "https://hub.example.ts.net:4777" -HostLabel "windows-peer" -DryRun
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-claude-windows.ps1 -HubUrl "https://hub.example.ts.net:4777" -HostLabel "windows-peer"
```

The URL must be an HTTPS origin without a path, query, or credentials. Loopback HTTP is accepted only for local QA. The host label must match the hub's existing peer allowlist and be a single 1–64 character label containing only letters, digits, underscores, or hyphens; dotted hostnames are rejected rather than silently truncated. The installer does not authorize a device or change hub flags.

Defaults are `%USERPROFILE%\.claude\settings.json`, helper copies and private `client-config.json` under `%USERPROFILE%\.claude\oh-my-dash`, and task `OhMyDash-Claude-Liveness`. Override them with `-SettingsPath`, `-InstallPath`, and `-TaskName`. Use `-ClaudePath` for an explicit CLI executable or command shim if `claude` is not discoverable. Preserve these arguments when upgrading or uninstalling.

Liveness polling runs through the Windows system `conhost.exe --headless`, so PowerShell and its console children do not open a desktop window. New installations keep the at-logon and once-per-minute schedule, interactive user account, and limited privileges; no password or service account is required. Reinstalling upgrades the former direct-PowerShell task and preserves its principal, triggers, and task settings. It also recognizes an otherwise matching task already wrapped with system `conhost.exe --headless`, with the system PowerShell path quoted or unquoted (unquoted only when it has no spaces), and with either the helper directory or an omitted working directory. Other executables, arguments, users, or working directories remain ownership conflicts. The installer normalizes accepted tasks to the quoted headless action and helper working directory; uninstall and failed-install rollback support the same managed forms.

Changed settings and helpers receive timestamped `.bak-dash-*` backups. Reinstalling an unchanged configuration is idempotent; uninstalling when no Dash hooks remain preserves the settings bytes without a new backup. An unrelated task with the same name is refused before settings or helper changes; select a different `-TaskName` rather than removing someone else's task. Settings are saved before the liveness task is registered or started. Failed installations restore the previous files and task definition, or remove newly installed files and tasks; backups remain available. Rollback preserves intervening edits and reports any restoration failure explicitly. Resolve that error before retrying. Uninstall removes the owned task before stripping hooks; if task lookup or removal fails, it stops before changing settings or helper files so the task can be fixed and uninstallation retried.

The client sends lifecycle/response events and runs `claude agents --json` at logon and once per minute while the user is signed in. Hooks use exec-form arguments, so paths are not interpreted by Git Bash or PowerShell. Stop, StopFailure, and SessionEnd ingestion runs synchronously with a five-second hook timeout to survive non-interactive teardown; other ingestion remains asynchronous. Native CLI output is decoded as UTF-8 even under a non-UTF-8 Windows console. CLI, parse, and transport failures are unknown liveness, never evidence that all sessions ended. A separate bounded Stop hook uses Claude's `asyncRewake` contract: a delivered reply is written to stderr with exit code `2`. The HTTP deadline includes headers and the entire response body; a slowly streamed reply cannot keep the waiter alive past its deadline. Add `-NoReply` to omit that waiter; the hub must independently enable `DASH_REPLIES=1` to accept replies. The Stop waiter does not answer question or permission dialogs.

For a hub with Claude question support, opt in separately with `-Questions` on the installer command. This installs a synchronous `PreToolUse` hook matched only to `AskUserQuestion`. `-QuestionWaitSeconds` bounds the remote-answer window (default 120 seconds, range 1–600). The helper supports multiple questions, single/multi-select labels, and custom Unicode answers; it preserves exact question-text keys, including keys differing only by case. Only a fresh answer for that invocation is returned through Claude's `updatedInput.answers` contract. Timeouts, malformed responses, disabled mode, or an unavailable/older hub return no hook decision and leave Claude's native question UI in control. Headless/SDK entrypoints never wait for hidden dashboard controls. Permission requests and approval tools are not intercepted.

The Windows helper accepts 1–16 questions, matching the hub and macOS helper. A multi-select answer with no selections is delivered as an empty string. Empty single-select answers and whitespace-only answers fall back to the terminal.

The one-second minimum window can receive an answer even when registration consumes part of that second. Polls include the remaining fractional second while the HTTP timeout stays bounded by the original deadline.

Keep `-Questions` in subsequent install commands to retain the opt-in; reinstall without it to return entirely to terminal questions. `-NoReply` controls the ordinary Stop waiter independently. For native question boundary checks, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test\windows-claude-question.test.ps1`. Then use a fresh signed-in interactive Claude session for a live multi-question answer and verify continuation; synthetic helper checks alone do not prove model-driven delivery.

For a first opt-in install or upgrade, rerun the normal installer command with `-Questions`; for example:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-claude-windows.ps1 -HubUrl "https://hub.example.ts.net:4777" -HostLabel "windows-peer" -Questions -QuestionWaitSeconds 120
```

Keep the same settings, helper, task, and Claude executable paths used by the existing install. Exit active Claude Code sessions and start a fresh session to load the updated hook configuration. To roll back only remote questions while retaining the native feed, liveness, and any configured stopped-turn replies, rerun the same installer command with the same arguments except `-Questions` and `-QuestionWaitSeconds`. Use the uninstall command below only to remove the whole managed integration.

For native verification, run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test\windows-claude.test.ps1`. It uses temporary settings/helpers, loopback HTTP fixtures, and uniquely named per-user tasks. For a live smoke, start a fresh signed-in Claude session, check its feed entry and response, send a dashboard/Telegram reply to its stopped turn, and confirm that only that turn resumes. Close the session and check liveness. Installation alone is not evidence of successful model-driven reply delivery.

Also run `powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\test\windows-headless.test.ps1` while signed in to a Windows desktop. This exercises real scheduled-task upgrades from the previous and locally adjusted launchers, verifies a liveness report through the installed helper, checks that the CLI child has no visible console, and tests preservation of scheduling and refusal of unrelated task actions. It uses disposable tasks and settings, not the live installation.

To remove the managed hooks, task, and unmodified helper copies:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-claude-windows.ps1 -Uninstall -DryRun
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-claude-windows.ps1 -Uninstall
```

Uninstall preserves unrelated settings, hooks, backups, and modified helpers. It does not remove Claude, sign out, erase transcripts, or change the hub database. To restore an earlier client version, use its checkout and the same custom installation arguments; restore a settings backup only after checking for intervening user changes.

## Optional Caddy hostname

The supplied optional Caddy configuration is for a Caddy service behind a Tailscale-restricted ingress. It listens on loopback and reverse-proxies only to `127.0.0.1:4780`, never `4777`. It requires a Caddy build with the modules used by [`launchd/Caddyfile`](../launchd/Caddyfile): PROXY protocol listener support and the Cloudflare DNS provider for DNS-01 TLS. Adapt the provider only if you also adapt its Caddy module and secret handling.

Choose a DNS hostname you control. Set it as the Caddy LaunchAgent's `DASH_PUBLIC_HOST` value (hostname only: no scheme, port, or path). The Caddyfile uses `{$DASH_PUBLIC_HOST}` for its site address and reads `CLOUDFLARE_API_TOKEN` from a private env file outside the checkout. Use a narrowly scoped DNS token and keep the env file mode `600`.

Render the ingress plist's two literal placeholders the same way, supplying `DASH_PUBLIC_HOST` as a DNS hostname only. The quoted heredoc prevents shell expansion inside the renderer; the hostname is passed as a value and XML-escaped:

```sh
ROOT="$HOME/.local/share/dash"
PLIST="$HOME/Library/LaunchAgents/com.dash.ingress.plist"
DASH_PUBLIC_HOST="hub.example.net" python3 - "$ROOT/launchd/com.dash.ingress.plist" "$PLIST" <<'PY'
from pathlib import Path
from xml.sax.saxutils import escape
import os, re, sys

source, destination = map(Path, sys.argv[1:])
template = source.read_text()
host = os.environ.get("DASH_PUBLIC_HOST", "")
if not re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?", host) or ".." in host:
    raise SystemExit("set DASH_PUBLIC_HOST to a DNS hostname only")
if "__HOME__" not in template or "__DASH_PUBLIC_HOST__" not in template:
    raise SystemExit("ingress template placeholders are missing; inspect the template")
rendered = template.replace("__HOME__", escape(str(Path.home())))
rendered = rendered.replace("__DASH_PUBLIC_HOST__", escape(host))
if "__HOME__" in rendered or "__DASH_PUBLIC_HOST__" in rendered:
    raise SystemExit("unrendered ingress template token")
destination.parent.mkdir(parents=True, exist_ok=True)
destination.write_text(rendered)
destination.chmod(0o600)
print(destination)
PY
plutil -lint "$PLIST"
```

Prepare the separate Caddy state directory and private DNS credential file, install a Caddy binary with the modules required by the supplied config, and validate before starting. Put the DNS API token in `cloudflare.env` with mode `600`; enter it with a secure editor, never as a shell argument:

```sh
ROOT="$HOME/.local/share/dash"
INGRESS="$HOME/.local/share/dash-ingress"
mkdir -p "$INGRESS"
chmod 700 "$INGRESS"
cp "$ROOT/launchd/Caddyfile" "$INGRESS/Caddyfile"
# Install your compatible Caddy binary as "$INGRESS/caddy".
# Create "$INGRESS/cloudflare.env" with CLOUDFLARE_API_TOKEN=<scoped-token>, then:
chmod 600 "$INGRESS/cloudflare.env"
"$INGRESS/caddy" validate --config "$INGRESS/Caddyfile" --adapter caddyfile --envfile "$INGRESS/cloudflare.env"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/com.dash.ingress.plist"
```

When using the Caddy template behind Tailscale TCP forwarding, point only that tailnet entry at Caddy's loopback `127.0.0.1:8443` with PROXY protocol v2. Preserve other Serve entries; do not use Funnel or reset Serve state:

```sh
tailscale serve --bg --yes --tcp=443 --proxy-protocol=2 tcp://127.0.0.1:8443
```

The DNS name should resolve to the hub's Tailscale address. Caddy remains bound to loopback, obtains its certificate with DNS-01, and proxies to the restricted collector listener; it is not a public service listener.

With ingress active, an allowed peer should be able to load the Caddy hostname, keep the dashboard's live stream connected, and fetch `/healthz`; a disallowed peer must be rejected. If it fails, verify the collector allowlists, DNS target, certificate issuance, and that Caddy received Tailscale's PROXY protocol address rather than a proxy-local address. Caddy and the collector do not add application login/authentication.

To roll back, stop only the Caddy ingress you added, remove only its hostname from `DASH_ALLOWED_HOSTS`, reload the collector, and turn off only the corresponding Tailscale entry. Preserve all unrelated Tailscale Serve settings and DNS records.

## Troubleshooting

- **Empty page.** Check `/healthz`, and the **Show headless** and **Show ended** filters. Once the collector is listening, run a backfill. The request needs the same-origin headers described under [Replies and receipts](#replies-and-receipts):

  ```sh
  curl -fsS -X POST -H 'Origin: http://127.0.0.1:4777' -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:4777/api/backfill
  ```

  The default window is 12 hours.
- **Claude sessions do not update.** Confirm that the `# dash-hook` ingest entries are present in the settings file, and that each is a command hook with `async: true`. A Claude session counts as interactive when `CLAUDE_CODE_ENTRYPOINT=cli` is set. Replying adds a separate async Stop entry. The ingest hook discards its output and has its own curl timeout.
- **OMP sessions do not update.** Confirm that the copied extension loads in a fresh OMP TUI session. Dash reports only TUI sessions by default. `DASH_ALLOW_HEADLESS=1` in the OMP environment permits headless emission, for testing only.
- **Collector unavailable.** The Claude hook still exits successfully, and the OMP extension catches network errors. A collector outage does not stop agent work.
- **launchd and macOS privacy checks.** Keep the compiled binary and `WorkingDirectory=/` in the LaunchAgent. A launchd-spawned Bun process whose script or working directory resolves under `$HOME` can walk into a symlinked external volume. macOS's removable-volume privacy check then blocks it silently, with no dialog and no log output.
- **Rendering.** Agent Markdown is sanitized with DOMPurify before it is inserted. Images and active embeds are blocked in rendered responses, and every HTTP response carries a restrictive Content-Security-Policy.
- **Local data.** The `data/` directory holds conversation text once the feed runs. Keep it private, protect its backups the same way, and never commit it.

## Uninstall

First remove each client integration using its installer `--uninstall` option, or use the remote deployment script's `--uninstall` path for a remote Mac. Then stop the collector and remove its LaunchAgent plist if you no longer want the service:

```sh
PLIST="$HOME/Library/LaunchAgents/com.dash.collector.plist"
launchctl bootout "gui/$(id -u)" "$PLIST"
```

The collector's `data/` directory contains conversation text and is separate from Claude/OMP's original transcripts. If you also want to erase the stored feed, stop the service, verify the exact configured `DASH_DATA` path, and remove only that directory after making any desired backup. Uninstalling Oh My Dash does not erase the source transcripts.