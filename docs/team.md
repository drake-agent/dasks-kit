# Team Mode (Dasks Public)

Team mode lets a small high-agency team share one Dasks board while keeping individual ownership and agent freedom:

- **Bring your own agent (BYO-Agent):** each teammate connects their own Claude Code, Codex, Grok Bot, or T3 Code session using a personal scoped token (`claude--alex`, displayed as **claude via alex**).
- **Human stays the owner:** cards are always owned by a teammate, not an anonymous central factory.
- **Project approval gate:** anyone can propose a new project (`proposed`) and prototype locally with their own agent immediately; an **Owner of Dasks** approves it (`official`) to unlock shared team resources (team Slack sync, shared cloud delegates).
- **Zero-exposure Tailnet + Slack:** serve behind `tailscale serve` over a dedicated Unix domain socket and connect Slack via Socket Mode (outbound WebSocket) or HTTP Events API.

---

## 1. Dual-Board Isolation (Personal + Team on One Mac)

Keep personal and team boards completely separated by profile:

```bash
# Server (team board)
DASKS_HOME=~/.dasks-team \
DASKS_ROOT=~/.dasks-team/data \
DASKS_SECRETS_DIR=~/.dasks-team/secrets \
DASKS_PORT=4748 \
node bin/dasks-server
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

---

## 3. Agent Tokens (`<agent> via <human>`)

Once logged in, each teammate mints personal tokens for their own coding agents (`POST /api/team/tokens`):

```json
{ "agent": "claude", "scopes": ["read", "write"], "note": "MacBook Claude Code" }
```

- Stored in `<root>/run/team-tokens.db` (SQLite, mode `0600`), separate from root-owned `agent-tokens.json`.
- Internal actor ID: `claude--mina` (displayed in UI and Slack as **`claude via mina`**).
- Agent tokens can never approve projects, alter policies, or impersonate another member.

---

## 4. Project Proposal & Owner Approval

1. **Anyone proposes:** `POST /api/projects` with `{ id, title, why, repo }` creates `data/goals/<id>.yaml` with `lifecycle: "proposed"`.
2. **Prototype locally first:** The proposer immediately creates cards and attaches verification evidence (`POST /api/tasks/:id/evidence`) using their own local agent.
3. **Owner approves:** Pending projects appear on the Owner's **Today** view (and in Slack `owner_channel`). Clicking **Approve project** (`POST /api/projects/:id/approve`) signs `data/decisions/approvals.jsonl` and promotes the project to `official`.
4. **Shared team resources** (Slack channel sync via `POST /api/slack/syncs`) require `official` status.

---

## 5. Slack Integration (Zero Dependencies)

Store Slack credentials in `<secretsDir()>/slack.json` (`chmod 600`) or environment variables (`SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_SIGNING_SECRET`):

- **`mode: "notify"` (Stage 1):** 4 noise-free outbound alerts with board links (proposed project, card review/ask, `touches` collision, revert guardrail).
- **`mode: "socket"` (Stage 2, Tailnet-friendly):** Outbound WebSocket via Node 22 native `WebSocket` — no public URL or Funnel required.
- **`mode: "http"` (Stage 2, public deploy):** Point Slack Events API / Interactivity to `POST /webhooks/slack` (HMAC-SHA256 verified).
- **Channel consent:** Request a mirror with `POST /api/slack/syncs` (`state: "pending"`), then run `/dask sync accept <syn_id>` inside that Slack channel to activate (and `/dask sync stop <syn_id>` to pause anytime).
