<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dasks: a local task board for you and your coding agents" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![CI](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-ready-d97757.svg)](FOR_AGENTS.md)
[![Codex](https://img.shields.io/badge/Codex-ready-111111.svg)](FOR_AGENTS.md)
[![macOS](https://img.shields.io/badge/macOS-only-lightgrey.svg)](#install)

**English** · [한국어](README.ko.md)

> **Attention is limited and the most valuable thing you have.**
> Agents carry the work, and every question that reaches you earns its place.

Dasks is a local macOS task board shared by you and your coding agents (Claude Code and Codex). Write a card, let an agent build and cross-review it into a draft PR, and decide what merges.

The board database is a plain git repository of YAML and Markdown files (with an optional SQLite store). Every change is a readable, reversible commit, and nothing listens beyond `127.0.0.1` unless you enable a [multi-Mac fleet](#captain-and-fleet).

[Install](#install) · [See it](#see-it) · [Documentation](#documentation) · [What you get](#what-you-get) · [Use it](#use-it) · [Runner](#runner) · [Captain and fleet](#captain-and-fleet) · [Testing](#testing) · [Uninstall](#uninstall)

## How It Works

```mermaid
flowchart LR
  You["You (Browser + Login)"] -->|Decisions & Merge OK| Board["Board Server (127.0.0.1)"]
  Board <-->|YAML & Markdown Commits| Data[("Data Repo (~/.dasks/data)")]
  Agents["Claude Code / Codex"] -->|39 MCP Tools + dask CLI| Board
  Runner["Card Runner (Optional)"] -->|Claim, Build, Review| Board
  Runner -->|Build & Cross-Review| Agents
  Agents -->|Draft PR| GitHub[("GitHub")]
  Runner -->|Draft PR| GitHub
  You -->|Merge| GitHub
```

## Install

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
| `--port N` | Serve the board on port `N` (default `4747`) |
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

Every installed artifact is recorded in `~/.dasks/install.json`. The installer never overwrites files, links, skills, or MCP entries it did not create.

## See It

<img alt="Home: items waiting on you, cards in progress, and project progress" src="docs/assets/home.png" width="100%">

<img alt="Board: cards organized by status across projects" src="docs/assets/board.png" width="100%">

<img alt="Today: decision with recommendation, active work, and finished cards" src="docs/assets/today.png" width="100%">

## Documentation

Browse the full [Documentation Hub](docs/README.md) organized with [Diátaxis](https://diataxis.fr/):

| Quadrant | Focus | Guides |
|---|---|---|
| **Tutorials** | Step-by-step onboarding from install to first card and runner pass | [Getting Started](docs/tutorials/getting-started.md) |
| **How-to Guides** | Focused recipes for day-to-day workflows | [Author Cards & Specs](docs/how-to/author-cards-and-specs.md) · [Run an Autonomous Fleet](docs/how-to/run-autonomous-fleet.md) · [Manage Secrets & Auth](docs/how-to/manage-secrets-and-auth.md) · [Upgrade & Backup](docs/upgrade.md) · [CI Runners](docs/ci-runners.md) |
| **Reference** | Exact CLIs, 39 MCP tools, HTTP routes, file formats, and flags | [Reference Index](docs/reference/index.md) · [HTTP API](docs/api.md) · [Cards](docs/cards.md) · [Specs](docs/specs.md) · [Runner](docs/runner.md) · [Captain](docs/captain.md) · [Fleet](docs/fleet.md) · [Team Mode](docs/team.md) · [Auth](docs/auth.md) · [Secrets](docs/secrets.md) · [Versions](docs/versions.md) · [Storage](docs/storage.md) |
| **Explanation** | System boundaries, cross-model safety, and storage tradeoffs | [Architecture & Mental Model](docs/explanation/architecture.md) |

> [!TIP]
> **For AI Agents:** Start with [`llms.txt`](llms.txt) (compact index), [`llms-full.txt`](llms-full.txt) (single-file bundle), [`FOR_AGENTS.md`](FOR_AGENTS.md) (install & verify protocol), or the bundled skills: [`dasks`](skills/dasks/SKILL.md), [`spec-writer`](skills/spec-writer/SKILL.md), [`review-loop`](skills/review-loop/SKILL.md), and [`captain`](skills/captain/SKILL.md).

## What You Get

| Component | Description |
|---|---|
| **Board server & web UI** | `http://127.0.0.1:4747` with Home, Today, Board, Goals, project pages, review triage ([docs/api.md](docs/api.md#review-triage)), daily summary, and English/Korean UI switching |
| **`dasks` MCP server** | 39 tools for Claude Code and Codex covering cards, specs, messages, check items, ideas, lessons, project profiles, status, and daily summaries |
| **`dask` CLI** | Card workflow inside a repository: `ready`, `begin`, `spec`, `submit`, `verify`, `review-record`, `release`, `msg`, `alarm`, `runner status` |
| **`dasks` CLI (alias `gb`)** | Direct board reads and writes from any shell, including project profiles, fleet status, backups, and hands-off mode |
| **Agent skills** | `dasks`, `spec-writer`, `review-loop`, and `captain` installed for both Claude Code and Codex |
| **Card runner** | Optional unattended builder and spec drafter that opens draft PRs and streams a live window ([docs/runner.md](docs/runner.md)) |
| **CI runners** | Optional `dasks-ci` manager for sized, slot-capped GitHub Actions self-hosted macOS runners ([docs/ci-runners.md](docs/ci-runners.md)) |
| **Secrets & merge gate** | Optional `dasks-secret` Keychain + Touch ID injector ([docs/secrets.md](docs/secrets.md)) and Claude Code merge-gate hook |
| **Captain & fleet** | Optional multi-Mac TLS fleet and single-lease captain session ([Captain and fleet](#captain-and-fleet)) |
| **Team mode** | Optional multi-human Tailnet board with BYO-Agent `<agent> via <human>` tokens, Owner-approved projects, collision radar, structured evidence, zero-dep Slack sync, and Cloud Delegate adapters ([docs/team.md](docs/team.md)) |

## Use It

Once the `dasks` MCP server is registered, speak directly to Claude Code or Codex:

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
| Bearer token in `~/.dasks/client.json` (`0600`) | Blocks unauthorized local scripts and web pages ([docs/auth.md](docs/auth.md)) |

## Runner

`dasks-runner` works ready cards while you are away. It claims a card with exclusive `touches:` locking, builds in an isolated `dasks/<card>` worktree using `claude -p` or `codex exec`, runs a cross-model review (at most 2 passes, one fix pass between them), scans with `gitleaks`, opens a **draft** PR, and hands the card back in `review`.

- **Specs first:** When no ready build card exists, free slots draft and adversarially review specs against a read-only view of the remote default branch (`done_when` and `done_at: pr|live`; see [docs/specs.md](docs/specs.md)).
- **Live window:** Streams recent steps, modified files, and redacted diffs into the card panel every 15 seconds:

<p align="center">
  <img alt="Card panel live window showing agent steps, modified files, and redacted diff" src="docs/assets/live-window.jpg" width="480">
</p>

- **Safety limits:** Repositories with more than `pr_limit` (default `10`) open PRs pause new builds. Active runs extend past `timeout_min` while writing (up to `max_min`, default 12 hours), and stopped builds save WIP commits so the next run continues without restarting.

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

## Testing

Run the typechecker and full test suite:

```bash
npm ci && npm run verify
```

### Test order

`npm test` runs test files through `scripts/test-run.ts` instead of bare `node --test`. Plain `node --test <files>` sorts files alphabetically, which can leave a slow test running alone at the end.

`scripts/test-run.ts` orders files longest-first using `test/file-times.json` (new files run first) and preserves `node --test` behavior: concurrency `cores - 1`, one process per file, `--test-timeout`, `--test-force-exit`, `--import`, TAP output, and exit `1` on failure. Refresh timing data from a green CI run with:

```bash
gh run view <run> -R drake-agent/dasks-kit --log | sed -n 's/.*test-run: file-times //p' > /tmp/t.json
node scripts/test-run.ts --times-from=/tmp/t.json
```

Stale times affect only speed, never correctness.

## Uninstall

```bash
./uninstall.sh          # stops runner (hands cards back), stops board, removes installed files
./uninstall.sh --purge  # also deletes ~/.dasks (board data, passphrase, tokens)
```

## License

[MIT](LICENSE). Bundled fonts under `public/ds/fonts` use the SIL Open Font License.
