# Getting Started with Dasks

In this tutorial, you install Dasks on macOS, inspect the web board, finish the sample card, add your own project, and run one card-runner pass.

## Prerequisites

Verify that your Mac meets these requirements before installing:

- **macOS** (`uname -s` returns `Darwin`)
- **Node.js** with current security fixes (`22.23.4+`, `24.22.1+`, or `26.12.1+`)
- **git** and **python3**
- **gitleaks** (required to push branches; `brew install gitleaks`)
- **gh** (GitHub CLI, authenticated with `gh auth login`, required for PR creation)
- **Claude Code** (`claude`) and/or **Codex** (`codex`)

Run this check in your terminal:

```bash
uname -s
node -p process.versions.node
git --version && python3 --version
command -v gitleaks && command -v gh
```

If port `4747` is already in use, pick a free port and pass `--port <N>` to `./install.sh`.

## Step 1: Install Dasks

Choose either the agent-guided install or the manual install.

### Option A: Let your coding agent guide the install

Paste this prompt into Claude Code or Codex:

```text
Install Dasks from https://github.com/drake-agent/dasks-kit by following its FOR_AGENTS.md, then show me my first card.
```

The agent checks prerequisites and asks you to run `./install.sh` in your own terminal so only you enter your board login passphrase.

### Option B: Install manually

1. Clone the repository into `~/dasks-kit`:

   ```bash
   git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
   cd ~/dasks-kit
   ```

2. Run the installer:

   ```bash
   ./install.sh
   ```

3. Enter a board login passphrase of at least 12 characters when prompted.

The installer creates the data repository at `~/.dasks/data`, starts the LaunchAgent on `http://127.0.0.1:4747`, links CLIs into `~/.local/bin`, writes `~/.dasks/client.json` (mode `600`), installs agent skills, and registers the `dasks` MCP server for Claude Code and Codex.

4. Restart Claude Code or Codex so the new `dasks` MCP server loads.

## Step 2: Verify the Board

1. Check the board health endpoint:

   ```bash
   curl -fsS http://127.0.0.1:4747/api/health
   ```

   Confirm the JSON response includes `"ok":true` and `"ready":true`.

2. List ready cards from the shell:

   ```bash
   dask ready --all
   ```

   Confirm `demo.t-hello` appears in the output.

3. Open the board in your browser:

   ```bash
   open http://127.0.0.1:4747
   ```

## Step 3: Tour the Board UI

Dasks organizes your attention across three primary views.

**Home** summarizes items waiting on you, active cards in progress, and project progress:

<img alt="Dasks Home screen showing items waiting on you, active cards, and project progress" src="../assets/home.png" width="100%">

**Board** displays every card grouped by status (`todo`, `doing`, `review`, `blocked-on-user`, `done`) across projects:

<img alt="Dasks Board view displaying cards grouped by status across projects" src="../assets/board.png" width="100%">

**Today** focuses on decisions that need your input—with a structured What, Why, Do, Recommend, and After block—alongside active and finished cards:

<img alt="Dasks Today view highlighting a decision with recommendation, active work, and finished cards" src="../assets/today.png" width="100%">

## Step 4: Complete Your First Card

Practice the card workflow with the bundled `demo.t-hello` card.

### With your coding agent

Ask Claude Code or Codex:

```text
Claim demo.t-hello, leave a hello message on it, and finish it as done.
```

### Or from your shell

1. Claim the sample card:

   ```bash
   dask claim demo.t-hello --tool claude
   ```

2. Post a card message:

   ```bash
   dask msg demo.t-hello "Hello from my first Dasks run"
   ```

3. Mark the card done:

   ```bash
   dask done demo.t-hello --result "Completed the sample onboarding card"
   ```

4. Refresh the **Today** view in your browser and confirm `demo.t-hello` appears under finished cards.

## Step 5: Add Your First Project

1. Open `~/.dasks/data/config.json` and add your project under `projects`:

   ```json
   {
     "id": "web",
     "name": "Website",
     "repo": "~/code/website"
   }
   ```

2. Create a goal file for your project by copying the demo goal:

   ```bash
   cp ~/.dasks/data/data/goals/demo.yaml ~/.dasks/data/data/goals/web.yaml
   ```

   Edit `~/.dasks/data/data/goals/web.yaml` to set your project's `id`, `title`, `why`, and first milestone with checkable `done_criteria`.

   Alternatively, create the project and first milestone through the CLI:

   ```bash
   dasks project add web "Website" \
     --milestone web.m-v1 \
     --milestone-title "Initial release" \
     --criteria "Contact form sends a test email and passes e2e tests"
   ```

3. Commit your changes in `~/.dasks/data` (if edited by hand) and restart the board server:

   ```bash
   launchctl kickstart -k gui/$(id -u)/dev.dasks.server
   ```

4. Create your first real card:

   ```bash
   dasks new web "Add a contact form" \
     --body $'## Done criteria\n- the form sends a test email'
   ```

## Step 6: Run Your First Card-Runner Pass (Optional)

> [!WARNING]
> `dasks-runner` runs `claude -p --permission-mode auto` and `codex exec --full-auto` unattended in a card worktree using your local logins. Read [docs/runner.md](../runner.md) before enabling it continuously.

1. Run a single manual pass to draft specs or build ready cards:

   ```bash
   ~/dasks-kit/bin/dasks-runner --once
   ```

2. Watch the live progress inside the card panel on the board. While a build, review, or fix runs, the **live window** streams the latest agent steps, modified files, and redacted diff:

<p align="center">
  <img alt="Card panel live window showing agent steps, modified files, and diff" src="../assets/live-window.jpg" width="480">
</p>

3. If you want the runner active continuously as a LaunchAgent, install it and check its status:

   ```bash
   cd ~/dasks-kit && ./install.sh --with-runner
   dask runner status
   ```

## Next Steps

- Learn how to write specs and run cross-model reviews: [Author Cards & Specs](../how-to/author-cards-and-specs.md)
- Scale across multiple Macs with a captain session: [Run an Autonomous Fleet](../how-to/run-autonomous-fleet.md)
- Protect API keys with Keychain and Touch ID: [Manage Secrets & Auth](../how-to/manage-secrets-and-auth.md)
- Understand how the components fit together: [Architecture & Mental Model](../explanation/architecture.md)
