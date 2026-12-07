# Team Mode (Dasks Public)

Team mode lets a small high-agency team share one Dasks board while keeping individual ownership and agent freedom:

- **Bring your own agent (BYO-Agent):** each teammate connects their own Claude Code, Codex, Grok Bot, or T3 Code session using a personal scoped token (`claude--alex`, displayed as **claude via alex**).
- **Human stays the owner:** cards are always owned by a teammate, not an anonymous central factory.
- **Project approval gate:** anyone can propose a new project (`proposed`) and prototype locally with their own agent immediately; an **Owner of Dasks** approves it (`official`) to unlock shared team resources (team Slack sync, shared cloud delegates).
- **Zero-exposure Tailnet + Slack:** serve behind `tailscale serve` over a dedicated Unix domain socket and connect Slack via Socket Mode (outbound WebSocket) or HTTP Events API.

---

## 0. Fast 5-Minute Setup (`./install.sh --team`)

The fastest, safest way to stand up a team board — even on a Mac that already runs a personal `~/.dasks` board — is `./install.sh --team`:

```bash
git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
cd ~/dasks-kit
./install.sh --team \
  --owner alex \
  --owner-login alex@acme.com \
  --tailscale-host dasks.tailnet.ts.net
```

What this single command does automatically:
1. Isolates everything under `~/.dasks-team` (`data/`, `store/board.db`, `secrets/`, `client.json`, `install.json`) — **personal `~/.dasks` is never touched**.
2. Initializes `config.json` with `store.mode: "sqlite"`, `team.mode: "team"`, port `4748`, and runs `bin/board-store.ts import` automatically so the SQLite store boots immediately.
3. Registers an isolated LaunchAgent (`dev.dasks.team.server`) with `DASKS_HOME` / `DASKS_SECRETS_DIR` pinned, plus isolated MCP entries (`dasks-team`).

### Team Handoff Checklist

1. **Add teammates:** Edit `~/.dasks-team/data/config.json` → `team.members` (every member **must** have a unique full `login`, e.g. `mina@acme.com`, when `tailscale_host` is enabled — Dasks never guesses by email prefix), then restart:
   ```bash
   launchctl kickstart -k gui/$(id -u)/dev.dasks.team.server
   ```
2. **Expose on Tailscale:** Proxy your Tailnet hostname onto the dedicated `0600` Unix socket:
   ```bash
   sudo tailscale serve --bg unix:$HOME/.dasks-team/data/run/tailscale-proxy.sock
   ```
   > **macOS Tailscale requirement:** Per [Tailscale Serve docs](https://tailscale.com/docs/features/tailscale-serve), proxying a Unix domain socket requires `root` (`sudo`) and the open-source `tailscaled` daemon (e.g. `brew install tailscale` + `sudo brew services start tailscale`). The sandboxed Mac App Store / Standalone GUI Tailscale apps do not support `unix:` Serve targets, and Dasks refuses `Tailscale-User-Login` on plain TCP listeners to prevent loopback spoofing.
3. **Verify SSO before sharing:** Open `https://dasks.tailnet.ts.net/api/whoami` in your browser and confirm the JSON response shows your member handle (`"actor": "alex"`).
4. **Send teammates the URL (`https://dasks.tailnet.ts.net`):**
   - Teammates open the URL (Tailscale SSO signs them in automatically).
   - Click **Agent tokens** → **Create** → **Copy prompt** → paste into Claude Code or Codex.
   - Zero local install required! Watch the **`Listening`** badge turn green, and click **Disconnect** anytime to revoke.
5. **Removing a teammate:** Remove their entry from `team.members` in `config.json`, restart the board, and revoke their tokens (UI **Disconnect** or `DASKS_ROOT=~/.dasks-team/data node bin/dasks-tokens.ts team revoke <id>`). Removed members' existing Bearer tokens are rejected immediately (`401`) even before explicit revocation.
6. *(Optional)* Add a `.dasks-board` file (`profile=team`) to shared team git repos so teammates using the `dask` CLI route to `~/.dasks-team/client.json` automatically.
7. *(Optional)* Configure Slack credentials (`~/.dasks-team/secrets/slack.json`) for project approval alerts and channel sync (§5 below).

---

## 1. Dual-Board Isolation (Manual / Custom Profile)

If you run the server manually without `install.sh --team`, keep personal and team boards separated by profile and initialize the SQLite store once before first start:

```bash
# 1. Initialize the SQLite store once (required when store.mode is "sqlite")
DASKS_HOME=~/.dasks-team \
node bin/board-store.ts import --root ~/.dasks-team/data

# 2. Start the team board server
DASKS_HOME=~/.dasks-team \
DASKS_ROOT=~/.dasks-team/data \
DASKS_SECRETS_DIR=~/.dasks-team/secrets \
DASKS_PORT=4748 \
bin/dasks-server
```

In any team git repository, drop a `.dasks-board` file at the repo root so `dask` CLI and Node clients automatically route to `~/.dasks-team/client.json` instead of your personal `~/.dasks/client.json`:

```ini
# .dasks-board
profile=team
```

You can also override per shell with `DASKS_PROFILE=team` or `DASKS_HOME=~/.dasks-team`.

---

## 2. Team `config.json`

Team mode requires `store.mode: "sqlite"`:

```json
{
  "server": { "hosts": ["127.0.0.1"], "port": 4748 },
  "store": { "mode": "sqlite" },
  "auth": { "mode": "enforce", "store": "user" },
  "team": {
    "mode": "team",
    "owners": ["alex"],
    "members": {
      "alex": { "login": "alex@acme.com", "name": "Alex", "slack_id": "U01ALEX" },
      "mina": { "login": "mina@acme.com", "name": "Mina", "slack_id": "U02MINA" },
      "jun": { "login": "jun@acme.com", "name": "Jun", "slack_id": "U03JUN" }
    },
    "tailscale_host": "dasks.tailnet.ts.net",
    "tailscale_socket": "",
    "max_proposed_per_member": 3,
    "slack": {
      "enabled": true,
      "mode": "socket",
      "owner_channel": "C01OWNER",
      "default_channel": "C02TEAM",
      "board_url": "https://dasks.tailnet.ts.net",
      "workspace_id": "T01ACME"
    }
  }
}
```

### Tailscale Proxy Boundary (No Loopback Spoofing)

Dasks **never** trusts `Tailscale-User-Login` on the regular `127.0.0.1:<port>` TCP listener. When `team.tailscale_host` is configured, Dasks opens a dedicated `0600` Unix domain socket (`<root>/run/tailscale-proxy.sock` by default):

```bash
tailscale serve --bg unix:$HOME/.dasks-team/data/run/tailscale-proxy.sock
```

Teammates open `https://dasks.tailnet.ts.net` and are signed in automatically as themselves with an `HttpOnly; SameSite=Strict; Secure` session and CSRF token.

> **Security boundary (Device trust = human trust):** Tailscale SSO authenticates the Tailnet device/user, not whether a request came from a human browser tab or a local CLI agent running on that same device. Any unsandboxed agent running on an Owner's or member's Tailnet-authenticated machine can call `https://<tailscale-host>/api/session` and inherit that member's human session (including project approval and token minting), and any process running under the board host's OS user can talk directly to the `0600` `tailscale-proxy.sock`. If you run untrusted or autonomous agents locally, isolate them in a sandbox/VM without Tailnet access to the board host, and host the team board under a dedicated Mac or OS user account.

---

## 3. Agent Tokens (`<agent> via <human>`)

Once logged in, each teammate mints personal tokens for their own coding agents (`POST /api/team/tokens`):

```json
{ "agent": "claude", "scopes": ["read", "write"], "note": "MacBook Claude Code" }
```

- Stored in `<root>/run/team-tokens.db` (SQLite, mode `0600`), separate from root-owned `agent-tokens.json`.
- Internal actor ID: `claude--mina` (displayed in UI and Slack as **`claude via mina`**).
- Agent tokens can never approve projects, alter policies, or impersonate another member.
- **One-paste connect (`Copy prompt`):** `POST /api/team/tokens` returns a ready-to-paste `connect_prompt` (carrying the scoped token, board URL, `/api/start` catch-up, `/api/wait` long-poll command, and prompt-injection boundary). Paste it directly into Claude Code, Codex, or any shell-capable agent.
- **Live `Listening` & instant `Disconnect`:** Agents polling `GET /api/wait` or streaming `GET /api/events` show a live **`Listening`** badge in the Agent Tokens panel. Clicking **`Disconnect` / `Revoke`** (`POST /api/team/tokens/:id/revoke`) revokes the token and immediately terminates every open `/api/wait` and `/api/events` connection (`401 revoked`).

---

## 4. Project Proposal & Owner Approval

1. **Anyone proposes:** `POST /api/projects` with `{ id, title, why, repo }` creates `data/goals/<id>.yaml` with `lifecycle: "proposed"`.
2. **Prototype locally first:** The proposer immediately creates cards and attaches verification evidence (`POST /api/tasks/:id/evidence`) using their own local agent.
3. **Owner approves:** Pending projects appear on the Owner's **Today** view (and in Slack `owner_channel`). Clicking **Approve project** (`POST /api/projects/:id/approve`) signs `data/decisions/approvals.jsonl` and promotes the project to `official`.
4. **Shared team resources** (Slack channel sync via `POST /api/slack/syncs`) require `official` status.

---

## 5. Slack Integration (Zero Dependencies)

Store Slack credentials in `<secretsDir()>/slack.json` (`chmod 600`) or environment variables (`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_SIGNING_SECRET`):

- **`mode: "notify"` (Stage 1):** 4 noise-free outbound alerts with board links (proposed project, card review/ask, `touches` collision, and revert guardrail when a `done` card with a PR is reopened with a revert note).
- **`mode: "socket"` (Stage 2, Tailnet-friendly):** Outbound WebSocket via Node 22 native `WebSocket` — no public URL or Funnel required.
- **`mode: "http"` (Stage 2, public deploy):** Point Slack Events API / Interactivity to `POST /webhooks/slack` (HMAC-SHA256 verified).
- **Channel consent:** Request a mirror with `POST /api/slack/syncs` (`state: "pending"`), then run `/dask sync accept <syn_id>` inside that Slack channel to activate (and `/dask sync stop <syn_id>` to pause anytime).

---

## 6. Cloud Delegate Adapters (Phase 2, Optional)

BYO-Agent stays the default. Teams that also want one-click remote/cloud agent runs on `official` projects can enable `team.delegates` in `config.json`:

```json
{
  "team": {
    "delegates": {
      "enabled": true,
      "callback_base_url": "https://dasks.tailnet.ts.net",
      "max_concurrent_per_member": 2,
      "daily_limit_per_member": 20,
      "providers": {
        "cloud_codex": {
          "type": "webhook",
          "label": "Codex Cloud",
          "url": "https://runner.tailnet.ts.net/start",
          "cancel_url": "https://runner.tailnet.ts.net/cancel",
          "ttl_s": 1800
        }
      }
    }
  }
}
```

- Store provider HMAC signing secrets in `<secretsDir()>/delegates.json` (`chmod 600`, e.g. `{"cloud_codex": "..."}`) or `DASKS_DELEGATE_SECRET_<PROVIDER>`.
- **Official projects only:** delegating a card in a `proposed` or `archived` project returns `403 project_not_official`.
- **Single-use card-scoped token + lease fencing:** each run receives a short-lived token scoped strictly to that card and a SQLite `lease_id`. Callbacks (`POST /api/delegates/:runId/callback`) verify HMAC signature or the run's token plus active `lease_id`, record structured evidence, and immediately revoke the token on `completed`, `failed`, or `POST /api/delegates/:runId/cancel`.

---

## 7. Team Workspace UI

In team mode, the Home and Today views show:

- **Team tools bar:** **Propose project**, **Agent tokens** (one-time copy & revoke), and **Slack sync** (request & stop channel mirrors).
- **Collision radar banner** whenever two active agents hold overlapping `touches:` paths.
- **Proposed projects strip** for Owners with 1-tap **Approve project** / **Archive**.
- **Card panel:** structured **Verification evidence** viewer (`ci_sha`, check pills, artifact links) and **Cloud delegate** launch/cancel controls.
