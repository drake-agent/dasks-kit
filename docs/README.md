# Dasks Documentation

Dasks is a local task board for macOS that you and your coding agents (Claude Code and Codex) share. Its database is a plain git repository of YAML and Markdown files, with an optional SQLite store.

> [!TIP]
> **For AI agents:** Read [`llms.txt`](../llms.txt) for a compact index, [`llms-full.txt`](../llms-full.txt) for the full single-file bundle, or [`FOR_AGENTS.md`](../FOR_AGENTS.md) to install and verify Dasks step by step.

## Documentation Map (Diátaxis)

| Quadrant | Goal | Start Here |
|---|---|---|
| **Tutorials** | Learn by doing from zero to your first finished card and runner pass | [Getting Started](tutorials/getting-started.md) |
| **How-to Guides** | Complete specific operational tasks | [Author Cards & Specs](how-to/author-cards-and-specs.md) · [Run an Autonomous Fleet](how-to/run-autonomous-fleet.md) · [Manage Secrets & Auth](how-to/manage-secrets-and-auth.md) |
| **Reference** | Look up exact CLIs, MCP tools, HTTP routes, file formats, and flags | [Reference Index](reference/index.md) · [HTTP API](api.md) · [Cards](cards.md) |
| **Explanation** | Understand system boundaries, security trust, and design tradeoffs | [Architecture & Mental Model](explanation/architecture.md) · [Board Storage](storage.md) |

---

## Tutorials (Learning-Oriented)

- [Getting Started](tutorials/getting-started.md): Install Dasks, inspect the UI, finish the `demo.t-hello` sample card, add your first project, and run a single card-runner pass.

## How-to Guides (Task-Oriented)

- [Author Cards & Specs](how-to/author-cards-and-specs.md): Create cards with `touches:` and `criterion:`, run cross-model spec reviews (`dask spec`), set version targets, and record `review-loop` passes.
- [Run an Autonomous Fleet](how-to/run-autonomous-fleet.md): Enable `dasks-runner`, expose the board over TLS, join extra Macs, start `dasks-captain`, and register `dasks-ci` GitHub Actions runners.
- [Manage Secrets & Auth](how-to/manage-secrets-and-auth.md): Rotate the board passphrase, issue or revoke agent and machine tokens, isolate agents under a separate macOS user, and inject Keychain keys with `dasks-secret`.
- [Upgrade, Backup, and Restore](upgrade.md): Take a backup bundle, upgrade the kit across schema versions, configure automatic git remote backups, and roll back cleanly.
- [Set Up Self-Hosted CI Runners](ci-runners.md): Plan slot limits, add `actions/runner` LaunchAgents on local or remote Macs, and cap concurrent jobs per machine.

## Reference (Fact-Oriented)

- [Reference Index](reference/index.md): Quick lookup for `./install.sh` flags, `dask` and `dasks` CLIs, all 39 `dasks` MCP tools, environment variables, and skills.
- [HTTP API](api.md): All read and write JSON routes, run fencing (`X-Dasks-Run`), reply caching, review triage, project status, and daily summary.
- [Cards & Board Objects](cards.md): Card statuses, release behavior, `## Context`, `spec_state`, `touches` / `touches_actual`, check items, messages, alarms, stages, project profiles, ideas, lessons, and signed decisions.
- [Specs Specification](specs.md): Spec contract rules, the 1,500-word cap, the `often × bad` question rule, `done_when` / `done_at: live`, and `dask verify`.
- [Card Runner Reference](runner.md): Execution pipeline, recovery records, WIP saving, rethink cards, code maps, live window redaction, settings, and runner self-updates.
- [Captain Reference](captain.md): Captain lease API, `dasks-captain-watch` event lines, `dask captain-merge` checks, `risk-paths.txt`, hands-off mode, and captain chat.
- [Fleet Reference](fleet.md): Network listen mode, TLS certificates and `--ca-file`, machine tokens, `~/.dasks/runner.json`, and heartbeats.
- [Team Mode & Slack Sync](team.md): Multi-human Tailnet board, BYO-Agent tokens, Owner-approved projects, collision radar, structured evidence, Slack sync, and Cloud Delegate adapters.
- [Auth & Token Reference](auth.md): Board login passphrase, `user` vs `system` token stores, `auth.mode` settings, and threat boundaries.
- [Secrets Reference (`dasks-secret`)](secrets.md): Commands, label naming rules, refused commands, audit log format, and Keychain details.
- [Versions Reference](versions.md): `version_target`, `launch_gate`, `version_gate`, and automated version judge cards.
- [Board Storage Reference](storage.md): Git watcher mechanics, optional SQLite mode (`bin/board-store.ts`), bare `export.git` replay, and pre-migration copies.

## Explanation (Understanding-Oriented)

- [Architecture & Mental Model](explanation/architecture.md): How Board, Data Store, Interactive Agents, Card Runner, Multi-Mac Fleet, and Captain work together, with architecture and card-lifecycle diagrams.

## Agent Docs & Skills

| File | Purpose |
|---|---|
| [`llms.txt`](../llms.txt) | Structured llmstxt.org directory of all docs, CLIs, and skills |
| [`llms-full.txt`](../llms-full.txt) | Single-file Markdown bundle of core docs and skills for LLM context windows |
| [`FOR_AGENTS.md`](../FOR_AGENTS.md) | Exact installation, health check, and first-card walkthrough for an AI agent |
| [`skills/dasks/SKILL.md`](../skills/dasks/SKILL.md) | Card execution protocol: claim, branch, evidence, gitleaks, draft PR, and merge rules |
| [`skills/spec-writer/SKILL.md`](../skills/spec-writer/SKILL.md) | Read-only spec authoring against `origin/<default>`, contract rules, and adversarial review |
| [`skills/review-loop/SKILL.md`](../skills/review-loop/SKILL.md) | Cross-model PR review format, blocking tags, ledger, and 2-pass cap |
| [`skills/captain/SKILL.md`](../skills/captain/SKILL.md) | Long-lived captain loop, watch handling, merge verification, and chat discipline |
