# How to Run an Autonomous Fleet

This guide shows you how to set up one or more Macs that work on your board's cards unattended. Start with one Mac, then add the parts you want:

| Section | What it adds |
| --- | --- |
| [1. Card runner](#1-enable-the-card-runner-on-one-mac) | Agents work on cards on one Mac |
| [2. Board over TLS](#2-expose-the-board-to-other-macs-over-tls) | Other Macs can reach the board |
| [3. More Macs](#3-join-additional-macs) | More Macs run cards (needs section 2) |
| [4. Captain](#4-launch-the-captain-session) | One session monitors events, answers chat and merges PRs |
| [5. CI runners](#5-add-self-hosted-github-actions-runners-optional) (optional) | GitHub Actions jobs run on your own Macs |
| [6. Backups](#6-configure-automatic-data-backups) | Board data is backed up to a private git remote |

The **board Mac** is the Mac that hosts the board. Its settings are in `~/.dasks/data/config.json`. In sections 4 and 6, the JSON is a single key to add to that file, not the whole file.

## 1. Enable the Card Runner on One Mac

> [!WARNING]
> `dasks-runner` executes `claude -p --permission-mode auto` and `codex exec --full-auto` unattended with your local git, `gh`, and macOS credentials. Enable it only for repositories you trust agents to edit alone.

1. In `~/.dasks/data/config.json`, map each project to its local git checkout and enable the runner:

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

2. Run one pass by hand, and check its claims, worktrees and logs before you go on:

   ```bash
   ~/dasks-kit/bin/dasks-runner --once
   ```

3. Install the LaunchAgent, check its status and follow its log:

   ```bash
   cd ~/dasks-kit && ./install.sh --with-runner
   dask runner status
   tail -f ~/.dasks/runs/runner.log
   ```

**To stop the runner,** unload the LaunchAgent. The runner tries to save unfinished work as a WIP commit, then releases its cards. A card goes to `review` if the board can confirm that its PR is open and ready for review, and back to `todo` otherwise. The card's notes say what could not be saved or pushed:

```bash
launchctl bootout gui/$(id -u)/dev.dasks.runner
```

See [docs/runner.md](../runner.md) for timeouts (`timeout_min`, `idle_min`, `max_min`), WIP saving, rethink cards, code maps, and card alarms.

## 2. Expose the Board to Other Macs over TLS

By default, the board listens only on `127.0.0.1`, so other Macs cannot reach it. To expose it on a private network or VPN, you need TLS and `auth.mode: "enforce"`. The installer can skip TLS with `--allow-plain-http`, but this is unsafe: tokens and the passphrase then cross the network in clear text.

Do these steps on the **board Mac**. In the examples, `10.0.0.5` is the board Mac's private IP and `mini` is the joining Mac.

1. Prepare a PEM certificate and key that cover both `127.0.0.1` and the board Mac's private IP or hostname.

2. Re-run the installer with the address, certificate and key. Add `--ca-file` only if you use a private CA such as `mkcert`:

   ```bash
   cd ~/dasks-kit
   ./install.sh \
     --listen 10.0.0.5 \
     --tls-cert ~/board.pem \
     --tls-key ~/board.key \
     --ca-file ~/my-ca.pem
   ```

   If you bind `0.0.0.0`, list every browser hostname in `server.extra_allowed_hosts` inside `~/.dasks/data/config.json`.

3. Issue a separate machine token for each joining Mac. The token is printed only once, so this command saves it to a file:

   ```bash
   dasks machine add mini > mini.token
   ```

4. Copy `mini.token` to the joining Mac. If you use a private CA, copy `my-ca.pem` too.

## 3. Join Additional Macs

Do steps 1–3 on each **joining Mac**.

1. Clone the kit and join the board. Leave out `--ca-file` if you do not use a private CA:

   ```bash
   git clone https://github.com/drake-agent/dasks-kit.git ~/dasks-kit
   cd ~/dasks-kit
   ./install.sh \
     --join https://10.0.0.5:4747 \
     --token-file ~/mini.token \
     --ca-file ~/my-ca.pem \
     --with-runner
   ```

2. After `--join` completes, delete `~/mini.token`.

3. Edit `~/.dasks/runner.json`, which the installer created. List this Mac's repository checkouts and set its concurrency:

   ```json
   {
     "runner": { "enabled": true, "max_parallel": 2 },
     "projects": [
       { "id": "web", "repo": "~/code/web" }
     ]
   }
   ```

4. Check heartbeats and kit versions across all Macs:

   ```bash
   dasks fleet
   ```

After a Mac joins:

- **Updates:** when `runner.update` is `true` (the default on joined Macs), the runner updates its kit checkout between cards.
- **Lost Macs:** if the Mac sends no heartbeat for `fleet.dead_min` minutes (default `15`), the board releases the `doing` cards its runner holds, so another Mac can resume them. A card goes to `review` instead if the board can confirm that its PR is open and ready for review.

See [docs/fleet.md](../fleet.md) for all fleet routes and heartbeat states.

## 4. Launch the Captain Session

The captain is a session that monitors events, answers captain chat on **More → Fleet**, and runs `dask captain-merge`. Each board can have only one captain lease at a time.

1. On the board Mac, add `captain` to `~/.dasks/data/config.json`:

   ```json
   "captain": {
     "harness": ["claude", "codex"],
     "lease_sec": 300,
     "auto_merge": false,
     "same_machine_review": false,
     "watch_gap_sec": 600
   }
   ```

   With `auto_merge` set to `false` and hands-off mode off, you approve each merge. For the other choices, see [Controlling Merge Autonomy](#controlling-merge-autonomy).

   Restart the board server so that it reads the new settings:

   ```bash
   launchctl kickstart -k gui/$(id -u)/dev.dasks.server
   ```

2. Protect sensitive paths. In each target repository, add a `risk-paths.txt` file on the base branch, with one glob per line and `#` for comments. The captain never merges a PR that touches a matching path on its own. The file does not stop merges made outside `dask captain-merge`.

3. Do a dry run to see which harness and prompt are selected:

   ```bash
   dasks-captain --dry-run
   ```

4. Start the captain in its own terminal window, and keep that window open:

   ```bash
   dasks-captain
   ```

### Controlling Merge Autonomy

- **You approve each PR (default: `auto_merge: false`, hands-off mode off).** For each clean PR, the board asks you for a merge OK, which you give while logged in to the board. The OK covers only that exact head SHA. Once you approve, the captain merges the PR.
- **Auto-merge (`auto_merge: true`).** `dask captain-merge` merges automatically when all of these are true:
  - CI is green.
  - No file matching `risk-paths.txt` changed.
  - The latest review of the exact head SHA is clean, and it came from a model family that did not build any of the card. Reviews the captain sends do not count.
  - That review was sent with the machine token of a **different Mac** that did not build the card. Setting `same_machine_review: true` drops this machine check.
- **Hands-off mode.** Run `dasks hands-off on` on the board Mac; no restart is needed. When a card being built stops to ask for you, it then goes back to `spec-rework`; a card in review stays there, and `dask captain-merge` applies the auto-merge rules above without asking you for a merge OK on each PR. Spec questions, taste picks, money, data deletion, credentials, devices, and UI decisions still reach you. The board recognizes most of these by keyword, so it can miss one that is worded differently.

See [docs/captain.md](../captain.md) and [`skills/captain/SKILL.md`](../../skills/captain/SKILL.md) for captain rules and watch events.

## 5. Add Self-Hosted GitHub Actions Runners (Optional)

Run your private repositories' GitHub Actions jobs on your own Macs. Runners are sized automatically from cores and RAM, and the runners on one Mac share a slot cap (`~/.dasks/ci-slots/`). A job that gets no slot within the wait time (default 30 minutes) runs anyway.

1. Before you start, check that:
   - `gh` is logged in with admin rights on the repository.
   - The target Mac's user is logged in at the macOS desktop (`gui/<uid>`).

2. Preview the calculated slot count and the actions the installer will take:

   ```bash
   dasks-ci plan
   dasks-ci add --repo you/app --dry-run
   ```

3. Install the runners on this Mac:

   ```bash
   dasks-ci add --repo you/app
   ```

   Or install them on a remote Mac, using its SSH host alias from `~/.ssh/config`:

   ```bash
   dasks-ci add --repo you/app --host mac2 --count 2 --labels big
   ```

4. Check runner status:

   ```bash
   dasks-ci list --repo you/app
   ```

See [docs/ci-runners.md](../ci-runners.md) for sizing formulas, slot caps, public-repo safeguards, and removal commands.

## 6. Configure Automatic Data Backups

1. Add a private git remote under `backup` in `~/.dasks/data/config.json`:

   ```json
   "backup": {
     "remote": "git@github.com:you/dasks-board-backup.git",
     "every_min": 10
   }
   ```

2. Restart the board server.

3. Check backup health:

   ```bash
   dasks backup status
   ```

To push a backup immediately:

```bash
dasks backup now
```

See [docs/upgrade.md](../upgrade.md) for upgrades, rollbacks, and full restore steps.

## Related Docs

- [Card Runner Reference](../runner.md)
- [Fleet Reference](../fleet.md)
- [Captain Reference](../captain.md)
- [CI Runners Reference](../ci-runners.md)
- [Upgrade & Backup Guide](../upgrade.md)
