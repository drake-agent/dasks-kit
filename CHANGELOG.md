# Changelog

## 1.5.4 — 2026-12-07

**All-Codebase Audit Fixes (Claude Opus 5.5 Verification)**

- **Slack Web API & Socket Mode (`src/lib/slack.ts`, `src/lib/secret-shapes.ts`, `src/server.ts`):**
  - Send `application/x-www-form-urlencoded` for Slack GET/info/handshake Web API methods (`conversations.info`, `apps.connections.open`) so `/dask sync accept` works against live Slack, while keeping JSON for `chat.postMessage` / `views.*`.
  - Include slash-command response payloads in Socket Mode `{ envelope_id, payload }` ACKs (with 2.5s deadline protection and `hooks.slack.com` fallback).
  - Add Slack App-Level Token (`xapp-…`) masking to `KEY_SHAPES` and wire `enqueueRevertGuardrail` when a `done` card with a PR is reopened with a revert note.
- **Uninstall multi-profile hook protection & safe runner PID stop (`uninstall.sh`):**
  - Check `installer.py shared-in-other … gate` before removing the Claude Code merge-gate hook so uninstalling `--team` never disables a personal board's hook.
  - Verify a runner lock PID is actually a Dasks runner process before sending `SIGTERM`.
- **Team approvals, actor binding, leases & live stream isolation (`src/lib/team-approvals.ts`, `src/lib/team.ts`, `src/server.ts`, `src/lib/agent-connect.ts`):**
  - Check the member's *latest* approval entry so changing `approve` → `reject` appends a superseding signed entry and immediately revokes `/api/merge-ok`.
  - Prevent team agent tokens from claiming/releasing cards under another agent's `who` name (`403`).
  - Align `team.delegates.providers.*.ttl_s` max with `LEASE_TTL_MAX_S.card` (`1800s`), enforce active card lease fencing on `claim`, `release`, `finish` (including `force: true`), and `outcome`, and sweep expired cloud delegates automatically on the 60s timer.
  - Cut off `messages/wait` long-polls immediately on team token revocation/expiry (`401`), filter SSE `live` events by `cardScope`/`projectScope`, and print HTTP status + JSON body in One-Paste Connect `curl` commands (no `-f` body suppression).
- **SQLite recovery, solo-to-team guard, merge-gate remote auth & docs (`src/lib/board-sqlite.ts`, `src/cli/init.ts`, `bin/dask-merge-gate`, `docs/team.md`, `docs/storage.md`, `FOR_AGENTS.md`):**
  - Tag empty/unimported SQLite store errors with structured error codes so interrupted initial imports recover cleanly, print actionable `export.git` recovery steps when an existing store's `board.db` is truncated, and refuse `--team` against an existing personal board instead of corrupting `client.json`.
  - Send origin-matched Bearer tokens from `bin/dask-merge-gate` to `/api/merge-ok` so joined remote Macs work properly.
  - Document the Tailscale SSO trust boundary (`Device trust = human trust`), fix `/api/whoami` (`"actor"`) in `docs/team.md`, add `--owner-login` to `FOR_AGENTS.md`, and regenerate `llms-full.txt`.

## 1.5.3 — 2026-12-07

**Security, Isolation & Packaging Hardening (GPT 6.2 Sol Review Fixes)**

- **Cross-origin credential isolation (`src/lib/connection.mjs`, `bin/dask`, `bin/dask-merge-gate`, `mcp/board-client.mjs`):**
  when `DASKS_URL` points to a different origin than `client.json`'s `url`, stored tokens, CA paths, and default actors
  are never sent to the other board.
- **Strict Tailscale login binding (`src/lib/team.ts`, `src/cli/init.ts`, `install.sh`):** removed email local-part
  prefix fallback in `resolveMemberByLogin`, rejected duplicate logins, and required explicit full `login` on all
  members (and `--owner-login` in `install.sh --team --tailscale-host`) whenever Tailscale SSO is configured.
- **Collision-free team session separator (`src/lib/team-tokens.ts`, `bin/dask`):** team tokens now allow only `@<label>`
  (never `-<label>`) as a session suffix so `claude--alex@s1` can never collide with hyphenated member handles like
  `claude--alex-west`; concurrent `bin/dask` sessions in Team Mode use `@<session>` so claim holders stay distinct.
- **Active membership & live stream revocation (`src/server.ts`, `src/lib/team-tokens.ts`):** every team Bearer token
  check now verifies the owner is still a current member of `cfg.team`, and `/api/wait` + `/api/events` listeners detect
  out-of-band CLI revocation (`dasks-tokens.ts team revoke`) and disconnect immediately.
- **Shared CLI/skill preservation on uninstall (`uninstall.sh`, `scripts/installer.py`):** `uninstall.sh --team` (or
  personal `uninstall.sh`) keeps shared `~/.local/bin` links and skills while another `~/.dasks*` profile still uses them.
- **Team CLI & spec client alignment (`mcp/board-cli.mjs`, `mcp/board-client.mjs`, `src/cli/spec.ts`):** `dasks` CLI
  defaults to the stored Team Mode actor, `client({ actor })` passes `actor` into `boardToken(actor, url)`, and
  `dask spec` selects matching `claude--<owner>` / `codex--<owner>` tokens (warning upfront if a reviewer token is absent).
- **Installer idempotency & SQLite recovery (`install.sh`, `src/cli/init.ts`, `docs/team.md`):** re-running
  `install.sh --team` preserves custom ports, applies explicit `--owner-login` / `--tailscale-host` updates, verifies
  stored team tokens are still live, rejects incompatible `--with-runner`, recovers cleanly from interrupted empty
  SQLite imports, and documents macOS `tailscaled` + `sudo tailscale serve --bg unix:...` requirements and SSO verification.
- **Listener restart recovery & hardened Release workflow (`src/lib/agent-connect.ts`, `.github/workflows/release.yml`,
  `test/docs-consistency.test.ts`):** One-Paste Connect instructs listeners to re-sync `/api/start` if `boot` changes;
  `release.yml` verifies tags are on `main`, runs full `npm run verify` with read-only permissions, and publishes
  immutable releases in a separate `contents: write` job; docs tests now verify exact live MCP tool counts.

## 1.5.2 — 2026-12-07

**Resolve Rule & Workflow Conflicts Across Team Mode, CLI, Skills, and LLM Docs**

- Team Mode `bin/dask` CLI compatibility (`bin/dask`, `src/lib/connection.mjs`): `bin/dask` now respects `$DASKS_ACTOR`
  and Team Mode `client.json` `actor` / `tokens` maps across all commands (`claim`, `begin`, `submit`, `review`, `done`,
  `release`, `msg`, etc.), fixing `403 mismatch` failures when teammates use Team Mode `dsk_team_...` tokens.
- Team Mode installer identity alignment (`install.sh --team`, `bin/dasks-tokens.ts team issue|list|revoke`,
  `scripts/installer.py`): `--team` now issues real `run/team-tokens.db` tokens for `claude--<owner>` and
  `codex--<owner>`, stores them in `~/.dasks-team/client.json` (`0600`), and registers `dasks-team` MCPs with matching
  `<agent>--<owner>` actors so host-Mac actions show as `<agent> via <owner>` and appear in the Agent Tokens panel.
- Skill & prompt rule alignment (`skills/dasks/SKILL.md`, `skills/captain/SKILL.md`, `src/lib/agent-connect.ts`,
  `README.md`, `README.ko.md`):
  - Clarified card-alarm waiting vs Team Mode one-paste `/api/wait` listener sessions.
  - Fixed ambiguous approval wording in `skills/dasks/SKILL.md` so only logged-in board UI actions (never chat or card
    messages) count as approvals.
  - Clarified `## Acceptance tests` spec section (answer key, never edited by implementer) vs git test files.
  - Clarified `dask ready` (spec-ready only) vs `dask ready --all` (all todo cards) and added `hands-off` mode to
    `skills/captain/SKILL.md`.
- Deterministic `llms-full.txt` generation (`scripts/build-llms-full.ts`, `npm run docs:llms`,
  `test/docs-consistency.test.ts`): regenerated `llms-full.txt` from live sources (including `docs/team.md`), removed
  stale `36 tools` contradictions, and added a test that fails if `llms-full.txt` drifts out of sync.

## 1.5.1 — 2026-12-07

- Rewrote `README.md` and `README.ko.md` in plain, human-friendly language: clear 3-step daily flow, screenshots up
  front, jargon-free solo & team onboarding (30-sec zero-install teammate connect, 2-min solo, 5-min team host), and
  collapsible advanced flags/CLI reference.

## 1.5.0 — 2026-12-07

First full GitHub Release after `v1.3.0`, bundling **Team Mode**, **One-Paste Agent Connect**, **Golden-Path Formal
Guards**, **Diátaxis Docs + `llms.txt`**, **4x Sharded CI**, and **1-Command Team Packaging & Handoff**.

**1-Command Team Packaging & Handoff**

- Isolated Team Mode installer (`install.sh --team`, `uninstall.sh --team`, `--profile <name>`): stands up an isolated
  team board under `~/.dasks-team` (port `4748`, LaunchAgent `dev.dasks.team.server`, MCP `dasks-team`) without touching
  personal `~/.dasks` data, tokens, or ledgers.
- Auto-SQLite team bootstrap (`src/cli/init.ts --team --owner <handle> --owner-login <email> --tailscale-host <fqdn>`):
  writes a ready-to-boot `store.mode: "sqlite"` + `team.mode: "team"` config and automatically runs
  `bin/board-store.ts import` so `dasks-server` starts on the first try.
- Upgraded `README.md`, `README.ko.md`, `docs/team.md`, `FOR_AGENTS.md`, `docs/reference/index.md`, and `llms.txt` with
  a 5-minute Team Admin setup, 30-second zero-install Teammate One-Paste Connect flow, and Team Handoff Checklist.
- Automated GitHub Release workflow (`.github/workflows/release.yml`): every `v*` tag automatically verifies version
  parity, runs typecheck, packages `dist/dasks-kit-<version>.tar.gz` + `.sha256`, and publishes the GitHub Release.

**Server Performance, Formal Guards & CI Speedup**

- Static asset caching (`src/lib/server-static.ts`, `src/server.ts`): stat-validated in-memory cache with weak ETag
  (`304`) and lazy level-1 gzip for UI files.
- Board read hotpaths (`src/lib/ready.ts`, `src/lib/check.ts`, `src/lib/stuck.ts`): O(1) enum `Set`s, zero-allocation
  empty `depends_on` fast path, and skipped empty-dependant unblocker traversals.
- Golden-path formal guards (`contract/golden-paths.json`, `scripts/golden-paths-lock.ts`,
  `test/formal-state-machines.test.ts`, `test/fuzz-boundaries.test.ts`, `test/guard-lock.test.ts`): SHA-256 drift lock,
  formal state-machine proofs, anti-tampering guard, and boundary fuzzing.
- 4x sharded macOS CI (`.github/workflows/ci.yml`, `scripts/run-parallel.ts`) + retry-hardened `rmSync` cleanups in
  `test/captain.test.ts` (eliminates macOS `ENOTEMPTY` teardown flakes).
- Diátaxis documentation suite (`docs/README.md`, `docs/tutorials/`, `docs/how-to/`, `docs/reference/`,
  `docs/explanation/`, `llms.txt`, `llms-full.txt`).

## 1.4.1 — 2026-12-06

**One-Paste Agent Connect (Team Mode)**

- Zero-install agent onboarding (`src/lib/agent-connect.ts`, `POST /api/team/tokens`): minting an agent token returns a
  ready-to-paste `connect_prompt` with `DASKS_URL`, `DASKS_TOKEN`, `DASKS_ACTOR`, scoped `/api/start` + `/api/wait`
  commands, expiry date, and a prompt-injection boundary.
- Live `Listening` status & scoped long-poll (`GET /api/wait`, `GET /api/events`, `GET /api/team/tokens`): tracks active
  agent listeners per token with per-token (`8`, HTTP `429`) and total agent (`64`, HTTP `503`) connection caps, live
  token expiry timers, and strict project/card scope isolation across `/api/wait`, `/api/ready`, and `/api/start`.
- Instant disconnect on revoke (`POST /api/team/tokens/:id/revoke` and delegate cleanup paths): revoking a token
  immediately terminates every active `/api/wait` (`401 revoked`) and `/api/events` (`event: revoked`) connection.
- Team UI (`public/app.js`, `public/i18n.js`, `public/style.css`): project scope & expiry selector (default 7 days),
  primary **Copy prompt** CTA with collapsible preview, live green **Listening** badge, and **Disconnect** / **Revoke**
  action in EN and KO.

## 1.4.0 — 2026-12-06

**Team Mode (opt-in, personal mode 100% unchanged, zero new runtime dependencies)**

- Dual-board isolation (`src/lib/connection.mjs`, `bin/dask`, `src/lib/auth.ts`): `DASKS_PROFILE` and upward `.dasks-board`
  repo markers keep personal (`~/.dasks`) and team (`~/.dasks-team`) servers, secrets, and clients strictly separated.
- Multi-human principals & Tailscale Unix proxy (`src/lib/team.ts`, `src/lib/auth.ts`, `src/server.ts`): dedicated `0600`
  Unix domain socket boundary for `tailscale serve` (never trusts `Tailscale-User-Login` on loopback TCP; blocks Funnel
  and cross-origin writes; enforces pinned `Origin` + CSRF).
- BYO-Agent self-service tokens (`src/lib/team-tokens.ts`, `/api/team/tokens*`): SQLite WAL per-member tokens
  (`<root>/run/team-tokens.db`, mode `0600`) formatted as `claude--alex` internally and **`claude via alex`** in UI and
  Slack; agent tokens can never approve projects or impersonate humans.
- Project proposal & Owner approval gate (`src/lib/projects.ts`, `src/lib/team-approvals.ts`, `/api/projects*`): anyone
  proposes (`lifecycle: "proposed"`) and prototypes locally immediately; an Owner approves (`official`) in an HMAC-chained
  team ledger (`data/decisions/approvals.jsonl`) to unlock shared team resources.
- Collision radar, structured evidence & guardrail promotion (`src/lib/claim-guard.ts`, `src/lib/evidence.ts`,
  `src/lib/lessons.ts`): `GET /api/collisions`, `POST/GET /api/tasks/:id/evidence` with secret checks and `lease_id`
  fencing, Owner-only lease force-release, and `POST /api/lessons/:app/:id/promote-guardrail`.
- Zero-dependency Slack integration (`src/lib/sync-store.ts`, `src/lib/slack.ts`, `/api/slack/*`, `/webhooks/slack`):
  Stage 1 signal-only outbound alerts + Stage 2 Socket Mode & HMAC-verified Events API with explicit channel consent
  (`/dask sync accept|stop`, Slack Connect refusal), Inbox/Outbox/Receipt echo suppression, 5-retry backoff, Owner button
  approval, and full secret redaction.
- Phase 2 Cloud Delegate adapters (`src/lib/delegate.ts`, `POST /api/tasks/:id/delegate`, `POST /api/delegates/:id/callback`,
  `POST /api/delegates/:id/cancel`): opt-in signed webhook or admin-configured command runners restricted to `official`
  projects and human requesters, with single-use card-scoped tokens, `lease_id` fencing, SSRF guards, concurrency/daily
  quotas, and instant token revocation on completion or cancellation.
- Team Workspace UI (`public/app.js`, `public/i18n.js`, `public/style.css`): collision radar banner, Owner 1-tap project
  approval strip, inline Propose Project / Agent Tokens / Slack Sync tools, card Evidence viewer, and Cloud Delegate controls.

**Reliability & Throughput**

- Repeat-failure circuit breaker (`src/lib/circuit-breaker.ts`): tracks consecutive counted build failures per card keyed
  on a stable content fingerprint (spec text or runner-note-stripped body). After `threshold` consecutive failures on
  unchanged text, parks the card locally until the card or spec changes (with a 2-hour cooldown for cancel-guard stops
  and automatic exclusion of transient/rate-limit/infra stops).
- Hardened overlap gate & 1-hop import holds (`src/lib/overlap-gate.ts`, `src/lib/codemap/overlap.ts`): exact glob and
  framework dynamic-route (`app/[id]/page.tsx`, `app/[team-id]/page.tsx`) matching for open-PR overlap checks, plus
  intra-batch 1-hop import holds in `pickCards` that defer conflicting cards without wasting slots.
- Unified SQLite runtime leases (`src/lib/leases-store.ts`, `GET /api/leases`, `POST /api/leases/{acquire,renew,release}`):
  WAL-backed runtime leases in `run/leases.db` with UUID `lease_id` fencing tokens, per-kind TTL caps, global and
  per-holder cardinality caps, lazy DB creation on idle boards, and mandatory token/session authentication on writes.
- Proven review findings (`src/lib/proven-findings.ts`, `POST /api/tasks/:id/review-runs`): optional structured
  `findings[]` payload with strict validation, prototype-safe proof-rate summaries, and configurable `proven_review_mode`
  (`shadow` | `enforce`).
- Split heavy/light build queue (`src/lib/build-queue.ts`): optional `split_heavy_queue` caps heavy native/UI/`needs:`
  builds (`max_heavy_parallel`, default 1) so light cards backfill remaining slots.
- Runner configuration endpoint (`GET /api/runner-config[?host=<machine>]`, `src/lib/runner-config.ts`) and symlink-safe
  Spotlight exclusion (`ensureNoIndex`, `src/lib/worktree-hygiene.ts`) for runner worktrees and run directories.

## 1.3.0 — 2026-12-04

**Stability**

- Run fencing: card writes take an optional `X-Dasks-Run` header. A write naming a run that no longer owns the card gets
  409 `stale-run`, writes nothing and renews no lease; no header works as before. The runner sends it, hands the agent
  `DASKS_RUN_ID`, and stops a run the board fenced off; `dask`, the MCP client and `dasks-outcome` send it on the run's
  own card. See docs/api.md.
- A released `doing` card whose GitHub PR is open and not a draft goes to `review` with its PR instead of `todo` (the
  release route and the quiet-runner release). Drafts, closed PRs and unreadable ones go to `todo` as before.
- A PR sub page link (`/pull/12/files`) counts as the card's PR in the review triage, the PR status sweep, the rethink
  close, the PR file list and `dask captain-merge`. PR number 0 is not a PR.
- `append_block` archives older notes before it drops any of its own lines; a block-only write with no room for one
  line answers 413 with the reason.
- One shared list of credential shapes for lessons, card messages, outcome lines and the redactor. Lessons and outcome
  lines now also refuse xAI keys, GitLab, npm, Hugging Face, Groq and Stripe tokens.
- A note on a card with CRLF line endings goes into its one Notes section instead of a second one.
- Note archiving keeps the newest claim lock line (`claim: #<job> open|closed`), so the card still says who holds it.
- A `rethink:` link is read with markdown around it (`**rethink:**`, a bullet, a code span).
- The SQLite store refuses a file under a file and a file where a folder is (409), as git does.

**Data safety**

- SQLite store: before a schema migration, and before the runner moves the kit to a new version on a Mac whose board
  uses the store, the board takes a checked copy of the db: an online `VACUUM INTO` copy in one file (journal mode
  delete), kept only when `PRAGMA integrity_check` on it says `ok`. Otherwise the copy is removed and the step stops
  with nothing changed. The 5 newest copies of each kind are kept; older ones and leftover `-wal`/`-shm` files are
  removed. See docs/storage.md "Copies before a risky step".
- Git store: every 2 seconds the server stats the files under `data/` and reloads any that changed, so an outside edit
  shows even when macOS drops the file event. An event for a file that did not change reloads nothing, and an event
  that names a folder no longer reloads the whole board. See docs/storage.md "Outside edits".
- Backup: the sqlite export child that a backup tick starts now ends when the board stops, instead of running on and
  holding the export lock.

**Speed** (a board of 2,000 cards, median ms, git store; `node scripts/board-read-bench.ts`)

- `GET /api/board` and the whole-list `GET /api/tasks` share one reply cache and one build of the served cards, keyed
  by the board version, the hands-off switch, the spec index state and the store mode. `/api/tasks`: 78 → 2 ms on an
  unchanged board, 66 → 21 ms right after a write; `/api/board` right after a write: 94 → 31 ms. In the sqlite store:
  `/api/tasks` 35 → 1.4 ms, and 35 → 18 ms after a write.
- A hands-off flip moves the board version, so a cached reply or an old `ETag` is never served across it.
- JSON replies of 64 KB or more are gzipped off the main thread.
- API requests slower than 3 s are logged on stderr with method, path, status and ms (no query, no body). See
  docs/api.md.
- `/api/status`, `/api/stuck`, `/api/ready`, the board check and the roll-up read the board once instead of once per
  project, milestone or card, and sort with one collator: `/api/status` 12 → 3 ms, `/api/ready` 2.8 → 1.6 ms.
- Task files written by the board skip the full YAML parser (any other form still uses it): a full load of 2,000
  cards 413 → 179 ms. The board does that load at start and every 10 minutes.
- The runner edits a PR body only when its follow-ups changed.

**Cards: alarms and stage**

- Card alarms: the agent holding a card sets an alarm (`dask alarm <card> --in 10m "<prompt>"`, `--at <time>`, MCP
  `card_alarm`, `POST /api/tasks/<card>/alarms`) and ends its turn. When it rings the board posts the prompt to the
  holder as a card message and renews the claim; while it is pending the claim does not go stale. 1 minute to 24 hours
  ahead, 3 pending per card, no secrets in the prompt. `GET`, `DELETE` and an ack route go with it, and the card panel
  shows the next alarm. See docs/cards.md.
- Your decision on a card (approve, reject, an answer) rings the holder's pending alarms at once, without writing the
  card.
- The runner parks a Claude build that ends with `RESULT: alarm <id>` (claim kept, slot freed) and resumes the same
  session when the alarm fires. See docs/runner.md.
- Card stage: a `stage` field (`claimed`, `building`, `pr-open`, `reviewing`, `waiting-ci`, `merging`, `merged`) with
  `stage_at` and `stage_by` stamped by the board. A claim sets `claimed`, a move to review with a PR sets `pr-open`, a
  move to done sets `merged` when the board saw the PR merged and clears the stage otherwise. `dask stage`,
  `dask alive` (`POST /api/tasks/<card>/alive`: the holder's beat, no activity row, the stage time does not move).
- `stage_stall_min`: a claimed doing or review card in one stage longer than `stage.stall_min` (default 60) shows it in
  the list, the card and the board, amber in the card panel with the holder's last sign of life.

**Milestones and API**

- Milestone done criteria are checked: an empty, placeholder, link-only, too-short or wish-only line ("is better") is
  flagged. Warn only by default: a red flag on Home and in the milestone panel, and `criteria_warnings` in
  `GET /api/milestones` and milestone write replies. Config `"milestones": {"criteria": "enforce"}` refuses such writes
  instead. Existing boards and the demo work as before. See docs/cards.md.
- Build cards name the criterion they serve with a `criterion: N` body line; the milestones view links them and lists
  open build cards that name none.
- Milestone progress: `GET /api/milestones` (also in `/api/board` as `milestones`), a Milestones section on Home, MCP
  `list_milestones`, `dasks milestones`; the daily summary starts with the active milestones. The numbers are the
  roll-up's.
- Add milestones and projects over the API: `POST /api/nodes/<goal>/milestones` and `POST /api/nodes` (a goal with its
  first milestone), on the git and the sqlite store. A goal file is written only when it reads back with the old
  milestones plus the new one; one changed meanwhile is refused (409). MCP `add_milestone`, `dasks milestone add`,
  `dasks project add`.
- Cards take an optional `project` (one line, 1-60 characters) on create and update; `GET /api/tasks?project=` filters
  it, slim reads list it, the card panel shows it.
- Agent reads: a 404 on `GET /api/tasks/<id>` lists close ids and a hint; an unknown `?goal=` is a 400 that lists the
  goals; `GET /api/` lists the routes; `DASKS_MCP_READONLY=1` makes the MCP server list and run only read tools.

**Runner**

- A red main's fix card starts first: a card of kind `bug` whose title starts with `main is red:` goes before every
  other ready card, past the PR-first limit, and the spec pass writes its spec first. See docs/runner.md.
- Skipped runs park the card: a build that ends `RESULT: skipped <why>` with no commits gives the card back with no
  attempt counted, and the runner leaves it alone until the card changes (a write by anyone but a runner, or a new
  spec version). Parks live in the runner state file; nothing new is stored on the board.
- Rethink cards carry a `## Prior findings` section: every finding of the old card's stored review passes with its
  file and line, claim and how it ended, the pass verdicts and the spec review. At most 12 findings and 900 bytes,
  open findings first, secrets redacted and quoted spans left out.
- The goal's todo limit no longer turns a rethink card into an idea when its first body line names a card of the goal.
- A capped card sent back to its spec stage (lane `spec-rework`) starts a new reset epoch when its rewritten spec turns
  ready, so it can be claimed again; before, it sat in the ready queue and every claim was refused (`409 retry-cap`).
- A closed or merged PR of an earlier attempt is never used for the hand-back: the runner opens a new draft PR.

## 1.2.0 — 2026-11-25

- Optional SQLite board store: with `store.mode` `sqlite` in `config.json` the board keeps its `data/` files as rows of
  one SQLite file (`node:sqlite`, no new dependency), so a write is one transaction instead of a lock, a journal and a
  git commit. `node bin/board-store.ts import` fills the store once from the data repo; `compare` and `status` check
  it. The server refuses to start (exit 2) on a store that is missing, empty or another board's. `store.mode` `git`
  stays the default and behaves as before. See docs/storage.md.
- SQLite store export: `node bin/board-store.ts export` replays the store's writes as git commits (one per write, same
  message) into the store's own bare export repo, and `compare --export` checks it. In sqlite mode the backup exports
  first and pushes that branch, the digest and the decisions check read their history from it, a schema migration
  keeps a copy of the db, and `dasks check`, `dasks-digest` and `bin/verify-decisions.ts` read the store.
  `restore --from <copy>` puts such a copy back and resumes the export. See docs/storage.md.
- Live window: while the runner builds, reviews or fixes a card, it posts the agent's newest steps and the worktree's
  diff since the run started to `POST /api/tasks/<card>/live` (agent token), and `GET /api/tasks/<card>/live` reads
  them back. Both sides redact secrets; sensitive and config files show no content; steps, files and diff bytes are
  capped, and the board keeps it in memory only, never in `data/`. `DASKS_RUNNER_LIVE_MS` sets the interval (`0` = off).
  See docs/runner.md.
- Card panel: a "Live" section shows a running card's newest steps, its phase, and the changed files with a coloured
  diff (folded); it updates on the board's `live` event and keeps the last state after the run. A card without live
  data shows nothing new.
- Hands-off mode, off by default: `dasks hands-off on|off|status` sets `hands_off.enabled` in `config.json`, read on
  each request (no restart). While it is on, `GET /api/merge-ok` answers 410 and `dask captain-merge` lands a card on
  green CI and a clean review without a merge OK; review cards show no approve/reject; a build-stage park, question,
  ask, needs-user outcome or retry cap becomes a card note (a doing card goes back to its spec stage) unless it is a
  taste pick or about money, deleting data, a secret or credential, a physical device or a UI choice. `/api/status`,
  `/api/health`, `/api/board` and `/api/captain` report `hands_off`. See docs/captain.md.
- Specs: a later spec version may reach 1,600 words in total (room for a fix line, a decision or an answer, on a full
  spec); the first version stays at 1,500. The spec writer prompt and the `spec-writer` skill say so. See docs/specs.md.
- Specs: a spec versions folder that cannot be read (a permission error, a file in its place) answers 503 with
  `Retry-After`, never "no spec yet" (404, version 0), and a `PUT /spec` on it stores nothing, so a second version 1 is
  never written over a stored spec. `GET /api/asks` and `/asks.md` still answer 200: such a card is listed under
  `unavailable` with the reason, and every other card's decision is served.
- Touches from the real PR: a PR file whose name holds glob characters (`app/[id]/page.tsx`, `[slug].ts`) now holds
  that one file. It used to be read as a pattern cut at `[`, so it held its whole folder (or, at the repo root, was
  dropped). See docs/cards.md.
- Code map: Swift access-level imports (`public import X`, `package import X`, `internal`, `fileprivate`, `private`) are
  read as the same edge as `import X`.
- Secret scan: a gitleaks run that exits 0 is clean only when it prints its `N commits scanned` summary and no error
  line. gitleaks also exits 0 when its own `git log` fails (an `ERR [git]` line), for example for a base the clone does
  not have; the runner then pushed a branch nothing had scanned. Now the runner's push, its saved-work push and
  `dask submit` refuse to push in that case. A count of 0 (a delete-only commit) is still clean. See docs/runner.md.
- Secret scan: merge commits are scanned by their first-parent diff (`--diff-merges=first-parent`), so a secret added
  only while merging is caught; plain `git log -p` shows no patch for a merge.
- `dasks ci`: every ssh call to another Mac sends keepalives and ends after `DASKS_CI_REMOTE_SEC` seconds (default 900),
  so a host that hangs fails that step instead of holding the command for hours. See docs/ci-runners.md.
- `GET /api/start` marks messages read only after the reply was sent in full, so a reply that fails on the way (a reset,
  a closed connection) leaves them unread. `HEAD` never marks them read, and under auth `enforce` only a caller whose
  token proves the actor name moves its read cursor; anyone else still gets the text, as a peek.
- Read cursors of names that differ only in case (`Spec@host1`, `spec@host1`) keep separate files on a case-insensitive
  disk. An all-lower-case name keeps the file it had.
- Every secret compare goes through one helper that checks the length first, so a client-sent value of another byte
  length is a refusal, never a 500.
- `GET /api/board`: one reply (and one gzip, made off the main thread) per data version is reused for 3 seconds, so a
  burst of reloads from open pages no longer rebuilds and compresses the whole board for each tab and stalls the board.
  A write still shows at once, also in a gzip reply that was being built when the write finished; `now` and `stuck`
  may be up to 3 seconds old.
- Tests: a test server that was already killed is torn down at once instead of hanging until the test timeout, and a
  fleet test that could fail by chance no longer does.
- Card create: the near-duplicate check no longer refuses a title whose slug has no a-z0-9 (they all share the `task`
  fallback id), a title like `Phase` while `Phase 2` (`<goal>.t-phase-2`) is open, or two long titles that share only their
  first 40 slug characters. A real repeat (the same normalized title) is still 409.
- Card create: the intake todo limit holds only a create that lands in todo; a card filed straight into review at the limit
  is written instead of becoming an idea.
- Card create: a retry is never replayed onto a done or cancelled card; filing the same create again after a cancel makes a
  new card.
- Release: the board checks the caller (the request's actor), not the `who` it sends. Releasing a claim you do not hold, or
  naming someone else, needs `force`.
- Outcomes: a needs-spec outcome that arrives after the run was already closed as failed (or is sent again) still moves the
  card to spec-rework for its owner, with the question kept.
- Ideas: the ideas file cap is 8 KB per idea (300 ideas), so the 300-idea count is the limit, also for ideas written in
  3-byte characters (the fixed 128 KB cap refused new ideas after about 100 long ones).

## 1.1.1 — 2026-11-16

- Rethink cards: while a rethink card is open (not done, not cancelled), the card it replaces no longer asks you for a
  decision. A card in review that is blocked at the review limit and named by an open card's `rethink:` line gets no
  `decision_request` on `/api/board` or `/api/tasks/<card>` (so no approve/reject on its panel), leaves the review
  triage page, lists no skipped steps in the daily summary and is not `review-stale` in `/api/stuck`, project status or
  the digest. The board's write checks still treat it as asking. It still asks as before when it has `needs_user` or `approvals` set, when the rethink card is done or
  cancelled, when it is no longer blocked at the limit, and when the board cannot read the facts it needs. See
  docs/runner.md.

## 1.1.0 — 2026-11-16

- Needs a Node release with its October security fixes: 22.23.4+, 24.22.1+ or 26.12.1+. The installer refuses an
  older or pre-release Node, and the board warns when it runs on one. Upgrade Node before you pull this version.
- Specs: `PUT /spec` refuses (422) a spec over 1,500 words, with a reason that says what to cut. A spec says what to
  build, why and how to tell it is done, never how to build it; the spec writer prompt and the `spec-writer` skill say
  so. Specs stored over the cap before this stay readable and still take shorter or auto-ok-only writes. See
  docs/specs.md.
- Runner: the build prompt tells the agent to read the code around the change before a feature, reproduce a bug before
  fixing it, and that a quick throwaway prototype is fine when the approach is unclear. The `dasks` skill says the same.
  See docs/runner.md.
- Project status: `GET /api/status` (every project) and `GET /api/status/<app>` (one) say where a project stands: cards
  per status, what is in progress, what is blocked and on whom, what finished in the last 7 days, and the version's
  progress when version mode is on. `?format=text` gives plain text. The same answer is MCP `project_status` and
  `dasks status [app]`. Read-only. See docs/api.md.
- Runner: a card whose review is not clean after pass 2 no longer just waits. The runner files a rethink card
  (`<card>-rethink-1`, its body starting `rethink: <card>`) with the open findings and the old card's text, asking to
  re-check the design and change the approach; as a new card it gets its own 2 review passes. A rethink card stopped at
  the limit gets the next one, up to `runner.rethinks` (default 3, `0` = off) in one line of cards; then the card waits
  for you. When the rethink card is done, a later look cancels the old card (and any card above it in the line still at
  the limit) as `superseded by <rethink card>`, comments on and closes its PR (the branch is kept) and moves cards that
  waited on it to the rethink card. See docs/runner.md.
- Touches from the real PR: after the runner opens or updates a card's PR, it stores the files the PR head changes on
  the task (`touches_actual`, with the head commit in `touches_sha`). When the card is worked again, the board's claim
  check holds those files instead of the planned `touches:` line, so a card no longer blocks paths it never changed.
  The list is capped (a long one is shortened to folders), never counts toward the size limit, and is cleared by a new
  PR link. GitHub PRs only; when the list cannot be read, the `touches:` line holds as before. See docs/cards.md.
- Runner: a code map. Each project clone gets a map of which file imports which (TS/JS, Python, Rust, SwiftPM), built
  from the git tree at `origin/main` in the background, with no model and within file, byte and time limits. When a
  claimed card changes a file one import away from a file another card in the same repo is changing, the runner logs a
  warning and writes one note on the card. It is only a warning: nothing is held. The board's exclusive claim reply now
  lists those other cards (`beside`). See docs/runner.md "Code map".
- Code review rule: at most 2 passes per PR. Pass 1 reviews the whole change; pass 2 only re-checks pass-1 findings and
  regressions from the fixes; the board and `dask review-record` refuse a third pass (older stored pass-3 rows stay
  readable). A finding blocks only if it carries a repro (a `repro:` line with the command or input and the wrong
  result) or is tagged `[security]`, `[data-loss]`, `[approval]` or `[money]`; the P level no longer blocks. Other
  findings go under `## Follow-ups` in the PR body. The runner now runs pass 2 after its fix pass; not clean after it,
  the PR stays a draft, the card is blocked with the open findings and you get a message. Spec reviews are unchanged.
  See the `review-loop` skill and docs/runner.md.
- Runner: a build that stops before it finishes keeps its work. Uncommitted changes become a WIP commit (secret-shaped
  files stay out), gitleaks scans the new commits, and `dasks/<card>` is pushed to origin; a finding, a failed scan or a
  missing gitleaks pushes nothing. The card's note says where the work is, or that it was not saved and why, and a failed
  save never holds up the hand-back. The next run on any Mac starts from the saved branch when it is still usable, and
  its prompt says it is continuing. See docs/runner.md.
- Runner: an unattended build that meets a step only you can do (a login, signing, a paid purchase, a physical device, an
  approval) skips that one step, never fakes it, and finishes the rest. It reports `HUMAN-STEP: <step> -- <why>` above its
  `RESULT:` line; the runner writes that as a card note and in the PR body, and the daily summary (data, text and page, in
  English and Korean) lists the step until its card ends. A card that is only that step stops as before and is never
  reported as built. See docs/runner.md.
- Version mode, opt-in per project: a goal's `version_target` (`POST /api/nodes/<goal>`, checked by `dasks check`) names
  the milestone it builds now. New cards without a milestone go there, and the runner starts only its cards (`p0` apart),
  logging the rest as skipped. `GET /api/versions` and the Goals page show progress. A ready version gets one gate card
  that asks you to judge it; `launch_gate: <milestone>` marks cards that do not hold it back. No target, no change. See
  docs/versions.md.
- Captain: `dasks-captain` writes once in the captain chat when the watch has not looked at the board for
  `captain.watch_gap_sec` (default 600 s, 0 = off), and once more when it is back. The captain skill now says to stay
  light: short jobs only, anything longer goes to a background subagent. See docs/captain.md.
- `dasks-ci` (optional): runs a repo's GitHub Actions jobs on your own Macs as self-hosted runners. `plan` sizes a Mac
  from its cores and RAM, `add` installs that many official runners (checksum-checked, registered with a token passed
  over stdin, run by their LaunchAgent) on this Mac or an ssh host, `list` and `remove` manage them. A job hook caps
  jobs at once per Mac across repos. Public repos are refused unless `--allow-public-repo`. See docs/ci-runners.md.
- `dasks-ci add` needs the user logged in at the host's screen and stops before registering when there is no login
  session; runners are loaded into `gui/<uid>` with `launchctl bootstrap` (and checked there after the online wait), so
  they no longer stop when the ssh session that added them ends. `remove` unloads them the same way. Labels GitHub adds
  itself, and repeats, are dropped from `--labels`.

## 1.0.0 — 2026-11-03

First public release.

- Board server and web UI on 127.0.0.1 (English and Korean), with the board's data in a local git repo.
- `dasks` MCP server for Claude Code and Codex; `dasks` / `gb` and `dask` CLIs; `dasks`, `review-loop` (cross-model
  review) and `captain` skills. A card's implementer and reviewer must be of different model families.
- Agent tokens on by default: the installer issues one and stores the connection in `~/.dasks/client.json`.
- Card runner (`dasks-runner`, optional): builds ready cards in worktrees, gets a cross-model review, scans with
  gitleaks, opens draft PRs and hands cards back. Never merges.
- Optional merge gate hook: an agent's `gh pr merge` runs only after you approve that exact PR head on the board.
- `install.sh` / `uninstall.sh` that record what they make and touch nothing else.
- Fleet (optional): `--listen` puts the board on a private network (agent tokens enforced, a machine token per Mac via
  `dasks machine add`), `install.sh --join` sets up another Mac, runners send heartbeats (`dasks fleet`, the Fleet page)
  and the board gives back the cards of a runner that went quiet.
- Captain (optional): `dasks-captain` holds the board's one captain lease and runs Claude Code, Codex or another CLI
  with the `captain` skill; `dasks-captain-watch` prints the events to act on; `dask captain-merge` merges only on green
  CI, a clean cross-model review of the exact head and no `risk-paths.txt` match; a captain chat on the Fleet page that
  never approves anything. The runner records its cross-model review on the board (`dask review-record` for your own).
- Runner: past `timeout_min` a run whose worktree still changes is kept, as one whose log still grows; a quiet one stops
  after `idle_min`, every run at `max_min`. A Claude build that exits without a RESULT line gets one "continue" in its
  session (`runner.nudge`).
- Runner: PR first. A repo with more open PRs than `runner.pr_limit` (default 10, counted with `gh`) starts no new
  card; the runner logs why and `dask runner status` shows it. Without a working `gh` it starts cards without that limit.
- Web UI: done ticker. One line under the top bar lists cards finished since this browser last pressed Got it (first
  visit: the last 24 h; at most 7 days), three at a time with "+N more". It is for people only: no MCP tool, CLI or
  route carries it.
- Project profile: each project keeps its why, what works today and what is missing, read from its code. MCP
  `get_profile` / `set_profile`, CLI `dasks profile`, `POST /api/nodes/<goal>` with `{profile}`, checked by `dasks check`
  and shown on the project page.
- `dasks-secret` (optional, `./install.sh --with-secrets`): secrets for agents in the login Keychain. Values are typed
  into a native masked window only; `run` asks for one Touch ID / password approval and starts the command with each
  value in an env var. Per-label agent allowlists (`allow` / `disallow`, human only), commands refused for agents
  (shells, `env`, inline interpreters, network tools, wrappers, `git push`, publishing), an audit log without values.
  `dask secrets <card>` shows what a card's `secrets:` still need; the runner does not start such a card and leaves the
  human the commands on it. docs/secrets.md.
- Spec writing ([docs/specs.md](docs/specs.md)): the `spec-writer` skill (Claude Code and Codex); the runner's spec
  pass (`runner.spec`, default on): with no ready card to start, one harness drafts a spec from a read-only view of the
  project's default branch (a GitHub `owner/name` is read through a shallow `gh` clone), the other attacks it, one
  revision after each failing pass, two full review passes then at most one narrow pass, recorded under the reviewer's name;
  ready, or draft with the findings as a card note. Open questions are scored often × bad: security, data-loss and
  approval questions always block, plain what/where/done questions under 30 become implementer decides. A Mac with one
  harness drafts only. `dask spec <card> [--file F]` runs the same loop from a session. The tool that wrote a spec is
  never picked to build it. `impl: claude` / `review: codex` pass the card contract.
- Spec finish line: every new spec carries `done_when:` (what the user sees when it is done) and `done_at: pr | live`
  (older specs are grandfathered with a warning). A `live` card that would close without a check moves to review on the
  `live-check` lane; `dask verify <card> --evidence … --commit <sha>` records the check and closes it.
- Static type checking: strict `tsc --noEmit` over the code and the tests (`npm run typecheck`), no build step; Node
  still runs the TypeScript directly. `npm run verify` = typecheck + tests.
- Checked boundaries: each write route parses its request body into a typed value (a wrong type is a 400 naming the
  field), and a task file whose frontmatter is not a card (a list where one value belongs, a bad id, status or kind) is
  a load error that `dasks check` reports, not a card with made-up fields.
- Recovery state is kept, never deleted: an unreadable write journal is moved aside and every write stops with a 503
  that says what to do until a human removes it (`dasks check` reports it); an unreadable runner state file is moved
  aside and the runner starts no card until it is resolved (`dask runner status` says STOPPED).
- Bounded subprocesses: every git call of the board is killed after 15 s (`DASKS_GIT_TIMEOUT_MS`) and the write it
  served is rolled back, so a hung git cannot stop the server; the runner's board calls have a deadline too.
- Durable writes: files are fsynced before the rename and their directory after it.
- Readiness: `/api/health` is 200 and `ready: true` only when the spec index, the write journal, the schema and every
  board file are sound, else 503 naming the part; `install.sh` waits for it.
- Upgrades: `data/schema.json` holds the board's schema version; the server migrates an older board at start, after a
  git bundle backup, one commit per step, and refuses a board newer than the kit. docs/upgrade.md: back up, upgrade,
  verify, roll back.
- Board data backup (optional): with `backup.remote` the board pushes its data repo's commits every `backup.every_min`
  minutes (default 10) to one branch named for the board, fast-forward only, never forced; a commit that carries
  `run/` or a secret is refused; a URL with a password is refused at start. A failing push is a `/api/health` warning
  (never a 503) and a `dasks check` line. `dasks backup status|now`; docs/upgrade.md has the restore steps.
- Runner self-update: on a Mac that joined a fleet (`runner.update`) the runner fast-forwards its kit checkout to the
  remote's default branch between cards, runs `npm ci --omit=dev` when the lockfile changed and restarts; it holds and
  says why on a dirty, diverged or off-branch checkout or when the new kit needs a newer board schema. The heartbeat
  carries the kit commit and the hold; `dasks fleet` and the Fleet page mark machines behind the board's kit.
- Bugs first: cards of the new kind `bug` come right after your pushes in `dask ready`, MCP `ready_tasks` and the
  runner's start order. Board schema 3 (no file changes): an older kit refuses a board that may hold bug cards.
- Review triage page (More → Review, `GET /api/review-triage`): cards in review with a PR in the order to clear them
  (ready to merge, needs a fix, waiting on CI, waiting on review, stale), from the board's review records and PR status
  the board reads with bounded, cached `gh` calls. Read-only.
- Daily summary: once a day at `summary.at` (default 08:30, this Mac's time) the board writes what finished, what waits
  on you, what is stuck and what failed; shown at the top of the board until dismissed, `GET /api/summary`, MCP
  `get_summary`, `dasks summary`. Never sent anywhere.
- Fleet transport: a listen address beyond this Mac needs TLS (`server.tls`, `install.sh --tls-cert/--tls-key`) or an
  explicit, unsafe `server.allow_plain_http`; clients take https URLs and a CA file (`--ca-file`, `DASKS_CA_FILE`).
  docs/auth.md says plainly what one macOS account does not separate, and how a separate user does.
