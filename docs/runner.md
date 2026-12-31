# The card runner

`dasks-runner` builds ready cards on this machine while you are away. It is off until you turn it on.

## What one run does

```mermaid
flowchart LR
  A[claim on the board] --> B[recovery record saved]
  B --> C[worktree on dasks/&lt;card&gt;]
  C --> D[build: claude -p or codex exec]
  D -->|built| E[review pass 1 by the other model]
  E -->|a finding blocks| F[one fix pass]
  F --> P[review pass 2: findings and fixes only]
  E -->|clean| G[gitleaks scan]
  P --> G
  G --> H[push branch, draft PR]
  H --> I[card to review, handed back]
  H -->|not clean after pass 2| B2[card blocked, rethink card filed, you are told]
  D -->|failed, stopped, limit| S[save the work: WIP commit, scan, push branch]
  S --> R[outcome, then release]
```

- **Claim.** The claim asks the board to refuse it while a card with overlapping `touches:` is being worked in the same
  repo, so two runners on different machines cannot start colliding cards. A card that already has a PR is held on the
  PR's real files (`touches_actual`, [cards.md](cards.md#touches)), which the runner stores right after it hands the PR
  back. The board answers with a run id. The runner sends it as `X-Dasks-Run` on its own writes for the card, and the
  agent gets it as `DASKS_RUN_ID` (with `DASKS_RUN_CARD`), so its `dask` and MCP writes to the card send it too. If
  another run claims the card meanwhile, the board refuses those writes (409 `stale-run`, [api.md](api.md#run-fencing)),
  and the runner stops the agent at once: nothing is pushed, no PR is opened and no attempt is counted.
- **Recovery record.** Saved in `~/.dasks/runner/state.json` right after the claim. If the runner dies, the next start
  goes on from it; so does the next look when the board, gh or origin did not answer. The record alone says what is still to
  do, and it is always one thing (`src/lib/run-recovery.ts`), the first of these that it holds:

  | The record holds | The next step |
  |---|---|
  | `handback`: the PR is known | the hand-back goes on, once origin says where the PR's branch is now, or after a day, saying that it did not |
  | `pending`: the card is to be given back | the release, with the same reason, outcome and note, and the attempt counted once |
  | `publish`: a reviewed build on its way out | the push, the PR or the hand-back, whichever is missing (below) |
  | none of them | a leftover agent is stopped (below), the work is saved and the card goes back, no attempt counted |

  A leftover agent is stopped only when its pid still belongs to the process that the runner started: the record has that process's start
  time too. A pid that is another program's by now is left alone. When nobody can tell (a record of an older runner, or an agent that is
  gone while something it started still runs), nothing is stopped and nothing else is done: record, claim and worktree stay, and each look
  logs the pid until it has ended. After a day the card goes back, and the worktree stays where it is, unsaved: the card's note says where,
  and this Mac starts no build of the card until that process has ended or you moved the folder away.

  A record goes away only after the board confirmed the release or the hand-back. A state file with a part that cannot be read is copied to `state.json.corrupt-<time>`; the records that
  can be read are still given back, and no card starts until you have looked at the copy and deleted it.
- **An answer that is not the board's** (a login page or a proxy, whatever its HTTP status, or a lost connection) is
  neither a success nor a refusal, and neither is "not now" (`408`, `425`, `429`), also as JSON. After a claim the runner starts no work: it reads the card, and gives the claim back only
  while the card's log shows it as the newest entry. A finish or a release counts once the card shows it. Until then the
  record stays, also after a `401`, `403` or `404` while the card is still the run's own; the next look reads the card first and sends only what is still missing.
  The same goes for a release that the board refuses while the card shows that the run still holds it (a cloud delegate's lease, a card
  file in another write): it is tried again on every look, for a day after the first refusal. Then the record goes, and the claim runs
  out by itself (`stale_hours`). The Spec block,
  the rethink card and the message at the review limit are held to the same rule: the claim is given back only after all of them. Review passes that cannot be read
  start no review, and a card whose spec cannot be read is not started.
- **Your edits during a hand-back stay.** Before the first try the runner stores what the card says (PR, PR summary,
  result, summary and the context lines), and it writes with `expected_version`, so an edit in between is never overwritten
  unseen. A later try moves the card to review but keeps every field edited since, and a PR or summary you cleared stays
  cleared; its note names the runner's own draft PR. (The result, the context and the summary of a linked PR are filled again:
  a card in review must have them.) A reply without the card's version or fields is no read: the runner writes nothing and
  looks again. A card that already moved on (another status, or another PR in review) is left as it is and only the claim is given
  back. A finish that the board refuses for good gives the card back as a failed attempt; the note names the open PR and the refusal.
  When nothing was stored before the first try (the card could not be read, or an older runner wrote the record), every
  field filled at the next read counts as an edit, and what it says then is stored.
- **Success** means: the agent exited 0, was not stopped, ended with `RESULT: built …` and made commits after the
  branch tip it started from. Anything else is a failed attempt, and its work is saved for the next one (below).
- **Giving a card back:** the work is saved first (below), then the failed attempt's outcome is recorded for that run (it
  counts toward the board's retry cap), then the release names the run, so it can never release a later claim. Both
  notes say where the work is.
- **Files the WIP commit cannot take** (unresolved conflicts, an oversized change, secret-shaped names) are not deleted:
  the worktree moves to `<worktree>.kept-<time>` on that Mac, off the branch, and the card's note says where. Delete it
  when you are done with it.
- **Worktree cleanup** checks both the files on disk and the versions staged in Git after a release, after the PR opens
  and before a new build. If either has unsaved changes, the runner keeps the worktree with its index. If Git cannot
  repair the link after a move, the runner tries to move the folder back. A folder still occupying the original path
  stops the next build on that machine. Git-ignored files are excluded unless explicitly added to the index.
- **A Git repo inside the worktree** (a dependency cloned into `vendor/`, a bare cache, a checkout of another repo) keeps
  the whole worktree in place, even when it is clean and ignored: it can be the only copy of a commit, or have its checkout
  in another folder. The card's note names the repo. Move it out, or delete it once nothing needs it, and the next cleanup
  removes the worktree. Submodules, and a repo whose every file the project tracks as test data, do not count.
- **Limits** count from the card's start, across build, review and fix: never stopped before `timeout_min`. Past it, a
  run that is still writing is kept: new log output or a change in its worktree (an edit, a new file, a commit; checked
  every 30 s, without blocking the runner; a worktree that cannot be read in time counts as activity) counts. A run
  quiet for `idle_min` is stopped, and every run stops at `max_min` (12 h by default). The
  runner logs one line when it keeps a run past `timeout_min`. A stopped agent gets SIGTERM, then SIGKILL, and the
  worktree is removed only after every process it started is gone. `idle_min: 0` stops every run at `timeout_min`.
- **One nudge.** A Claude build that exits 0 without a `RESULT:` line usually ended its turn while waiting on something.
  The runner resumes that session once with a "continue" prompt, under the same limits and into the same log. Codex
  builds get no nudge: the runner starts `codex exec` without a session it could resume. `nudge: false` turns it off.
- **PR first.** The runner opens draft PRs and never merges them, so they can pile up. Before it starts cards it counts
  every open PR of each repo with `gh pr list` (four repos at a time, 20 s each at most, without holding up
  heartbeats or the card limits); a repo with more than `pr_limit` open PRs gets no new card until some
  merge or close. It logs one line when a repo goes over (and when it is back under), each held card is logged as
  skipped with the reason, and `dask runner status` lists the held repos. If `gh` is missing, not logged in or fails, the
  count is skipped and cards start without the PR limit (one log line).
- **Versions.** A goal with a `version_target` starts only that milestone's cards, `p0` cards apart; the others are logged
  as skipped (`not in version <milestone>`), take no spec slot, and `dask runner status` counts them. Without a target
  nothing is held. [versions.md](versions.md).
- **Usage or rate limits:** that tool waits `backoff_min`; the attempt does not count.
- **How a build works.** The build prompt tells the agent to read the code around the change before a feature, to
  reproduce a bug first (a failing test, or a command and its wrong output) and fix the root cause, and that a quick
  throwaway prototype (never committed) is fine when the approach is unclear.
- **Steps only you can do.** A build or fix prompt tells the agent to leave a login, signing, a paid purchase, a physical
  device or an approval undone and finish the rest. It never tries, fakes or works around the step, and it writes one line
  per step directly above its `RESULT:` line:

  ```
  HUMAN-STEP: <what is left undone> -- <why only you can do it>
  ```

  After a built run the runner writes each line as a card note (secrets redacted, cut to fit), lists the steps under "Not
  done" in the PR body and in the card's next steps, and the [daily summary](api.md#daily-summary) lists them. The card goes
  to review with its PR as usual; nothing marks a skipped step as done. If a required check needs the step, or nothing
  useful is left without it, the agent ends with `RESULT: stopped needs the human: <step>`. That is a failed attempt like any
  other: no PR, the card goes back, and at `retry_cap` it is blocked on you with that reason. Steps it reported are still
  noted, so the daily summary lists them. Only the lines
  directly above the last `RESULT:` line count.
- **gitleaks is required.** Without it the runner builds but never pushes, neither a finished branch nor saved work.
  A gitleaks run that exits 0 counts as clean only with its `N commits scanned` summary and no error line (gitleaks also
  exits 0 when its own `git log` fails); merges are scanned by their first-parent diff. `dask submit` uses the same rules.
- It **never merges**, never pushes the default branch and never force-pushes.
- **Review.** At most 2 passes per PR, and passes an earlier attempt left on the board count. Pass 1 reviews the whole
  change. If a finding blocks, the builder gets one fix pass and pass 2 re-checks only those findings and regressions
  from the fixes. There is no pass 3.
- **What blocks.** A finding blocks only if it carries a repro: a `repro:` line right under it with the exact command,
  input or failing test and the wrong result it shows. A finding tagged `[security]`, `[data-loss]`, `[approval]` or
  `[money]` always blocks. Everything else is a follow-up: it is listed under `## Follow-ups` in the PR body and blocks
  nothing. The P level only orders the list; the line format is in the `review-loop` skill.
- **Not clean after pass 2.** The PR stays a draft (a ready PR from an earlier attempt goes back to draft), the open
  findings go on top of a new PR's body, the card gets a Spec block with those findings and you get a message on the
  card. It stays in review with its PR, and the runner files a rethink card that takes it over (below).
- **Review record.** Each pass is also stored on the board for the head it read, sent as the reviewing
  tool (`codex@<machine>`; the claim goes in as the build tool beside `runner@<machine>`)
  (`GET /api/tasks/<card>/review-runs`), which is what `dask captain-merge` checks ([captain.md](captain.md)). A clean
  pass 2 is the review of the fixed head.
- **Spec pass.** When a look starts no ready card, its free slots draft and review specs of open cards that have none
  (or an unreviewed draft): one harness drafts from a read-only view of the default branch, the other reviews, at most
  two full review passes and at most one narrow one, then the card is given back ready or draft with a note. No branch, no commit, no PR. `spec: false` turns
  it off. [specs.md](specs.md).
- **Heartbeat.** Every look, and every minute between, the runner tells the board it is alive and what it is working
  ([fleet.md](fleet.md)). A runner silent for `fleet.dead_min` loses its cards to the pool.
- **Order.** A red main's fix card starts first (below), then cards you pushed, then bug fixes (cards of kind `bug`:
  `dasks new <app> "…" --kind bug`), then the rest by priority. `dask ready` and MCP `ready_tasks` list the cards you
  pushed and bug fixes in the same order.
- **A red main's fix card.** When a repo's default branch is red, whoever sees it files one card of kind `bug` whose
  title starts with `main is red:` (any case), for example `dasks new web "main is red: web 1a2b3c4" --kind bug`. That
  title prefix on a bug card is the only marker (its rethink card, `Rethink: main is red: …`, keeps it). The runner
  starts such a card before every other ready card, and the PR-first limit does not hold it, since landing it is what
  lets the repo's other PRs go green. While such a card waits for its spec, no other build starts (the spec pass takes
  the next free slot), and the PR-first limit does not hold its spec either. Every other rule still holds: a ready spec, its lane, touches of a card being built, the slots.
- **Skipped runs park the card.** A build may end `RESULT: skipped <why>` with no commits when there is nothing to do
  for a reason outside the card (the change is already on the default branch, or it waits on something outside the
  repo). The card goes back with no attempt counted, and the runner parks it: later looks leave it alone, with the line
  `<card>: skipped: parked: its last run ended RESULT: skipped (<why>); it waits until the card changes`. Any change to
  the card unparks it (`<card>: unparked: the card changed`): a write to it (status, body, a note) by anyone but a
  runner, or a new spec version. Writes by runners and their tools (`runner@…`, `claude@…`, `codex@…`) do not count, so
  two runners that both skip a card leave it parked. The runner reads the card's activity since the skipped run started
  and its spec version; nothing new is stored on the board. A card someone changed while the run was going is not
  parked. The parks live in the runner's state file (`parked`). When the wait was on something outside the repo, a note
  on the card once it is done starts it again.
- **An old PR is not reused.** The runner hands a card back with the open PR of its branch, or opens a new draft PR. A
  closed or merged PR of an earlier attempt never takes the card back to review. A PR of the branch that no runner wrote is
  linked, never edited; at the review limit it must be a draft already, else the attempt fails.
- **The PR is in origin's repo.** Every `gh` call names it, whatever gh's default is, so a clone of a fork gets its PR in the
  fork, not upstream. An `origin` that is no URL of a GitHub repo gets no PR: the card goes back.
- **Push and PR survive a restart.** Before the push the record gets the commit the review read, where origin pushes to (without a
  login in the URL), the PR's title and body, the card's fields as they were before the scan, and a random mark, which is also in
  the PR body as an HTML comment. The runner pushes that commit and no other, once, and knows the PR it opened by the mark, in
  origin's repo, from this branch. So after a crash or a lost answer it links the PR that is there instead of opening another or
  building again. A commit that came after the review read the branch stays on this Mac's `dasks/<card>`.
  - *What you did meanwhile stays.* A field of the card you set is kept, as in a later hand-back. A PR you made ready or rewrote
    is handed back as it is. So is one you closed, merged or moved to another base: no second one is opened, and the hand-back says
    first what became of it, unless `gh` does not answer. A closed one is known without its mark too, when it is of the reviewed
    commit and was made since the runner went to publish.
    Commits you put on the PR's branch stay, and the hand-back, a repeated one too, says first that the PR is not reviewed as it is now, with both
    commits; before there is a PR, none is opened over them.
  - *No answer is not a no.* Once a PR was asked for, an error, an empty or partial list, or "already exists" leaves the record
    and the claim (and its slot) until a later look finds the PR; after a day the card goes back with the reason. Only GitHub's own refusal
    of the first request (no commits, no rights, not logged in), or gh failing before it, sends it back at once.
  - *Only where it was for.* When origin pushes elsewhere after a restart, nothing more is pushed or opened: the card goes back with
    both places, and the work stays on this Mac. A record of an older runner does not say the place, and goes on.
  - *Giving up pushes nothing.* The branch may be another run's by then, or deleted on purpose: what is not on origin stays on
    this Mac, uncommitted files in `<worktree>.kept-<time>`. A run that lost its card pushes and opens nothing more either,
    and neither does a record that names no run: it leaves the card as it is, and a claim that nobody works runs out (`stale_hours`).

  A record of an older runner that says only `pushing` proves nothing of this: its card goes back, and a draft it may
  have opened is found by the card's next run. Remove the mark from the body of an open PR and the runner takes it for an earlier run's.

## Waiting on a card alarm

A Claude build that has to wait longer than one tool call (CI, a review, your answer) sets a card alarm
([cards.md](cards.md#alarms)) and ends with `RESULT: alarm <id>`. If the board lists that alarm for the runner's claim,
the run is parked: the claim stays, the slot is freed for another card, the worktree stays, and
`~/.dasks/runner/parked.json` keeps what resuming needs. When the alarm fires (or you decide on the card), the runner
acks it and resumes the same Claude session in the same worktree with the alarm's prompt; the run then goes on as any
build. A resume needs a free slot; a fired alarm is acked at once anyway, and the run waits for a slot with the
holder's alive beat. A parked card is never started again as a new run. An alarm that is cancelled or dropped, a card with another holder, or a missing
worktree gives the card back; after 10 resumes the next one gives it back too. From then on it is a running record like any
other, so a release that the board does not confirm is tried again, also after a restart. A Codex build has no session to resume,
so `RESULT: alarm` counts as not built. The runner looks for fired alarms every minute (`DASKS_RUNNER_ALARM_MS`; `0` =
off, and then no build is parked, nor with `--once`); `dasks-runner --status` lists parked builds. The runner sets the card stage to `building` and `reviewing` as it
goes.

## Stopped builds keep their work

A build that stops before it finishes (timeout, idle stop, `max_min`, a failed attempt, a usage limit, the runner being
stopped or dying) keeps its work, so the next attempt on any Mac continues from it instead of starting over.

**Saving, before the card goes back:**

1. Uncommitted changes become one commit, `<card>: wip: unfinished work saved by the runner (<reason>)`, built in a
   temporary index with no hooks. Files with secret-shaped names (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`,
   `*.mobileprovision`, `id_rsa*`, `id_ed25519*`) stay out even when staged. Ignored files are not saved. No WIP commit
   is made when the worktree is not on the card branch, has unresolved conflicts, has more than 1000 changed paths or a
   file over 50 MiB; earlier commits are still saved and the note says why.
2. gitleaks scans `<default branch>..<tip>`, the WIP commit included, before anything leaves the Mac.
3. The card branch `dasks/<card>` is pushed to origin. Never the default branch, never with force.

| What happened | The note says | Where the work is |
|---|---|---|
| Clean scan, push worked | `Work saved: branch … on origin @ <sha>` | origin, and the local branch |
| gitleaks is not installed | `Work not pushed: gitleaks is not installed` | the local branch on this Mac, WIP commit included |
| gitleaks flagged something, or failed | `Work not pushed: gitleaks flagged …` | earlier commits on the local branch; the WIP commit on this Mac only, at `refs/dasks/kept/<card>/<sha>`, off the branch so the next run does not build on it |
| Push failed | `Work not pushed: git push failed (…)` | the local branch on this Mac |

A save that fails never holds up the hand-back: the card goes back with a note saying what was and was not saved. If the
board cannot be reached, the release retries with the same note. If the runner dies mid-save, the next start saves again.

**Continuing, before the next build.** The runner fetches `dasks/<card>` and starts from the first of these that fits:

- origin's branch, when this Mac's local branch holds nothing beyond it;
- this Mac's local branch, when it is ahead of origin's or origin has none (or the fetch failed);
- otherwise the default branch, as for a first run.

A saved branch counts only if it shares history with the default branch and adds something the default branch does not
have, so a branch whose work was already squash-merged is not picked up. One that conflicts with the default branch is
still used: the build merges. When a local branch and origin's have split, origin's wins, because every Mac can see it,
and the local tip is kept at `refs/dasks/kept/<card>/<sha>` (one log line says so). A build that continues gets a prompt
saying it is continuing and from where, and that `wip:` commits are unfinished saves.

To look at a kept ref: `git log refs/dasks/kept/<card>/<sha>`. To drop it: `git update-ref -d <ref>`.

## Rethink at the review limit

A card not clean after its 2 review passes can never be reviewed again: its passes stay used. So the runner files a
**rethink card** in the same look: a new card, `<card>-rethink-1`, with the old card's goal, lane, priority, milestone and
`depends_on`. Its body starts with the line `rethink: <old card>`, lists the open findings, asks to re-check the design
and change the approach rather than repeat the fix, and carries the start of the old card's spec (or body; the
body stays small, the rest is one `dask card <old card>` away). A `## Prior findings` section lists every finding of
the old card's stored review passes once, with its `file:line`, its claim and how it ended (`fixed`, `open` or
`follow-up`), then each pass's verdict and the card's spec review, so the new attempt starts from what failed. It is
built from the board's review rows only, at most 12 findings and 900 bytes (open findings are kept first; the rest are
counted with a pointer to `GET /api/tasks/<old card>/review-runs`), each line one line of plain text with secrets
redacted and quoted spans (`` `…` ``, `"…"`) left out of the claims. If the review rows cannot be read, the card is filed without it. Being a new card it gets
its own 2 review passes, and it is built from the default branch; the old branch `dasks/<old card>` stays for reference.
Like any card it needs a ready spec before it is built (the spec pass writes one when `spec` is on). The old card gets a
note naming it, and your message on the old card says which card took over.

A rethink card that is itself not clean after 2 passes gets the next one (`-rethink-2`, and so on). One line of cards
gets at most `rethinks` of them (default 3); after that the message says the line is used up and the card waits for
you, as before. `rethinks: 0` turns this off. The goal's todo limit (`intake`) does not hold a rethink card: its first
body line `rethink: <card>` names a card of the same goal that it takes over, so it adds no work. A `rethink:` line
naming a card the goal does not have is held like any other card, and then the message says the rethink became an
idea.

**While the rethink card is open** (any status but done or cancelled), the old card asks you nothing: the rethink card
is already handling it. A card in review, blocked at the review limit (the runner's `NEEDS-SPEC (…): not clean after N
review passes` block note, as committed) and named by an open card's `rethink:` line gets no `decision_request` on
`/api/board` or `/api/tasks/<card>` (no approve/reject on its panel), is left off the review triage page, lists no
skipped steps in the daily summary, and is not counted as `review-stale` in `/api/stuck`, project status or the digest.
The board's write checks are unchanged: a user write that moves the card on, `POST /api/decisions` and
`GET /api/decisions/request/<card>` still treat it as asking. It asks again everywhere, exactly as before, when:

- it has `needs_user` or `approvals` set (someone asked you on purpose);
- the rethink card is cancelled, or done (the close step above then finishes the old card);
- it is no longer blocked at the limit (you unblocked it to rebuild it yourself), or it moved to `blocked-on-user`;
- the board cannot read the tasks or the committed spec facts.

**When the rethink card is done** (merged and marked done), a later look of any runner finishes the old card, and every
card above it in the line that still waits at the limit:

1. the old card is cancelled with the result `superseded by <rethink card>`, only if it did not change since the runner
   read it (so a card you just took back is left alone).
2. its open PR gets one comment, `Superseded by <rethink card> …`, and is closed. The branch is never deleted.
3. open cards that waited on the old card wait on the rethink card instead.

The runner leaves the old card alone, with one log line, when its PR was merged or cannot be read with `gh`, when its
`pr` field is not a GitHub PR URL, or when the old card is no longer blocked at the review limit or someone holds it
(you unblocked it to rebuild it yourself). A step that fails is tried again on the next look.
## Code map

Two cards whose `touches:` do not overlap can still collide: one changes a file the other's file imports. The runner
warns about that. It never holds a claim or a start, and it never changes dependencies, status or touches.

- **The map.** For each project clone the runner keeps a map of which repo file imports which, read from the git tree
  at `origin/main` (else `origin/HEAD`), never the working tree, with no model and no network. It knows relative TS/JS
  imports (`import`, `export … from`, `require`, `import()`), Python `import` and `from … import` (absolute and
  relative), Rust `mod x;` and `use crate::`/`self::`/`super::` paths, and Swift `import <Target>` (also `public import`,
  `package import` and the other access levels) of a SwiftPM target declared in the repo. An import that does not name
  a file in the tree is dropped; package names are never followed.
- **When it is built.** Every look checks each clone's head in the background and rebuilds a map that is behind, one
  repo at a time, once per new head. A build reads at most 20,000 source files and 64 MB, skips files over 512 KB and
  stops after 60 s; past a file or byte limit the map is marked truncated. A failed build logs one line and the last map
  stays in use, marked stale. Maps live in `~/.dasks/runner/codemap/`; delete them any time and they are built again.
- **The warning.** The board's answer to the runner's claim lists the other cards being worked in the same repo with
  their touches (`beside`). When a file in this card's touches and a file in another's are joined by one import, in
  either direction, the runner logs

  ```
  warning: <card> is one import from <other>: <a> imports <b>[, +<n> more] (map <sha7>[, stale]), not held
  ```

  and writes one note on the card. Only file entries count: a directory or glob entry never makes this warning (it
  already locks by overlap), and a file the card creates is not in the map yet. A repo with no map gives no warnings.

## Live window

While a build, review or fix runs, the card's panel on the board shows what the agent is doing now and what it has
changed so far. Every 15 s the runner reads the new lines of the phase's log (a Claude tool call or text, a Codex output
line) and the worktree's changes since the run started (committed or not; untracked files are listed without content),
and posts them to `POST /api/tasks/<card>/live` with its agent token. When the phase ends it posts the last state once
more, marked ended, and the panel keeps showing it. Each update carries an increasing `seq`; the board ignores one that
arrives after a newer one, so a slow update of an earlier phase never replaces a later state.

<img alt="A card panel's live window: the newest steps, then the changed files and their diff" src="assets/live-window.jpg" width="480">

- **Secrets are redacted on both sides.** The runner redacts every step and the diff before it sends them, and the
  board does it again before it keeps them, secret command-line flags included (`-a`, `-p<pw>`, `--password`, `--token`,
  `-u user:pass`, …). A file whose name says env, key, secret, token, password or credential, a credential file
  (`.pgpass`, `.netrc`, `.git-credentials`, kubeconfig, `.docker/config.json`, keys and certificates, …), a config
  format (`.yaml`, `.toml`, `.ini`, `.plist`, …), and a new or renamed file of `KEY=value` lines show only their header
  line, never their content. A rename is judged by both names. Redaction works by known patterns, so a secret in an
  unusual shape can still show: treat the live window like any build log.
- **Bounded.** The board keeps the newest 40 steps of 240 characters, 30 files and 16 KB of diff per card, for at most
  64 cards, in memory only: nothing goes to `data/`, nothing is committed, and a board restart empties it.
- **Never in the way.** One post at a time, each waited for at most 5 s, and the end of a phase waits at most 5 s for
  the last one. A board error is skipped, a board without the route turns it off for that phase, and no decision
  depends on it. `DASKS_RUNNER_LIVE_MS` sets the interval; `0` turns it off.

## Turn it on

1. Give each project the checkout its cards build in (a git repo with a GitHub remote, `gh auth login` done), in
   `~/.dasks/data/config.json`:

   ```json
   "projects": [{ "id": "web", "name": "Website", "repo": "~/code/website" }]
   ```

2. Install the LaunchAgent and enable it:

   ```bash
   ./install.sh --with-runner
   ```

3. Watch it:

   ```bash
   dask runner status
   tail -f ~/.dasks/runs/runner.log
   ```

Try one look by hand first: `bin/dasks-runner --once`.

## Settings

`runner` in `config.json`, all optional:

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | off until you turn it on |
| `max_parallel` | `1` | cards built at the same time |
| `daily_cap` | `10` | cards started per local day (rate-limited starts are taken back) |
| `poll_minutes` | `10` | minutes between looks |
| `model` | `""` | Claude model for builds, fixes and Claude reviews (`--model`); empty = the `claude` CLI's default |
| `timeout_min` / `idle_min` / `max_min` | `180` / `150` / `720` | card limits, see above |
| `backoff_min` | `60` | wait after a usage or rate limit |
| `pr_limit` | `10` | a repo with more open PRs than this starts no new card; `0` turns it off |
| `nudge` | `true` | one "continue" to a Claude build that exited without a RESULT line |
| `spec` | `true` | when a look starts no ready card, free slots write specs for cards without a ready one ([specs.md](specs.md)) |
| `rethinks` | `3` | rethink cards one line of cards gets at the review limit; `0` turns them off (below) |
| `machine` | stored machine name | the runner's name on the board: `runner@<machine>` |
| `update` | on a joined Mac, off on the board's | between cards, update the kit checkout from its remote (below) |

On a Mac that joined a fleet these settings, and `projects` with this Mac's checkouts, live in `~/.dasks/runner.json`
([fleet.md](fleet.md)).

## Staying current

With `update` on (the default on a Mac that joined a fleet), the runner looks at the kit checkout between cards, never
while one runs: it fetches the checkout's remote and, when the remote's default branch moved, fast-forwards, runs
`npm ci --omit=dev` if `package-lock.json` changed, and restarts (launchd starts the new code; a runner started by hand
starts a copy of itself). It does not update, and says why in its log, in `dask runner status` and in its heartbeat
(`dasks fleet`, the Fleet page), when:

- the checkout has local changes, is on another branch, or has commits the remote does not (it never resets, stashes or
  forces anything of yours);
- the new kit needs a board schema newer than the board's (`/api/health` `schema.version`): update the board first;
- the fetch fails, or the kit folder is not a git clone;
- this Mac's board keeps its data in the SQLite store and the checked copy of the db taken right before the kit moves
  fails its integrity check ([storage.md](storage.md) "Copies before a risky step"; only when `update` was turned on
  on the board's own Mac).

The new dependencies are installed in a staging folder beside the kit first; only when that `npm ci` succeeds does the
checkout move and its `node_modules` get swapped, so a failed install (offline, say) leaves the runner as it was. The heartbeat carries the kit commit, so
`dasks fleet` marks a Mac whose kit is older than the board's as BEHIND. On the board's own Mac the board and the runner
share the kit, so `update` is off there: upgrade it as in [upgrade.md](upgrade.md).

## Stop it

```bash
launchctl bootout gui/$(id -u)/dev.dasks.runner
```

Running agents are stopped and their cards given back. Or set `runner.enabled` to `false`: it finishes the current card,
then idles. `./uninstall.sh` stops the runner and waits for its cards to be handed back before it stops the board.

## Read this first

`claude -p --permission-mode auto` and `codex exec --full-auto` run commands in the card's worktree with nobody
watching, using your account, your git and `gh` logins and your network. Turn the runner on only for repos and cards
you would let an agent work on alone.
