# How to Run an Autonomous Fleet

Follow these steps to turn on the card runner, connect multiple Macs over TLS, launch a captain session, and add self-hosted GitHub Actions CI runners.

## 1. Enable the Card Runner on One Mac

> [!WARNING]
> `dasks-runner` executes `claude -p --permission-mode auto` and `codex exec --full-auto` unattended with your local git, `gh`, and macOS credentials. Enable it only for repositories you trust agents to edit alone.

1. Map each project to its local git checkout in `~/.dasks/data/config.json`:

   ```json
   {
     "projects": [
       { "id": "web", "name": "Website", "repo": "~/code/website" }
     ],
     "runner": {
       "enabled": true,
       "max_parallel": 2,
       "daily_cap": 10,
       "pr_limit": 10
     }
   }
   ```

2. Run one manual pass first to verify claims, worktrees, and logs:

   ```bash
   ~/dasks-kit/bin/dasks-runner --once
   ```

3. Install the LaunchAgent and check its status:

   ```bash
   cd ~/dasks-kit && ./install.sh --with-runner
   dask runner status
   tail -f ~/.dasks/runs/runner.log
   ```

4. If you need to stop the runner, unload the LaunchAgent (in-flight cards save WIP commits and release back to `todo`):

   ```bash
   launchctl bootout gui/$(id -u)/dev.dasks.runner
   ```

See [docs/runner.md](../runner.md) for timeouts (`timeout_min`, `idle_min`, `max_min`), WIP saving, rethink cards, code maps, and card alarms.

## 2. Expose the Board to a Multi-Mac Fleet over TLS

By default, the board listens only on `127.0.0.1`. Exposing it on a private network or VPN requires TLS and `auth.mode: "enforce"`.

1. On the **board Mac**, prepare a PEM certificate and key covering both `127.0.0.1` and the Mac's private IP or hostname.
2. Re-run the installer with `--listen`, `--tls-cert`, `--tls-key`, and optional `--ca-file` (for a private CA such as `mkcert`):

   ```bash
   cd ~/dasks-kit
   ./install.sh \
     --listen 10.0.0.5 \
     --tls-cert ~/board.pem \
     --tls-key ~/board.key \
     --ca-file ~/my-ca.pem
   ```

   If you bind `0.0.0.0`, list every browser hostname in `server.extra_allowed_hosts` inside `~/.dasks/data/config.json`.

3. Issue a dedicated machine token for each joining Mac (printed once):

   ```bash
   dasks machine add mini > mini.token
   ```

4. Copy `mini.token` (and `my-ca.pem` if using a private CA) to the joining Mac.

## 3. Join Additional Macs

1. On the **joining Mac**, clone the kit and join the board:

   ```bash
   git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
   cd ~/dasks-kit
   ./install.sh \
     --join https://10.0.0.5:4747 \
     --token-file ~/mini.token \
     --ca-file ~/my-ca.pem \
     --with-runner
   ```

2. Delete `~/mini.token` after `--join` completes.
3. Create `~/.dasks/runner.json` on the joined Mac listing its local repository checkouts and concurrency:

   ```json
   {
     "runner": { "enabled": true, "max_parallel": 2 },
     "projects": [
       { "id": "web", "repo": "~/code/web" }
     ]
   }
   ```

4. Verify heartbeats and kit versions across all Macs:

   ```bash
   dasks fleet
   ```

   Joined runners auto-update their kit checkout between cards when `runner.update` is `true` (default on joined Macs). If a Mac stops sending heartbeats for `fleet.dead_min` minutes (default `15`), the board releases its `doing` cards so another Mac can resume them.

See [docs/fleet.md](../fleet.md) for all fleet routes and heartbeat states.

## 4. Launch the Captain Session

Only one captain lease can exist per board at a time. The captain monitors events, answers captain chat on **More → Fleet**, and executes `dask captain-merge`.

1. Configure `captain` in `~/.dasks/data/config.json` on the board Mac:

   ```json
   "captain": {
     "harness": ["claude", "codex"],
     "lease_sec": 300,
     "auto_merge": false,
     "same_machine_review": false,
     "watch_gap_sec": 600
   }
   ```

2. Dry-run to inspect the selected harness and prompt:

   ```bash
   dasks-captain --dry-run
   ```

3. Start the captain in a dedicated terminal window you keep open:

   ```bash
   dasks-captain
   ```

4. Protect sensitive paths in each target repository by adding a `risk-paths.txt` file on the repository's base branch (one glob per line, `#` comments). Any PR touching a matching path is never auto-merged.

### Controlling Merge Autonomy

- **Default (`auto_merge: false`):** Clean PRs ask you on the board for a passphrase-signed merge OK on that exact head SHA; the captain merges once you approve.
- **Auto-merge (`auto_merge: true`):** `dask captain-merge` merges automatically when CI is green, no `risk-paths.txt` file changed, and a clean cross-model review came from a **different Mac** (`same_machine_review: true` relaxes the machine check).
- **Hands-off mode:** Run `dasks hands-off on` on the board Mac (no restart needed) to route build-stage stops back to `spec-rework` and let `dask captain-merge` act without per-PR merge OK prompts. Spec questions, taste picks, money, data deletion, credentials, devices, and UI decisions still reach you.

See [docs/captain.md](../captain.md) and [`skills/captain/SKILL.md`](../../skills/captain/SKILL.md) for captain rules and watch events.

## 5. Add Self-Hosted GitHub Actions Runners (Optional)

Run your private repositories' GitHub Actions jobs on your own Macs with automatic core/RAM sizing and a shared slot cap (`~/.dasks/ci-slots/`).

1. Confirm `gh` is logged in with repository admin rights and that the target Mac user is logged in at the macOS desktop (`gui/<uid>`).
2. Preview the calculated slot count and actions:

   ```bash
   dasks-ci plan
   dasks-ci add --repo you/app --dry-run
   ```

3. Install runners locally or on a remote SSH host alias from `~/.ssh/config`:

   ```bash
   dasks-ci add --repo you/app
   dasks-ci add --repo you/app --host mac2 --count 2 --labels big
   ```

4. Check runner status:

   ```bash
   dasks-ci list --repo you/app
   ```

See [docs/ci-runners.md](../ci-runners.md) for sizing formulas, slot caps, public-repo safeguards, and removal commands.

## 6. Configure Automatic Data Backups

Add a private git remote under `backup` in `~/.dasks/data/config.json` and restart the board server:

```json
"backup": {
  "remote": "git@github.com:you/dasks-board-backup.git",
  "every_min": 10
}
```

Check backup health or trigger an immediate push:

```bash
dasks backup status
dasks backup now
```

See [docs/upgrade.md](../upgrade.md) for upgrades, rollbacks, and full restore steps.

## Related Docs

- [Card Runner Reference](../runner.md)
- [Fleet Reference](../fleet.md)
- [Captain Reference](../captain.md)
- [CI Runners Reference](../ci-runners.md)
- [Upgrade & Backup Guide](../upgrade.md)
