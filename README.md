<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dasks: a local & team task board for you and your coding agents" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![CI](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-ready-d97757.svg)](FOR_AGENTS.md)
[![Codex](https://img.shields.io/badge/Codex-ready-111111.svg)](FOR_AGENTS.md)
[![macOS](https://img.shields.io/badge/macOS-only-lightgrey.svg)](#install)

**English** · [한국어](README.ko.md)

> **Attention is limited and the most valuable thing you have.**
> Agents carry the work, and every question that reaches you earns its place.

Dasks is a macOS task board built for **solo developers** and **high-agency teams** working with coding agents (Claude Code, Codex, or any shell-capable agent). Write a card, let an agent build and cross-review it into a draft PR with structured verification evidence, and decide what merges.

Every board change lives in a plain git repository of YAML and Markdown files (with an optional WAL SQLite store for multi-user teams). Nothing listens beyond `127.0.0.1` unless you explicitly expose a [Team Mode Tailnet board](#team-mode-5-minute-handoff) or a [multi-Mac fleet](#captain-and-fleet).

[Quick Start](#quick-start) · [Team Mode](#team-mode-5-minute-handoff) · [See It](#see-it) · [Documentation](#documentation) · [What You Get](#what-you-get) · [Use It](#use-it) · [Runner](#runner) · [Captain & Fleet](#captain-and-fleet) · [Uninstall](#uninstall)

## Quick Start

Pick your path:

| Mode | Who it's for | Time | Command / Flow |
|---|---|---|---|
| **Teammate (Joining a Team Board)** | Joining an existing team board | **30 sec** (zero install) | Open team URL → **Agent tokens** → **Copy prompt** → paste into Claude Code / Codex |
| **Team Admin (Hosting for a Team)** | Hosting a shared Tailnet board | **5 min** | `./install.sh --team --owner <you> --tailscale-host <fqdn>` + `tailscale serve` |
| **Solo (Personal Mac)** | Personal local board on your Mac | **2 min** | `./install.sh` → `open http://127.0.0.1:4747` |

> [!TIP]
> **Running both Solo and Team on the same Mac?** `--team` installs completely isolated under `~/.dasks-team` (port `4748`, SQLite store, LaunchAgent `dev.dasks.team.server`, MCP `dasks-team`). Your personal `~/.dasks` board, tokens, and ledgers are never touched.

## Team Mode (5-Minute Handoff)

Team Mode follows a simple principle: **each teammate brings their own agent (BYO-Agent), humans stay card owners, and shared team resources unlock once an Owner approves a project.**

```mermaid
flowchart LR
  subgraph Team["Teammates (Any Mac / Tailnet)"]
    M1["Alex + Claude Code\n(claude via alex)"]
    M2["Mina + Codex\n(codex via mina)"]
    M3["Jun + Any Agent\n(agent via jun)"]
  end
  TS["tailscale serve\n(0600 Unix Socket SSO)"] --> Board["Team Board Server\n(SQLite + ~/.dasks-team)"]
  Team -->|Browser SSO + One-Paste Token| TS
  Board -->|Project Approval & Alerts| Slack["Slack (Zero-Dep\nNotify / Socket Mode)"]
  Team -->|Draft PR + Evidence| GH[("GitHub")]
```

### Step 1 — Team Admin (5 minutes, once)

Requires **macOS**, **Node.js** (`22.23.4+`, `24.22.1+`, or `26.12.1+`), **git**, **python3**, and **Tailscale** (optional for Tailnet SSO).

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh --team \
  --owner alex \
  --owner-login alex@acme.com \
  --tailscale-host dasks.tailnet.ts.net
```

1. **Add your teammates** in `~/.dasks-team/data/config.json` under `team.members` (handle → Tailscale login, display name, optional Slack user ID), then reload:
   ```bash
   launchctl kickstart -k gui/$(id -u)/dev.dasks.team.server
   ```
2. **Expose on your Tailnet** via the dedicated `0600` Unix domain socket (never trusts `Tailscale-User-Login` on loopback TCP):
   ```bash
   tailscale serve --bg unix:$HOME/.dasks-team/data/run/tailscale-proxy.sock
   ```
3. **Share the URL** (`https://dasks.tailnet.ts.net`) with your team!

### Step 2 — Teammates (30 seconds, zero install)

Teammates do **not** need to install Dasks or configure MCP just to connect their coding agent:

1. Open `https://dasks.tailnet.ts.net` (auto-signed in via Tailscale).
2. Click **Agent tokens** → choose your agent name (e.g. `claude` or `codex`) → click **Create** → click **Copy prompt**.
3. Paste that prompt into Claude Code, Codex, or any shell-capable agent.
4. Watch the live **`Listening`** badge turn green as your agent connects over `/api/wait` — and click **Disconnect** anytime to immediately revoke the token and close every live stream.

*(Optional)* For full `dask` CLI & MCP inside a team git repo, drop a one-line `.dasks-board` file at the repo root (`profile=team`) so `dask` automatically routes to `~/.dasks-team/client.json` instead of your personal `~/.dasks`.

### What Team Mode Adds

| Capability | How it works |
|---|---|
| **Tailscale SSO + Anti-Spoofing** | Dedicated `0600` Unix socket boundary; automatic `HttpOnly; SameSite=Strict` login with CSRF protection |
| **BYO-Agent `<agent> via <human>`** | Self-service scoped tokens (`run/team-tokens.db`); agents can never approve projects or impersonate another member |
| **One-Paste Agent Connect** | Ready-to-paste `connect_prompt` with `/api/start` catch-up, live `/api/wait` Listening indicator, and instant Disconnect |
| **Project Approval Gate** | Anyone can propose a project (`proposed`) and prototype locally immediately; Owners promote it to `official` (HMAC-chained `approvals.jsonl`) to unlock Slack sync and cloud delegates |
| **Collision Radar & Evidence** | Live banner when two active agents overlap on `touches:` paths; structured verification evidence (`ci_sha`, check pills, artifact links) attached to every card |
| **Zero-Dep Slack Sync** | Stage 1 outbound alerts (`mode: "notify"`) or Stage 2 bidirectional Socket Mode / Events API with explicit channel consent (`/dask sync accept`) — zero extra npm packages |
| **Optional Cloud Delegates** | Opt-in webhook or command runners on `official` projects with single-use card-scoped tokens and `lease_id` fencing |

Full admin & architecture guide: **[docs/team.md](docs/team.md)**.

## Install (Solo / Advanced)

Requires **macOS**, **Node.js** with security fixes (`22.23.4+`, `24.22.1+`, or `26.12.1+`), **git**, and **python3**. Pushing branches requires **gitleaks** (`brew install gitleaks`).

**Path 1: Let your agent guide the install.** Paste this prompt into Claude Code or Codex:

```text
Install Dasks from https://github.com/drake-agent/dasks-kit by following its FOR_AGENTS.md, then show me my first card.
```

**Path 2: Install manually.**

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh
open http://127.0.0.1:4747
```

Enter a board login passphrase of at least 12 characters when prompted. Re-run `./install.sh` at any time to repair or upgrade.

| Option | Effect |
|---|---|
| `--team` | Install an isolated **Team Mode** board under `~/.dasks-team` (port `4748`, SQLite store, LaunchAgent `dev.dasks.team.server`, MCP `dasks-team`) |
| `--owner HANDLE` | Initial Owner of Dasks handle (with `--team`; defaults to `$USER`) |
| `--owner-login EMAIL` | Owner Tailscale login email (with `--team`) |
| `--tailscale-host FQDN` | Tailscale HTTPS hostname, e.g. `dasks.tailnet.ts.net` (with `--team`) |
| `--profile NAME` | Install into an isolated `~/.dasks-<name>` profile alongside your personal board |
| `--port N` | Serve the board on port `N` (default `4747`, or `4748` with `--team`) |
| `--passphrase-file F` | Read the login passphrase from the first line of file `F` |
| `--with-runner` | Install and enable the autonomous card runner ([docs/runner.md](docs/runner.md)) |
| `--with-merge-gate` | Add a Claude Code hook that blocks `gh pr merge` without your signed merge OK |
| `--with-secrets` | Build and install `dasks-secret` (Keychain + Touch ID secret injector) |
| `--listen ADDR` | Listen on an additional private network address ([docs/fleet.md](docs/fleet.md)) |
| `--tls-cert F --tls-key F [--ca-file F]` | Enable HTTPS (required for non-loopback `--listen`) |
| `--join URL --token-file F [--ca-file F]` | Join a board on another Mac (clients, skills, and optional runner only) |
| `--no-launchd` | Skip LaunchAgent creation and start the board manually |
| `--no-claude-mcp` / `--no-codex-mcp` | Skip MCP registration for that tool |
| `--dry-run` | Print planned changes without modifying files |

Every installed artifact is recorded in `install.json`. The installer never overwrites files, links, skills, or MCP entries it did not create.

## How It Works

```mermaid
flowchart LR
  You["You (Browser + Login)"] -->|Decisions & Merge OK| Board["Board Server (127.0.0.1)"]
  Board <-->|YAML & Markdown / SQLite| Data[("Data Repo (~/.dasks/data)")]
  Agents["Claude Code / Codex"] -->|39 MCP Tools + dask CLI| Board
  Runner["Card Runner (Optional)"] -->|Claim, Build, Review| Board
  Runner -->|Build & Cross-Review| Agents
  Agents -->|Draft PR| GitHub[("GitHub")]
  Runner -->|Draft PR| GitHub
  You -->|Merge| GitHub
```

## See It

<img alt="Home: items waiting on you, cards in progress, and project progress" src="docs/assets/home.png" width="100%">

<img alt="Board: cards organized by status across projects" src="docs/assets/board.png" width="100%">

<img alt="Today: decision with recommendation, active work, and finished cards" src="docs/assets/today.png" width="100%">

## Documentation

Browse the full [Documentation Hub](docs/README.md) organized with [Diátaxis](https://diataxis.fr/):

| Quadrant | Focus | Guides |
|---|---|---|
| **Tutorials** | Step-by-step onboarding from install to first card and runner pass | [Getting Started](docs/tutorials/getting-started.md) |
| **How-to Guides** | Focused recipes for day-to-day workflows | [Team Mode & Handoff](docs/team.md) · [Author Cards & Specs](docs/how-to/author-cards-and-specs.md) · [Run an Autonomous Fleet](docs/how-to/run-autonomous-fleet.md) · [Manage Secrets & Auth](docs/how-to/manage-secrets-and-auth.md) · [Upgrade & Backup](docs/upgrade.md) · [CI Runners](docs/ci-runners.md) |
| **Reference** | Exact CLIs, 39 MCP tools, HTTP routes, file formats, and flags | [Reference Index](docs/reference/index.md) · [HTTP API](docs/api.md) · [Cards](docs/cards.md) · [Specs](docs/specs.md) · [Runner](docs/runner.md) · [Captain](docs/captain.md) · [Fleet](docs/fleet.md) · [Auth](docs/auth.md) · [Secrets](docs/secrets.md) · [Versions](docs/versions.md) · [Storage](docs/storage.md) |
| **Explanation** | System boundaries, cross-model safety, and storage tradeoffs | [Architecture & Mental Model](docs/explanation/architecture.md) |

> [!TIP]
> **For AI Agents:** Start with [`llms.txt`](llms.txt) (compact index), [`llms-full.txt`](llms-full.txt) (single-file bundle), [`FOR_AGENTS.md`](FOR_AGENTS.md) (install & verify protocol), or the bundled skills: [`dasks`](skills/dasks/SKILL.md), [`spec-writer`](skills/spec-writer/SKILL.md), [`review-loop`](skills/review-loop/SKILL.md), and [`captain`](skills/captain/SKILL.md).

## What You Get

| Component | Description |
|---|---|
| **Board server & web UI** | Home, Today, Board, Goals, project pages, review triage ([docs/api.md](docs/api.md#review-triage)), daily summary, and English/Korean UI switching |
| **Team Mode & One-Paste Connect** | Multi-human Tailnet board, BYO-Agent `<agent> via <human>` tokens, Copy prompt + live `Listening` / `Disconnect`, Owner-approved projects, collision radar, evidence viewer, zero-dep Slack sync, and optional Cloud Delegates ([docs/team.md](docs/team.md)) |
| **`dasks` MCP server** | 39 tools for Claude Code and Codex covering cards, specs, messages, check items, ideas, lessons, project profiles, status, and daily summaries |
| **`dask` CLI** | Card workflow inside a repository: `ready`, `begin`, `spec`, `submit`, `verify`, `review-record`, `release`, `msg`, `alarm`, `runner status` |
| **`dasks` CLI (alias `gb`)** | Direct board reads and writes from any shell, including project profiles, fleet status, backups, and hands-off mode |
| **Agent skills** | `dasks`, `spec-writer`, `review-loop`, and `captain` installed for both Claude Code and Codex |
| **Card runner** | Optional unattended builder and spec drafter with circuit breaker, overlap gate, SQLite leases, and live window ([docs/runner.md](docs/runner.md)) |
| **CI runners** | Optional `dasks-ci` manager for sized, slot-capped GitHub Actions self-hosted macOS runners ([docs/ci-runners.md](docs/ci-runners.md)) |
| **Secrets & merge gate** | Optional `dasks-secret` Keychain + Touch ID injector ([docs/secrets.md](docs/secrets.md)) and Claude Code merge-gate hook |
| **Captain & fleet** | Optional multi-Mac TLS fleet and single-lease captain session ([Captain & Fleet](#captain-and-fleet)) |

## Use It

Once the `dasks` MCP server is registered (or after pasting a Team Mode `Copy prompt`), speak directly to Claude Code or Codex:

| Prompt | Action |
|---|---|
| `"List my Dasks cards"` / `"Dasks 카드 목록 보여줘"` | Calls `list_tasks` and summarizes cards by project and status |
| `"Make a card in web: a contact form that sends mail"` | Creates a card with title, milestone, and done criteria |
| `"Work demo.t-hello"` / `"demo.t-hello 작업해줘"` | Claims the card, branches `human/demo.t-hello`, builds it, opens a draft PR, and moves it to review |
| `"What waits on me?"` / `"내가 결정할 거 뭐 있어?"` | Lists review and blocked cards with What, Why, Do, Recommend, and After |
| `"Have Codex review the PR for web.t-form"` | Runs a bounded 2-pass cross-model review; only repro or high-risk findings block |
| `"Leave a lesson for the next web card"` | Proposes a project lesson that you confirm on the project page |

Or run the card workflow from your shell:

```bash
dasks new web "Add a contact form" --body $'## Done criteria\n- the form sends a test mail'
dask ready
dask begin web.t-form --tool claude
dask submit web.t-form --summary "Contact form with mail sending"
```

### Guardrails Agents Follow

| Rule | Purpose |
|---|---|
| `## Context` required for `review` and `blocked-on-user` | Gives you What, Why, Do, Recommend, and After in one place |
| Human login required for approvals | Card messages, chat, and other agents never count as approval |
| Mandatory `gitleaks` scan before push | Prevents secrets from reaching git remotes |
| Draft PRs only | Keeps merge authority with you (enforced by the merge gate) |
| Scoped bearer tokens (`0600`) | Blocks unauthorized local scripts, web pages, and privilege escalation ([docs/auth.md](docs/auth.md)) |

## Runner

`dasks-runner` works ready cards while you are away. It claims a card with exclusive `touches:` locking and SQLite leases, builds in an isolated `dasks/<card>` worktree using `claude -p` or `codex exec`, runs a cross-model review (at most 2 passes, one fix pass between them), scans with `gitleaks`, opens a **draft** PR, and hands the card back in `review`.

- **Specs first:** When no ready build card exists, free slots draft and adversarially review specs against a read-only view of the remote default branch (`done_when` and `done_at: pr|live`; see [docs/specs.md](docs/specs.md)).
- **Live window:** Streams recent steps, modified files, and redacted diffs into the card panel every 15 seconds:

<p align="center">
  <img alt="Card panel live window showing agent steps, modified files, and redacted diff" src="docs/assets/live-window.jpg" width="480">
</p>

- **Safety limits:** Repositories with more than `pr_limit` (default `10`) open PRs pause new builds. Repeat-failure circuit breakers park cards whose unchanged spec/body fails consecutively, active runs extend past `timeout_min` while writing (up to `max_min`, default 12 hours), and stopped builds save WIP commits so the next run continues without restarting.

```bash
./install.sh --with-runner
dask runner status
```

Read [docs/runner.md](docs/runner.md) before enabling the runner: agents execute commands unattended in the card's worktree using your local logins.

## Secrets (Optional)

`dasks-secret` stores API keys in your macOS login Keychain and injects them into Touch ID-approved commands as environment variables. Values never enter chat, context, repo files, or shell history.

```bash
./install.sh --with-secrets              # requires Xcode Command Line Tools
dasks-secret store --label maps-key      # masked native prompt, once
dasks-secret allow --label maps-key --agent claude-code
dask secrets <card>                      # verify card secret readiness
```

Read [docs/secrets.md](docs/secrets.md) and [How to Manage Secrets & Auth](docs/how-to/manage-secrets-and-auth.md) for refusal rules and threat boundaries.

## Captain and Fleet

Scale Dasks across multiple Macs with one central board over HTTPS and one long-lived **captain** session that steers the fleet.

```mermaid
flowchart LR
  You["You (Browser Login + Chat)"] -->|Decisions & Chat| Board["Board Server (Primary Mac)"]
  Captain["Captain Session (Single Lease)"] -->|Lease, Watch, Merge Check| Board
  subgraph Fleet["Fleet Macs"]
    R1["Runner 1"]
    R2["Runner 2"]
    R3["Runner 3"]
  end
  Fleet -->|TLS, Machine Tokens, Heartbeats| Board
  Fleet -->|Draft PRs| GitHub[("GitHub")]
  Captain -->|captain-merge when rules allow| GitHub
```

- **Fleet ([docs/fleet.md](docs/fleet.md)):** Run `./install.sh --listen <addr> --tls-cert <pem> --tls-key <key>` on the board Mac, issue per-Mac tokens with `dasks machine add <name>`, and run `./install.sh --join <url> --token-file <f>` on each joining Mac. Quiet runners lose their claims automatically after `fleet.dead_min` minutes.
- **Captain ([docs/captain.md](docs/captain.md)):** Run `dasks-captain` to take the board lease and watch events via `dasks-captain-watch`. `dask captain-merge` merges only when CI is green, a clean cross-model review is recorded for that exact head SHA, and no file in base-branch `risk-paths.txt` changed.
- **Merging stays yours by default:** With `captain.auto_merge: false`, clean PRs still wait for your passphrase-signed merge OK. Turning on `auto_merge: true` or `dasks hands-off on` requires the cross-model review to come from a different Mac than the builder's (`captain.same_machine_review` relaxes this).

## Testing & Packaging

Run the typechecker, golden-path formal state-machine guards, and full test suite:

```bash
npm ci && npm run verify
```

Build a clean release tarball from git-tracked files:

```bash
./scripts/package.sh
# -> dist/dasks-kit-<version>.tar.gz
```

`npm test` runs test files longest-first through `scripts/test-run.ts` using `test/file-times.json`. Refresh timing data from a green CI run with:

```bash
gh run view <run> -R drake-agent/dasks-kit --log | sed -n 's/.*test-run: file-times //p' > /tmp/t.json
node scripts/test-run.ts --times-from=/tmp/t.json
```

## Uninstall

```bash
./uninstall.sh                 # stops runner & personal board, removes installed files
./uninstall.sh --team          # removes ONLY the isolated team board (~/.dasks-team)
./uninstall.sh --team --purge  # also deletes ~/.dasks-team data, tokens, and logs
```

## License

[MIT](LICENSE). Bundled fonts under `public/ds/fonts` use the SIL Open Font License.
