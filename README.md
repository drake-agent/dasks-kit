<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dasks — a shared task board for humans and AI coding agents" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![CI](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/drake-agent/dasks-kit)](https://github.com/drake-agent/dasks-kit/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-ready-lightgrey.svg)](#get-started)

**English** · [한국어](README.ko.md)

# Dasks: a task board shared by people and AI coding agents

Dasks is a task board for macOS. You write a task as a card. An AI coding agent such as Claude Code or Codex picks the card up, builds it on a branch, has a second AI model review the code, scans for leaked secrets, and opens a draft Pull Request with the test results attached. You read a short summary and decide what to merge.

It works for one person or for a team. Each person connects their own agent.

<img alt="Today view: everything waiting on you, what agents are building now, and what finished" src="docs/assets/today.png" width="100%">

[What it does](#what-it-does) · [How it works](#how-it-works) · [Get started](#get-started) · [Team mode](#team-mode) · [Safety rules](#safety-rules) · [Docs](#documentation)

---

## What it does

- **Keeps context on the card.** Each card holds the goal, requirements, notes and history. A different agent can continue where the last one stopped.
- **Agents open draft PRs only.** An agent does not merge on its own by default. See [Safety rules](#safety-rules) for the one optional exception.
- **Works with several agents.** Claude Code, Codex or any terminal-based agent. Each teammate uses their own.
- **Stores data on your Mac.** Cards are plain files. No cloud account is needed, and the board is not exposed to the internet.

---

## How it works

Work on a card goes in three steps.

### 1. Write a card
Create a short card describing what you want built (for example, *"Add a contact form to the website"*).

### 2. Hand it to an agent
Ask Claude Code or Codex in plain language, for example:
- *"Show me my open Dasks cards"*
- *"Work on `web.t-contact-form`"*
- *"Have Codex review the PR for `web.t-contact-form`"*
- *"What's waiting on me right now?"*

You can also turn on the background runner, which builds ready cards while you are away.

### 3. Review on the Today tab
The **Today** tab lists each finished PR and each question waiting for you. Each entry has a summary with **What changed**, **Why**, **What to check** and **Recommendation**.

<img alt="Home view: items waiting on you, active work, and project progress" src="docs/assets/home.png" width="100%">

<img alt="Board view: cards organized by status across projects" src="docs/assets/board.png" width="100%">

---

## Get started

Pick the case that fits you.

### A. Join a teammate's board

Nothing to install.

1. Open the team board link your teammate shared with you.
2. Click **Agent tokens** → **Create** → **Copy prompt**.
3. Paste that prompt into **Claude Code** or **Codex**.

When your agent connects, a **Listening** badge appears next to its token. The badge can take a few seconds to show. **Disconnect** cuts the agent's access.

---

### B. Use Dasks by yourself

> Needs macOS with `Node.js` (22.23.4 or newer on 22, 24.22.1 or newer on 24, 26.12.1 or newer on 26), `git`, `python3`, and `gitleaks` (`brew install gitleaks`). `dask submit` uses gitleaks before it pushes; the installer does not.

**Have your agent install it.** Paste this into Claude Code or Codex:

```text
Install Dasks from https://github.com/drake-agent/dasks-kit by following its FOR_AGENTS.md, then show me my first card.
```

**Or install it in Terminal:**

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh
open http://127.0.0.1:4747
```

The installer asks for a login passphrase (12 or more characters), creates a sample card (`demo.t-hello`) and registers Dasks with Claude Code and Codex.

---

### C. Host a team board

Run this on the Mac that will host the board:

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh --team \
  --owner alex \
  --owner-login alex@acme.com \
  --tailscale-host dasks.your-tailnet.ts.net
```

Then:
1. Add your teammates in `~/.dasks-team/data/config.json` (under `team.members`) and restart the server.
2. Run the `tailscale serve` command the installer prints at the end, then send your team `https://dasks.your-tailnet.ts.net`.

> [!NOTE]
> **Already running a personal board on this Mac?** `--team` installs into its own folder (`~/.dasks-team`, port `4748`). It does not change your personal board, tokens or data.

---

## Team mode

Team mode is for teams where each person runs their own AI agent.

- **Every card has a person as its owner.** An agent works on behalf of a teammate and is shown as `claude via mina` or `codex via alex`.
- **Teammates install nothing.** They sign in through Tailscale, click **Copy prompt** and paste it into their agent.
- **Projects need an Owner's approval to become team projects.** Anyone can propose a project and prototype it locally. After a project Owner clicks **Approve**, it becomes a team project, which enables team Slack alerts and optional cloud runners.
- **Edit collisions show a warning.** If two agents edit the same files at the same time, a banner appears on the board.
- **Cards show test results.** Test results, commit SHAs and check summaries appear in the card panel, before you open GitHub.
- **Slack is optional.** Dasks can post when a project needs approval or a PR is ready. A project channel syncs only after the channel opts in with `/dask sync accept`.

The full setup is in the [Team Mode Guide](docs/team.md).

---

## Safety rules

| Rule | What it means |
|---|---|
| Agents open draft PRs and do not merge | Approval needs a person logged in to the board UI. A chat message does not count as approval. |
| Captain mode is the exception | The optional Captain merges a PR only when CI is green, the cross-model review is clean and the risk-path checks pass. By default it also needs your merge approval on the board for that exact commit. With `captain.auto_merge` or hands-off mode turned on (both off by default) it does not wait for that approval. See [docs/captain.md](docs/captain.md). |
| Secret scan before push | `dask submit` runs `gitleaks` on the changes before it pushes, so API keys are not sent to GitHub. |
| Context before a hand-back | An agent cannot return a card for review or ask a question without filling in What, Why, Do, Recommend and After. |
| Revocable agent access | Each agent uses a scoped token. Revoking it closes the agent's connections. |

---

## Optional features

The board and your own agent are enough to start. These can be turned on later:

- **Background card runner ([docs/runner.md](docs/runner.md)).** Builds ready cards, runs cross-model reviews and opens draft PRs while you are away. A live window in the card shows recent steps and the diff:

  <p align="center">
    <img alt="Live progress window inside a card showing recent agent steps and diff" src="docs/assets/live-window.jpg" width="480">
  </p>

- **Touch ID secret injection ([docs/secrets.md](docs/secrets.md)).** Keeps API keys in the macOS Keychain and asks for Touch ID on each agent run, so keys do not appear in chat or code.
- **Multi-Mac fleet and Captain ([docs/fleet.md](docs/fleet.md), [docs/captain.md](docs/captain.md)).** Connects more Macs as worker runners. One Captain session coordinates them.
- **Self-hosted CI runners ([docs/ci-runners.md](docs/ci-runners.md)).** Manages GitHub Actions runners on your own Macs, with a cap on concurrent jobs.

---

## Documentation

<details>
<summary><strong>Install and uninstall options</strong></summary>

| Option | What it does |
|---|---|
| `./install.sh` | Install personal Dasks board (`~/.dasks`, port `4747`), CLIs, skills, and MCP |
| `--team` | Install isolated Team Mode board (`~/.dasks-team`, port `4748`, SQLite store, `dasks-team` MCP) |
| `--owner HANDLE` / `--owner-login EMAIL` | Set the initial Team Owner handle and Tailscale login (with `--team`) |
| `--tailscale-host FQDN` | Set the Tailscale HTTPS domain for team login (with `--team`) |
| `--profile NAME` | Install into a separate `~/.dasks-<name>` profile |
| `--port N` | Use port `N` |
| `--passphrase-file F` | Read login passphrase from file `F` |
| `--with-runner` | Enable the autonomous background card runner |
| `--with-merge-gate` | Add a Claude Code hook blocking `gh pr merge` without your signed approval |
| `--with-secrets` | Build and install `dasks-secret` (Keychain + Touch ID injector) |
| `--listen ADDR --tls-cert F --tls-key F` | Serve over HTTPS on a private network for a multi-Mac fleet |
| `--join URL --token-file F` | Join a multi-Mac fleet from another Mac |
| `--no-launchd` / `--no-claude-mcp` / `--no-codex-mcp` | Skip LaunchAgent or specific MCP registrations |
| `--dry-run` | Preview changes without modifying anything |
| `./uninstall.sh` | Remove personal installation (keeps data; add `--purge` to delete data too) |
| `./uninstall.sh --team` | Remove only the team installation (`~/.dasks-team`) |

</details>

<details>
<summary><strong>CLI commands and tests</strong></summary>

```bash
# Create a card, build it and submit it from the terminal
dasks new web "Add a contact form" --body $'## Done criteria\n- sends a test email'
dask ready --all          # or 'dask ready' for spec-reviewed cards only
dask begin web.t-contact-form --tool claude
dask submit web.t-contact-form --summary "Add contact form"

# Typecheck and the Node test suite (not the browser or Swift tests below)
npm ci && npm run verify

# Drive the board in a real browser, desktop and phone size (a throwaway board, never yours)
npx playwright install --only-shell chromium && npm run test:browser

# Test the Keychain and Touch ID helper (needs Xcode)
(cd secret && swift test)

# Build a release tarball
./scripts/package.sh
```

</details>

- **[Getting Started Tutorial](docs/tutorials/getting-started.md)** — your first card, step by step
- **[Team Mode Guide](docs/team.md)** — setup for team admins: Tailscale, Slack and cloud delegates
- **[Full Documentation Hub](docs/README.md)** — guides, API docs, card rules and architecture
- **For AI Agents:** [`FOR_AGENTS.md`](FOR_AGENTS.md) · [`llms.txt`](llms.txt) · [`llms-full.txt`](llms-full.txt)

## License

[MIT](LICENSE). Bundled fonts under `public/ds/fonts` use the SIL Open Font License.
