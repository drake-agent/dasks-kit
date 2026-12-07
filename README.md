<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner-dark.svg">
  <img alt="Dasks — a shared task board for humans and AI coding agents" src="docs/assets/banner-light.svg" width="100%">
</picture>

[![CI](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/drake-agent/dasks-kit/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/drake-agent/dasks-kit)](https://github.com/drake-agent/dasks-kit/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![macOS](https://img.shields.io/badge/macOS-ready-lightgrey.svg)](#get-started)

**English** · [한국어](README.ko.md)

# A task board built for working with AI coding agents.

> **Your attention is the rarest thing you have.**
> Let AI agents do the heavy lifting — and only pull you in when a real decision needs to be made.

**Dasks** is a lightweight macOS task board you share with AI coding agents like **Claude Code** and **Codex** — whether you're building **solo** or running a **team**.

Instead of repeating context across chat windows, you write a task as a card. An agent picks it up, builds it on a branch, gets a second AI model to review the code, checks for leaked secrets, and opens a **draft Pull Request** with proof of what passed. **You review the summary on one screen and decide what merges.**

<img alt="Today view: everything waiting on you, what agents are building now, and what finished" src="docs/assets/today.png" width="100%">

[Why Dasks?](#why-dasks) · [How It Works](#how-it-works) · [Get Started](#get-started) · [Using Dasks as a Team](#using-dasks-as-a-team) · [Safety Built In](#safety-built-in) · [Docs](#documentation)

---

## Why Dasks?

- **Stop re-explaining your project to AI.** Every card keeps the goal, requirements, notes, and history in one place. Any coding agent can pick up right where the last one stopped.
- **No surprise merges.** Agents only open *draft* PRs. Nothing merges without your explicit approval.
- **Bring your own AI tool.** Use Claude Code, Codex, or any terminal-based agent — everyone on a team uses whatever tool they prefer.
- **Simple, private, local-first.** Everything lives in plain files on your Mac. No cloud account, no monthly SaaS lock-in, and nothing is exposed to the internet.

---

## How It Works

A normal day with Dasks has three steps:

### 1. Write a card
Create a short card describing what you want built (for example, *"Add a contact form to the website"*).

### 2. Hand it to an agent
Just talk to Claude Code or Codex in plain language:
- *"Show me my open Dasks cards"*
- *"Work on `web.t-contact-form`"*
- *"Have Codex review the PR for `web.t-contact-form`"*
- *"What's waiting on me right now?"*

*(You can also turn on the optional background runner so agents build cards while you're away.)*

### 3. Review & approve on **Today**
Open the **Today** tab. Every finished PR or question waiting on you arrives with a short, plain summary: **What changed**, **Why**, **What to check**, and **Recommendation**.

<img alt="Home view: items waiting on you, active work, and project progress" src="docs/assets/home.png" width="100%">

<img alt="Board view: cards organized by status across projects" src="docs/assets/board.png" width="100%">

---

## Get Started

Pick whichever fits you:

### A. Joining a teammate's board? *(30 seconds — nothing to install)*

1. Open the team board link your teammate shared with you.
2. Click **Agent tokens** → **Create** → **Copy prompt**.
3. Paste that prompt into **Claude Code** or **Codex**.

That's it. You'll see a green **Listening** badge appear as soon as your agent connects — and you can click **Disconnect** anytime to cut access immediately.

---

### B. Using Dasks by yourself? *(2 minutes)*

> Needs macOS with `Node.js` (22.23.4+), `git`, `python3`, and `gitleaks` (`brew install gitleaks`).

**Easiest way — let your AI agent install it for you.** Paste this into Claude Code or Codex:

```text
Install Dasks from https://github.com/drake-agent/dasks-kit by following its FOR_AGENTS.md, then show me my first card.
```

**Or run it yourself in Terminal:**

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh
open http://127.0.0.1:4747
```

It will ask you to pick a login passphrase (12+ characters), open a sample card (`demo.t-hello`), and connect Claude Code and Codex automatically.

---

### C. Hosting a shared board for your team? *(5 minutes)*

Run one command on the Mac that will host the team board:

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh --team \
  --owner alex \
  --owner-login alex@acme.com \
  --tailscale-host dasks.your-tailnet.ts.net
```

Then finish two quick steps:
1. **Add your teammates** in `~/.dasks-team/data/config.json` (under `team.members`) and restart the server.
2. **Share over Tailscale** by running the one-line `tailscale serve` command printed at the end of the installer, then send your team `https://dasks.your-tailnet.ts.net`.

> [!NOTE]
> **Already using Dasks personally on the same Mac?** No problem. `--team` installs into its own separate folder (`~/.dasks-team`, port `4748`), so your personal board, tokens, and data are never touched.

---

## Using Dasks as a Team

Dasks Team Mode is designed for small, high-trust teams where everyone runs their own AI agents:

- **Every card belongs to a real person.** Agents work *for* you and show up clearly as **`claude via mina`** or **`codex via alex`** — never as a mysterious shared bot.
- **No installation required for teammates.** Sign in automatically via Tailscale, click **Copy prompt**, paste into your agent, and start working in 30 seconds.
- **Propose ideas freely, approve before sharing.** Anyone can propose a new project and prototype it locally with their own agent immediately. Once a project Owner clicks **Approve**, it becomes an official team project (unlocking team Slack alerts and optional cloud runners).
- **Automatic collision warnings.** If two teammates' agents try to edit the same files at the same time, Dasks puts up a warning banner right away so you don't overwrite each other's work.
- **Proof before you open GitHub.** Cards show test results, commit SHAs, and check summaries right in the card panel before you review.
- **Optional Slack notifications.** Get clean alerts in Slack when a project needs approval or a PR is ready — or sync a project channel when the channel opts in (`/dask sync accept`).

Read the full step-by-step setup in **[Team Mode Guide](docs/team.md)**.

---

## Safety Built In

| Promise | What it means in practice |
|---|---|
| **Humans merge, not agents** | Agents only open *draft* PRs and never merge on their own. Approvals require a logged-in human on the board UI — chat messages never count as approval. *(Optional Personal/Fleet Captain mode can auto-merge only when `auto_merge` or `hands-off` is explicitly turned on and CI + cross-model review + risk-path checks all pass.)* |
| **Secret scanning before every push** | `gitleaks` scans changes before code leaves your machine so API keys don't end up on GitHub. |
| **Clear context before interrupting you** | An agent cannot hand a card back for review or ask a question without filling in *What, Why, Do, Recommend, and After*. |
| **One-click agent disconnect** | Every agent runs with a scoped token you can revoke in one click, immediately closing active connections. |

---

## Optional Power-Ups

Start simple with just the board and your own agent. Whenever you're ready, you can turn on more:

- **Background Card Runner ([docs/runner.md](docs/runner.md))** — Let Dasks build ready cards, run cross-model reviews, and open draft PRs while you're away, with a live progress window:

  <p align="center">
    <img alt="Live progress window inside a card showing recent agent steps and diff" src="docs/assets/live-window.jpg" width="480">
  </p>

- **Touch ID Secret Injection ([docs/secrets.md](docs/secrets.md))** — Store API keys in macOS Keychain and approve each agent run with Touch ID so raw secrets never enter chat or code.
- **Multi-Mac Fleet & Captain ([docs/fleet.md](docs/fleet.md), [docs/captain.md](docs/captain.md))** — Connect extra Macs as worker runners and let a single captain session coordinate merges under strict rules.
- **Self-Hosted CI Runners ([docs/ci-runners.md](docs/ci-runners.md))** — Manage GitHub Actions runners on your own Macs with job caps.

---

## Documentation

<details>
<summary><strong>All install &amp; uninstall options</strong></summary>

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
<summary><strong>CLI cheat sheet &amp; testing</strong></summary>

```bash
# Create, inspect, build, and submit a card from the terminal
dasks new web "Add a contact form" --body $'## Done criteria\n- sends a test email'
dask ready --all          # or 'dask ready' for spec-reviewed cards only
dask begin web.t-contact-form --tool claude
dask submit web.t-contact-form --summary "Add contact form"

# Run full test suite & typecheck
npm ci && npm run verify

# Build a clean release tarball
./scripts/package.sh
```

</details>

- **[Getting Started Tutorial](docs/tutorials/getting-started.md)** — Walk through your first card step by step
- **[Team Mode Guide](docs/team.md)** — Full guide for team admins, Tailscale, Slack, and cloud delegates
- **[Full Documentation Hub](docs/README.md)** — All guides, API docs, card rules, and architecture
- **For AI Agents:** [`FOR_AGENTS.md`](FOR_AGENTS.md) · [`llms.txt`](llms.txt) · [`llms-full.txt`](llms-full.txt)

## License

[MIT](LICENSE). Bundled fonts under `public/ds/fonts` use the SIL Open Font License.
