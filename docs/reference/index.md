# Dasks Reference Index

Quick lookup for installer flags, CLIs, MCP tools, HTTP routes, environment variables, storage, and agent skills. Each section links to the canonical specification under `docs/`.

## Installer & Uninstaller

| Command / Option | Purpose |
|---|---|
| `./install.sh` | Install board server, LaunchAgent, CLIs, skills, and MCP registrations |
| `--team` | Install isolated Team Mode board (`~/.dasks-team`, port `4748`, SQLite, `dasks-team` MCP) |
| `--owner HANDLE` / `--owner-login EMAIL` | Initial Owner handle and Tailscale login (with `--team`) |
| `--tailscale-host FQDN` | Tailscale HTTPS hostname for Unix-socket SSO proxy (with `--team`) |
| `--profile NAME` | Install isolated `~/.dasks-<name>` profile (`dev.dasks.<name>.server`, `dasks-<name>` MCP) |
| `--port N` | Serve board on port `N` (default `4747`, or `4748` with `--team`) |
| `--passphrase-file F` | Read board login passphrase from first line of file `F` |
| `--with-runner` | Install and enable `dasks-runner` LaunchAgent ([docs/runner.md](../runner.md)) |
| `--with-merge-gate` | Install Claude Code hook blocking `gh pr merge` without signed merge OK |
| `--with-secrets` | Build and install Swift `dasks-secret` CLI ([docs/secrets.md](../secrets.md)) |
| `--listen ADDR` | Listen on an additional private network address ([docs/fleet.md](../fleet.md)) |
| `--tls-cert F --tls-key F [--ca-file F]` | Enable HTTPS (required with non-loopback `--listen`) |
| `--allow-plain-http` | Allow plain HTTP on `--listen` (trusted VPN only; unsafe on shared networks) |
| `--join URL --token-file F [--machine M] [--ca-file F]` | Join an existing board from another Mac (client + optional runner only) |
| `--no-launchd` | Skip LaunchAgent installation |
| `--no-claude-mcp` / `--no-codex-mcp` | Skip MCP registration for Claude Code or Codex |
| `--dry-run` | Print planned changes without modifying files |
| `./uninstall.sh [--team \| --profile NAME] [--purge]` | Stop runner and board, remove installed artifacts (`--purge` also deletes profile home) |

## `dask` CLI (Card Workflow)

Located at `bin/dask`. Uses `$DASKS_URL` / `$DASKS_TOKEN` or `~/.dasks/client.json`.

| Command | Action |
|---|---|
| `dask ready [--app A] [--all]` | List launchable cards (`--all` includes unready specs) |
| `dask card <card>` | Print card spec (or board body if no spec exists) |
| `dask status <card>` | Show status, claim, PR, spec state, now line, and handoff |
| `dask start <card> [--tool T] [--no-copy]` | Print and copy paste-ready prompt for an agent session |
| `dask claim <card> [--tool T] [--force]` | Claim card (`doing`) without branching |
| `dask begin <card> [--tool T] [--worktree] [--force]` | Claim card, branch `human/<card>` (or worktree), and print prompt |
| `dask now <card> "<line>"` | Set current status line (<= 120 chars; `""` clears) |
| `dask stage <card> <stage>` | Set work stage (`building`, `reviewing`, `waiting-ci`, `merging`, `merged`) |
| `dask alive <card>` | Renew claim freshness without moving `stage_at` |
| `dask alarm <card> (--in 10m\|2h \| --at ISO) "<prompt>"` | Schedule a wake-up alarm (1m–24h, max 3 pending per card) |
| `dask alarms <card>` / `dask alarm-cancel <card> <id>` | List or cancel card alarms |
| `dask submit <card> --summary S [--tool T] [--dry-run] [--handoff TEXT]` | Run gitleaks scan, push `human/<card>`, open draft PR, move card to `review` |
| `dask review <card> --pr URL [--note T] [--handoff TEXT]` | Move card to `review` with PR URL and Context fields |
| `dask done <card> (--pr URL \| --result TEXT) [--note T] [--handoff TEXT]` | Move card to `done` |
| `dask release <card> [--note T] [--handoff TEXT]` | Release claim back to `todo` (or `review` if non-draft open PR exists) |
| `dask block <card> --note T` / `dask unblock <card> --note T` | Set or clear a Spec block on the board |
| `dask card-write <card> --file F --expected-version N` | Write spec file with optimistic version check (`PUT /spec`) |
| `dask spec <card> [--tool T] [--file F] [--repo PATH\|owner/name]` | Draft (or upload `F`) and adversarially review spec across model families |
| `dask verify <card> --evidence "<text>" --commit SHA` | Mark a `done_at: live` card in `live-check` as `done` |
| `dask review-record <card> --head SHA --impl I --reviewer R --verdict clean\|open --answer-file F` | Record cross-model review pass (max 2 passes per PR) |
| `dask captain-merge <card> [--method squash\|merge\|rebase] [--dry-run]` | Captain-only merge verifying CI, cross-model review, and `risk-paths.txt` |
| `dask lesson add <app> "<text>" [--task <card>] [--files a,b]` | Propose a project lesson |
| `dask runner status` | Inspect local runner state, daily cap, backoff, and held repos |
| `dask secrets <card> [--agent A]` | Check whether card's `secrets:` labels are stored and allowed |
| `dask who` / `msg` / `inbox` / `wait` | Inspect participants and exchange card messages (`<= 2 KB`, no secrets) |

## `dasks` CLI (Alias: `gb`)

Located at `bin/dasks` (`mcp/board-cli.mjs`). Supports `--json` on reads.

| Command | Action |
|---|---|
| `dasks goals` / `milestones [app]` / `stuck` / `status [app]` / `intake` | Read board health, milestone progress, blockers, and project status |
| `dasks tasks [--app A] [--status S] [--owner O] [--mine] [--q TEXT] [--lane L] [--project P]` | Filter cards across the board |
| `dasks show <id>` / `new <app> "<title>"` / `update <id>` / `claim` / `finish` / `release` | CRUD and lifecycle operations on cards |
| `dasks project add <id> "<title>" --milestone M --milestone-title T --criteria "a\|b"` | Create a project goal and its first milestone |
| `dasks milestone add <app> <id> "<title>" --criteria "a\|b"` | Add a milestone with checkable criteria |
| `dasks views` / `view <app>` / `view set` / `structure <app> kanban\|threads\|list\|tree` | Inspect or update project page layouts |
| `dasks profile <app>` / `profile set <app> <file\|->` | Read or replace a project's `features` and `gaps` profile |
| `dasks ideas [app]` / `idea add\|update\|promote` | Manage "Ideas for later" |
| `dasks lessons [app]` / `lesson add\|update` | Read or manage project lessons |
| `dasks fleet` / `machine add\|list\|revoke <name>` | Inspect fleet heartbeats and manage machine tokens |
| `dasks captain` / `captain chat read\|reply` | Inspect captain lease and read/reply to captain chat |
| `dasks hands-off on\|off\|status` | Toggle hands-off mode on the board Mac |
| `dasks backup status\|now` / `summary` | Check or trigger git backup; read latest daily summary |
| `dasks i18n fill [--dry-run] [--app A] [--batch N]` | Fill missing Korean/English card and idea titles via `claude -p` |

## Companion Executables

| Binary | Role | Canonical Doc |
|---|---|---|
| `bin/dasks-server` | Runs `src/server.ts` HTTP board server | [docs/api.md](../api.md) |
| `bin/dasks-runner` | Runs autonomous build/spec polling daemon (`--once`, `--status`) | [docs/runner.md](../runner.md) |
| `bin/dasks-captain` | Holds captain lease and launches captain harness (`--dry-run`, `--harness`) | [docs/captain.md](../captain.md) |
| `bin/dasks-captain-watch` | Emits `REVIEW`, `BLOCKED`, `QUIET`, `IDLE`, `CHAT` event lines | [docs/captain.md](../captain.md#the-watch) |
| `bin/dasks-ci` | Plans, installs, lists, and removes macOS GitHub Actions runners | [docs/ci-runners.md](../ci-runners.md) |
| `dasks-secret` | Keychain + Touch ID secret injector (`store`, `run`, `allow`, `disallow`, `list`, `check`, `delete`) | [docs/secrets.md](../secrets.md) |
| `bin/dasks-check` | Validates board data integrity, profiles, milestones, and store | [docs/storage.md](../storage.md) |
| `bin/board-store.ts` | Manages optional SQLite board store (`import`, `compare`, `export`, `restore`, `status`) | [docs/storage.md](../storage.md#commands) |
| `bin/dasks-tokens.ts` | Issues, lists, and revokes agent/machine tokens | [docs/auth.md](../auth.md#token-stores) |
| `bin/dasks-passphrase.ts` | Sets or rotates the board login passphrase hash | [docs/auth.md](../auth.md#you-the-board-login) |
| `bin/dask-merge-gate` | Claude Code hook blocking `gh pr merge` without signed merge OK | [docs/api.md](../api.md#reads) |
| `bin/verify-decisions.ts` | Verifies the signed human decision ledger witness | [docs/storage.md](../storage.md) |

## `dasks` MCP Server (39 Tools)

Entry point: `mcp/dasks-mcp.mjs` (`bin/dasks-mcp`). Set `DASKS_MCP_READONLY=1` to expose only the 15 read-only tools.

| Category | Tools |
|---|---|
| **Goals, Milestones & Status (6)** | `list_goals`, `list_milestones`, `add_milestone`, `project_status`, `get_profile`, `set_profile` |
| **Cards & Execution (11)** | `list_tasks`, `ready_tasks`, `get_task`, `dask_start`, `create_task`, `update_task`, `claim_task`, `finish_task`, `release_task`, `reset_attempts`, `card_alarm` |
| **Specs (5)** | `get_spec`, `put_spec`, `review_spec`, `block_spec`, `unblock_spec` |
| **Check Items & Messages (6)** | `report_item`, `get_items`, `card_who`, `card_msg`, `card_inbox`, `card_wait` |
| **Views & Daily Summary (4)** | `get_view`, `set_view`, `set_structure`, `get_summary` |
| **Ideas & Lessons (7)** | `list_ideas`, `add_idea`, `update_idea`, `promote_idea`, `list_lessons`, `add_lesson`, `update_lesson` |

## HTTP API Overview

All routes are documented in full in [docs/api.md](../api.md).

| Area | Key Routes |
|---|---|
| **Health & Discovery** | `GET /api/health`, `GET /api/`, `GET /api/whoami` |
| **Board & Tasks** | `GET /api/board`, `GET /api/tasks`, `GET /api/tasks/<id>`, `GET /api/ready`, `GET /api/start`, `GET /api/stuck`, `POST /api/tasks`, `POST /api/tasks/<id>` |
| **Claims & Lifecycle** | `POST /api/tasks/<id>/claim`, `/release`, `/finish`, `/outcome`, `/alive`, `/live` |
| **Specs & Reviews** | `GET\|PUT /api/tasks/<id>/spec`, `POST /api/tasks/<id>/spec/review\|block\|unblock`, `GET\|POST /api/tasks/<id>/review-runs`, `GET /api/review-triage` |
| **Messages & Alarms** | `GET\|POST /api/tasks/<id>/messages`, `/messages/wait`, `/participants`, `GET\|POST /api/tasks/<id>/alarms`, `DELETE /api/tasks/<id>/alarms/<alarm>` |
| **Projects, Versions & Summary** | `GET /api/milestones`, `GET /api/status`, `GET /api/versions`, `GET /api/summary`, `POST /api/nodes`, `POST /api/nodes/<id>` |
| **Fleet, Captain & Backup** | `GET /api/fleet`, `POST /api/fleet/heartbeat`, `GET /api/captain`, `POST /api/captain/lease`, `GET\|POST /api/captain/chat`, `GET /api/merge-ok`, `GET /api/backup`, `POST /api/backup/now` |

## Key Environment Variables

| Variable | Effect |
|---|---|
| `DASKS_URL`, `DASKS_TOKEN`, `DASKS_MACHINE` | Override `~/.dasks/client.json` for one process |
| `DASKS_ACTOR` | Override writer actor name sent in `X-Dasks-Actor` |
| `DASKS_CA_FILE` | Trust custom CA PEM file for HTTPS fleet connections |
| `DASKS_ROOT` | Override board data repository path (default `~/.dasks/data`) |
| `DASKS_LISTEN` | Add a listen address for one server run |
| `DASKS_AUTH_MODE` | Override `auth.mode` (`enforce`, `warn`, `off`) for one server run |
| `DASKS_STRICT_PASSPHRASE` / `DASKS_PASSPHRASE_FILE` | Require root-owned passphrase hash file |
| `DASKS_MCP_READONLY` | Set to `1` to expose only `readOnlyHint` tools in `dasks-mcp` |
| `DASKS_RUN_ID` / `DASKS_RUN_CARD` | Set by runner for `X-Dasks-Run` run fencing |
| `DASKS_CAPTAIN_LEASE` | Set by `dasks-captain` for lease-authenticated captain actions |
| `DASKS_RUNNER_LIVE_MS` / `DASKS_RUNNER_ALARM_MS` | Tune live-window post interval and alarm poll interval (`0` disables) |
| `DASKS_SLOW_REQUEST_MS` | Threshold in ms for slow-request stderr logging (default `3000`) |
| `DASKS_CI_REMOTE_SEC` | SSH timeout in seconds for remote `dasks-ci` calls (default `900`) |

## Agent Skills & Deep Canonical Docs

- **Skills:** [`dasks`](../../skills/dasks/SKILL.md) · [`spec-writer`](../../skills/spec-writer/SKILL.md) · [`review-loop`](../../skills/review-loop/SKILL.md) · [`captain`](../../skills/captain/SKILL.md)
- **Canonical Deep Specs:** [api.md](../api.md) · [auth.md](../auth.md) · [captain.md](../captain.md) · [cards.md](../cards.md) · [ci-runners.md](../ci-runners.md) · [fleet.md](../fleet.md) · [runner.md](../runner.md) · [secrets.md](../secrets.md) · [specs.md](../specs.md) · [storage.md](../storage.md) · [upgrade.md](../upgrade.md) · [versions.md](../versions.md)
