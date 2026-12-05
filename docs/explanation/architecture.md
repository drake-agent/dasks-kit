# Architecture & Mental Model

Dasks is built on one core thesis: **your attention is the scarcest resource**. Agents carry the implementation and review work, and only decisions that earn your attention reach you.

## Design Principles

1. **Plain files as the source of truth.** The board database is a git repository (`~/.dasks/data`) of YAML and Markdown files. Every write becomes a commit you can read, diff, and revert. An optional SQLite WAL mode accelerates writes on large boards while replaying every change cleanly to a bare git export repo.
2. **Cross-model checks at every boundary.** One model family (`claude*` = anthropic, `codex*`/`gpt*` = openai) drafts a spec while the other attacks it. The builder never writes its own answer key, and the other model family reviews the PR before hand-back.
3. **Human sovereignty over merges and approvals.** Interactive agents and runners push only **draft** PRs. Approving a merge, answering a decision, or confirming a lesson requires a passphrase-authenticated human browser session. Card messages and chat never count as approval.
4. **Thin clients over one HTTP API.** The web UI, the 39-tool `dasks` MCP server, `dask`, `dasks` (`gb`), `dasks-runner`, and `dasks-captain` all talk to the same local (or fleet-TLS) HTTP API.

## System Architecture

```mermaid
flowchart LR
  You["You (Browser + Passphrase)"] -->|HTTPS or Loopback| Board["Board Server (src/server.ts)"]
  Board <-->|Read & Commit| Store[("Git Repo or SQLite Store")]
  Agents["Claude Code / Codex"] -->|MCP + dask CLI| Board
  Runner["Local Card Runner"] -->|Claim, Live, Hand-back| Board
  Fleet["Fleet Macs (Runners + Agents)"] -->|TLS + Machine Tokens| Board
  Captain["Captain Session (Lease Holder)"] -->|Watch, Chat, Merge Check| Board
  Agents -->|Draft PR| GitHub[("GitHub")]
  Runner -->|Draft PR| GitHub
  Fleet -->|Draft PR| GitHub
  Captain -->|captain-merge when allowed| GitHub
  You -->|Approve & Merge| GitHub
```

### Component Boundaries

| Component | Entry Point | Responsibility |
|---|---|---|
| **Board Server** | `bin/dasks-server` (`src/server.ts`) | Serves the web UI and JSON HTTP API, enforces card contracts, run fencing, optimistic locks, auth, and backups. |
| **Data Store** | `~/.dasks/data` (or SQLite `board.db`) | Stores goals, milestones, cards, versioned specs, activity logs, notes archives, and the signed decisions ledger. |
| **Client Config** | `~/.dasks/client.json` (mode `600`) | Stores board URL, machine name, bearer token, and optional custom CA path for every local client. |
| **Interactive Agents** | `mcp/dasks-mcp.mjs`, `bin/dask`, `bin/dasks` | Claim cards, create `human/<card>` branches, run checks, scan with gitleaks, and open draft PRs. |
| **Card Runner** | `bin/dasks-runner` | Polls for ready cards (or writes specs when idle), manages isolated worktrees, coordinates cross-model build/review loops, streams the live window, and posts heartbeats. |
| **Captain** | `bin/dasks-captain`, `bin/dasks-captain-watch` | Holds a single board-wide lease, reacts to board events, answers captain chat, and runs `dask captain-merge`. |
| **Secrets Gate** | `dasks-secret` (Swift binary) | Stores API keys in macOS login Keychain and injects them into Touch ID-approved command environments without exposing values to chat. |
| **CI Runners** | `bin/dasks-ci` | Installs and caps self-hosted `actions/runner` LaunchAgents across Macs. |

## Card & Spec Lifecycle

Every card moves through explicit statuses (`todo`, `doing`, `review`, `blocked-on-user`, `done`, `cancelled`). Autonomous builds require a `ready` spec first.

```mermaid
stateDiagram-v2
  [*] --> Todo: Card created
  Todo --> SpecReview: Runner or dask spec drafts
  SpecReview --> Todo: Spec marked ready
  SpecReview --> SpecBlocked: P0/P1 findings or dask block
  SpecBlocked --> SpecReview: New spec version or unblock
  Todo --> Doing: Claimed (touches free, run_id issued)
  Doing --> Todo: Released or failed (WIP saved)
  Doing --> Review: Draft PR opened (Context filled)
  Doing --> BlockedOnUser: Needs human decision
  BlockedOnUser --> Todo: Human answers or releases
  Review --> LiveCheck: PR merged with done_at live
  Review --> Rethink: Not clean after 2 review passes
  Rethink --> Todo: New rethink card filed
  Review --> Done: PR merged (done_at pr)
  LiveCheck --> Done: dask verify recorded
  Todo --> Cancelled: Dropped or superseded
  Review --> Cancelled: Superseded by rethink card
```

### Key State Invariants

- **Exclusive `touches:` locking.** Two cards with overlapping `touches:` paths cannot be in `doing` simultaneously in the same repo across any Mac in the fleet. After a PR opens, `touches_actual` locks the PR's real changed files instead of the initial guess.
- **Run fencing (`X-Dasks-Run`).** Each claim issues a `run_id`. Every runner and agent write includes `X-Dasks-Run: <run_id>`. If another run claims the card, stale writes receive `409 stale-run` and the superseded runner halts immediately.
- **Bounded review passes.** Every PR allows at most **2 review passes** (pass 1 reviews the full diff; pass 2 checks only pass-1 fixes and regressions). Findings block only with a `repro:` line or a `[security]`, `[data-loss]`, `[approval]`, or `[money]` tag. Cards not clean after pass 2 stay draft and spawn a fresh `-rethink-N` card (up to `runner.rethinks`, default `3`).
- **Two finish lines (`done_at`).** Specs with `done_at: pr` finish at merge. Specs with `done_at: live` move to `review` in lane `live-check` until someone verifies the running end state with `dask verify`.

## Cross-Model Build, Review, and Merge Flow

```mermaid
sequenceDiagram
  participant Runner as Card Runner
  participant Board as Board Server
  participant Builder as Builder Model (e.g. Claude)
  participant Reviewer as Reviewer Model (e.g. Codex)
  participant Captain as Captain Session
  participant GitHub as GitHub PR

  Runner->>Board: POST /claim (exclusive_touches)
  Board-->>Runner: 200 OK (run_id, beside)
  Runner->>Builder: Build in dasks/card worktree
  Builder-->>Runner: Commits + RESULT built
  Runner->>Reviewer: Review pass 1 on PR head
  Reviewer->>Board: POST /review-runs (pass 1)
  opt Blocking finding in pass 1
    Runner->>Builder: One fix pass
    Runner->>Reviewer: Review pass 2 on fixed head
    Reviewer->>Board: POST /review-runs (pass 2)
  end
  Runner->>GitHub: gitleaks scan, push branch, open draft PR
  Runner->>Board: POST /finish (review + Context)
  Board-->>Captain: REVIEW event via dasks-captain-watch
  Captain->>Board: Verify CI, review-runs, risk-paths, merge-ok
  Captain->>GitHub: dask captain-merge (--match-head-commit)
  Captain->>Board: Mark card done (or live-check)
```

## Security & Trust Boundaries

Dasks separates convenience defaults from strict multi-user or multi-machine boundaries:

| Boundary | Default Behavior | Stronger Hardening |
|---|---|---|
| **Network exposure** | Binds `127.0.0.1` only; reads are open locally, writes require a bearer token (`auth.mode: "enforce"`). | For a fleet (`--listen`), TLS is mandatory and every read and write requires a machine token (`*@<machine>`) or human login. Local `*` tokens are refused on the network interface. |
| **Human vs. local agents** | Passphrase scrypt hash lives in `~/.dasks/passphrase` (`0600`). Agents running as your macOS user can still access your home directory. | Run agents under a **separate macOS standard account** joined via `--join http://127.0.0.1:4747`, or place the passphrase and token store under root-owned `/Library/Application Support/Dasks/`. |
| **Merge authority** | `captain.auto_merge` is `false`. Clean PRs still ask you for a passphrase-signed merge OK on that exact head SHA. | Even with `auto_merge: true` or `hands-off on`, `dask captain-merge` requires green CI, a cross-model review from a **different Mac** (unless `same_machine_review: true`), and zero files matching base-branch `risk-paths.txt`. |
| **API secrets** | Agents never see secret values in chat, repo files, or shell history. | `dasks-secret` gates execution behind Touch ID, per-label agent allowlists, command refusal rules, and `~/.dasks/secret-audit.log`. It is a speed bump, not a kernel sandbox. |
| **Hands-off mode** | Off by default (`dasks hands-off off`). | When enabled, build-stage stops route back to `spec-rework` instead of waking you. Spec-stage questions, taste picks, money, data deletion, credentials, devices, and UI choices still reach you. |

## Storage Model

Dasks supports two storage backends behind the single `src/lib/board-files.ts` seam:

- **Git store (default):** Every card, goal, spec, and activity entry is a plain file under `~/.dasks/data/data/`. Server writes take a lock, write a journal, and create a git commit. A file watcher plus a 2-second stat sweep reloads outside edits automatically.
- **SQLite store (optional):** Stores identical file bytes in WAL-mode SQLite (`node:sqlite`, zero npm dependencies) for fast atomic writes. Pending changes replay one commit per change into a bare `export.git` repository during export and backup ticks.

Both modes keep `data/decisions/` (the signed decision ledger) as a plain file on disk and take automatic safety backups (`.bundle` in git mode, integrity-checked `VACUUM INTO` `.db` copy in SQLite mode) before schema migrations.

## Deep-Dive References

- [HTTP API & Run Fencing](../api.md)
- [Card Runner Internals](../runner.md)
- [Captain & Hands-Off Mode](../captain.md)
- [Multi-Mac Fleet & TLS](../fleet.md)
- [Board Storage & SQLite Mode](../storage.md)
- [Auth & Threat Model](../auth.md)
