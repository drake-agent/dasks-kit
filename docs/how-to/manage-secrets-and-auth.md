# How to Manage Secrets and Auth

Follow these steps to manage your board login passphrase, issue or revoke agent and machine tokens, isolate agents under a separate macOS user, and inject API keys safely with `dasks-secret`.

## 1. Change or Harden Your Board Login Passphrase

Your passphrase (12+ characters) protects human-only actions on the web board: merge approvals, decision answers, and lesson confirmations. Only its scrypt hash is stored in `~/.dasks/passphrase` (mode `600`).

1. Rotate the passphrase:

   ```bash
   cd ~/dasks-kit && node bin/dasks-passphrase.ts
   ```

2. Optional single-account hardening: move the hash to a root-owned folder and start the board with `DASKS_STRICT_PASSPHRASE=1` so processes running as your user cannot overwrite it:

   ```bash
   sudo DASKS_STRICT_PASSPHRASE=1 \
     DASKS_PASSPHRASE_FILE="/Library/Application Support/Dasks/passphrase" \
     node bin/dasks-passphrase.ts
   ```

## 2. Issue, List, and Revoke Agent or Machine Tokens

Auth is enforced by default (`auth.mode: "enforce"`). Every client reads `~/.dasks/client.json` (mode `600`). The server re-reads the token store on the next write with no restart required.

1. Issue a pinned actor token (printed once):

   ```bash
   cd ~/dasks-kit
   node bin/dasks-tokens.ts issue claude-code@my-mac --labels --note "pinned Claude session"
   ```

2. List or revoke agent tokens:

   ```bash
   node bin/dasks-tokens.ts list
   node bin/dasks-tokens.ts revoke <id>
   ```

3. Manage fleet machine tokens (scoped to `*@<name>`):

   ```bash
   dasks machine add mini > mini.token
   dasks machine list
   dasks machine revoke mini
   ```

4. Optional root-owned token store: set `"auth": { "store": "system" }` in `config.json` so only `sudo node bin/dasks-tokens.ts` can modify `/Library/Application Support/Dasks/agent-tokens.json`.

## 3. Isolate Agents in a Separate macOS Account (Strongest Boundary)

Processes running under your own macOS user can read `~/.dasks/client.json` and `~/.dasks/passphrase`. For strict separation between you and your coding agents:

1. Create a standard macOS account in **System Settings → Users & Groups**.
2. On your primary (board) account, issue a machine token for the agent account:

   ```bash
   dasks machine add agent-user > /tmp/agent-user.token
   ```

3. Switch to the agent account, clone `dasks-kit`, and join the local board:

   ```bash
   cd ~/dasks-kit
   ./install.sh --join http://127.0.0.1:4747 --token-file /tmp/agent-user.token
   ```

4. Delete `/tmp/agent-user.token` and run Claude Code, Codex, and `dasks-runner` inside the agent account. Your primary account's `~/.dasks` directory stays unreadable to them.

See [docs/auth.md](../auth.md) for full details on auth modes and session security.

## 4. Store and Inject API Keys with `dasks-secret`

`dasks-secret` stores API keys in your macOS login Keychain and injects them into Touch ID-approved commands as environment variables. Values never enter chat, agent context, repo files, or shell history.

### Install `dasks-secret`

Confirm Xcode Command Line Tools are installed (`xcode-select --install`), then build and link `dasks-secret`:

```bash
cd ~/dasks-kit && ./install.sh --with-secrets
```

### Store a Secret and Allow an Agent

1. Store a secret using a lowercase service label (opens a native masked `NSSecureTextField` window):

   ```bash
   dasks-secret store --label maps-key
   ```

   Labels map to uppercase environment variables with `-` and `.` converted to `_` (`maps-key` → `MAPS_KEY`). Reserved prefixes such as `GIT_`, `NODE_`, `PYTHON`, `PATH`, and `DASKS_` are refused.

2. Allow a specific agent runtime (Touch ID prompt):

   ```bash
   dasks-secret allow --label maps-key --agent claude-code
   ```

   Allowed agent names match the detected parent runtime (`claude-code`, `codex`, or a lane such as `claude-code.review`).

3. Declare required secret labels on a card:

   ```bash
   dasks update web.t-geocode --secrets maps-key
   ```

4. Verify readiness before claiming or running:

   ```bash
   dask secrets web.t-geocode
   ```

### Run a Command with Injected Secrets

Agents invoke a script file through `dasks-secret run`:

```bash
dasks-secret run --labels maps-key -- node scripts/geocode.js
```

You see one Touch ID prompt showing the requesting agent, process, labels, and resolved command path. After approval, `dasks-secret` logs the decision (never the value) to `~/.dasks/secret-audit.log` and `exec`s the target binary with `MAPS_KEY` set.

> [!NOTE]
> `dasks-secret` refuses shells (`sh`, `bash`, `zsh`), `env`, `printenv`, inline scripts (`node -e`, `python3 -c`), network tools (`curl`, `gh`, `ssh`), and wrappers (`npx`, `sudo`, `xargs`) when invoked by an agent. Write a script file and run that file instead.

### Rotate or Delete a Secret

```bash
dasks-secret store --label maps-key --replace   # overwrite value; preserves allowlist
dasks-secret disallow --label maps-key --agent claude-code
dasks-secret delete --label maps-key
```

> [!WARNING]
> `dasks-secret` is a speed bump, not a sandbox. An approved script still receives the secret in its environment and can print or transmit it. Read the full command in every Touch ID prompt before approving.

## Related Docs

- [Auth & Token Reference](../auth.md)
- [Secrets Reference (`dasks-secret`)](../secrets.md)
- [`skills/dasks/SKILL.md`](../../skills/dasks/SKILL.md)
