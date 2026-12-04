# HTTP API

The board serves JSON on `http://127.0.0.1:<port>` (default 4747), and on `server.listen` for a fleet, where every
request needs a machine token or the board login ([fleet.md](fleet.md)). Writes name their writer in `X-Dasks-Actor` and
carry `Authorization: Bearer <token>` (see [auth.md](auth.md)). The MCP server and the CLIs are thin clients of this API.
With `DASKS_MCP_READONLY=1` the MCP server lists and runs only its read tools (those marked `readOnlyHint`).

## Reads

| Route | What |
|---|---|
| `GET /api/health` | 200 `{ok: true, ready: true, …}` when every part works; 503 with `ok`/`ready` false and the failing part (`spec_index`, `journal`, `schema`, `files`) otherwise. `warnings` lists problems that do not stop the board (a failing backup) |
| `GET /api/` | the agent-facing routes, one line each: `{docs, routes: [{method, path, what}]}` |
| `GET /api/board` | goals, milestones, cards and links in one reply; `milestones` is the milestones view below, per goal |
| `GET /api/milestones` | every milestone with its progress (the roll-up's `pct`, `done`, `total`, `late`), `open` cards, its done criteria (each with `ok`, `problem`, `state` and the `cards` that name it) and `criteria_warnings`; `?goal=a,b` narrows it ([cards.md](cards.md#milestones)) |
| `GET /api/tasks` | every card in full; `?status=open\|all`, `fields=a,b`, `limit=` and `cursor=` page and slim it; `goal`, `milestone`, `lane`, `kind`, `owner` and `project` filter it (comma lists); replies of 1 KB or more are gzipped for clients that accept it, with an `ETag` |
| `GET /api/tasks/<id>` | one card with its activity, outcomes, handoff and lessons (`?log=0` leaves out the activity). A 404 carries `close` (ids that look alike) and a `hint`; a 400 for a malformed id carries `expected` |
| `GET /api/tasks/<id>/spec` | the current spec (`?version=N` an older one) |
| `GET /api/ready` | cards ready to build: open, unclaimed, deps done, spec ready (`?all=1`, `?goal=a,b`); your pushes first, then bug fixes (kind `bug`); a card whose goal has a version target also carries `version_target` |
| `GET /api/start` | one-call agent start: rules, unread messages, your cards, ready cards, cards in review, as text lines. It marks the messages read once the reply is sent in full; never for `?peek=1` or `HEAD`, and under auth `enforce` only when the caller's token proves its name |
| `GET /api/stuck` | stuck cards and why |
| `GET /api/status`, `/api/status/<app>` | where each project stands, or one project; `?format=text` for plain text ([below](#project-status)) |
| `GET /api/versions` | each goal with a `version_target`: `milestone`, `total`, `done`, `open`, `ready`, `gate_card` ([versions.md](versions.md)) |
| `GET /api/tasks/<id>/messages` | card messages (`/messages/wait` long-polls, `/participants` lists who is on the card) |
| `GET /api/merge-ok?card=&sha=` | `{ok: true}` only when you approved a merge of that card at exactly that head; 410 in hands-off mode ([captain.md](captain.md#hands-off-mode)) |
| `GET /api/views`, `/api/ideas`, `/api/lessons` | project pages, ideas for later, lessons |
| `GET /api/tasks/<id>/review-runs` | the recorded cross-model reviews of the card, one row per pass |
| `GET /api/tasks/<id>/live` | the card's live window: the running agent's newest `steps`, changed `files`, `diff`, `phase`, `ended` ([runner.md](runner.md#live-window)); empty (`run_id: null`) when nothing was sent |
| `GET /api/fleet`, `/api/whoami` | runners' heartbeats; who your token says you are ([fleet.md](fleet.md)) |
| `GET /api/captain`, `/api/captain/chat?since=N` | the captain lease, harness chain and merge settings; the captain chat ([captain.md](captain.md)) |
| `GET /api/backup` | the data backup: remote, branch, last good push, failures in a row, `state` (`off`, `never`, `ok`, `failing`) ([upgrade.md](upgrade.md#backup-and-restore)) |
| `GET /api/review-triage` | cards in review with a PR, in buckets `ready`, `fix`, `ci`, `review`, `stale` (see below) |
| `GET /api/summary` | the latest daily summary (`summary: null` before the first) and `at`, the time it is written |

## Writes

| Route | What |
|---|---|
| `POST /api/tasks` | create a card (`goal`, `title`, `milestone`, optional `id`, `body`, `lane`, `priority`, …) → 201 |
| `POST /api/tasks/<id>` | update fields, add a `note`, set `now`; the context fields `what`/`why`/`do`/`rec`/`after`; `sweep: true` marks a board-tidying write (it never parks a card on the user); `job_end: <run_id>` is a job runner's close of that run (if the run's outcome already moved the card, the status is kept; a close for an older run never moves it); `touches_actual` / `touches_sha`, the PR's real files ([cards.md](cards.md#touches)) |
| `POST /api/tasks/<id>/claim` | take the card (`who`, `force`, `exclusive_touches`); the reply carries `run_id` and `attempt`, and with `exclusive_touches` also `beside`: the other claimed doing cards in the same repo with their touches |
| `POST /api/tasks/<id>/release` | give it back (`run_id`: only while the card is still on that run, else 409) |
| `POST /api/tasks/<id>/finish` | `result`, `status` (`done`, `review`, `blocked-on-user`), `pr`, `pr_summary` |
| `POST /api/tasks/<id>/outcome` | a run's outcome (`state`, `note`, `evidence`, `job`, `run_id`, `attempt`); a failed one counts toward the retry cap |
| `PUT /api/tasks/<id>/spec` | store the next spec version (`text`, `expected_spec_version`) |
| `POST /api/tasks/<id>/spec/review\|block\|unblock` | review the spec text, block it for Spec, lift a block |
| `POST /api/tasks/<id>/messages` | send a card message |
| `POST /api/tasks/<id>/review-runs` | record one cross-model review pass, 1 or 2 (`pass`, `head`, `reviewer`, `impl`, `verdict`, `open`, `answer`, …); the board adds the sender's family and the card's builders |
| `POST /api/tasks/<id>/live` | the runner's live window update (`run_id`, `seq`, `phase`, `steps`, `files`, `diff`, `ended`); redacted and capped, kept in memory only; an update whose `seq` is not newer than the stored one arrived late and is ignored (`stale: true`); SSE `event: live` tells open pages |
| `POST /api/nodes/<id>` | edit a goal, milestone or the north star (`title`, `title_ko`, `title_en`, `why`, …); a goal also takes `profile` ([cards.md](cards.md#project-profile)) and `version_target`, a milestone of that goal or empty ([versions.md](versions.md)); a milestone edit answers `criteria_warnings` when its done criteria are not checkable ([cards.md](cards.md#milestones)) |
| `POST /api/nodes/<goal>/milestones` | add a milestone `{id, title, done_criteria, status?, due?, title_ko?, title_en?}` (status defaults to `planned`) → 201 `{id, criteria_warnings}`; 409 if the id exists or the goal file cannot be extended safely |
| `POST /api/nodes` | add a project: a goal `{id, title, why?, owner?, repo?, title_ko?, title_en?, milestone: {id, title, done_criteria, …}}` with its first milestone (status defaults to `active`) → 201 `{id, criteria_warnings}`; 409 if the goal exists |
| `POST /api/fleet/heartbeat` | a runner's heartbeat |
| `POST /api/backup/now` | push the data repo to `backup.remote` now; 200 with the status, 502 when the push failed, 409 when no remote is set |
| `POST /api/captain/lease`, `/lease/release`, `/lease/check` | take, renew, release or check the captain lease (409 with the holder) |
| `POST /api/captain/chat` | `{text}` from the logged-in human, or `{text, lease_id}` from the lease holder |

Optimistic locking: most writes take `expected_version` and answer 409 when the card moved on. Refusals carry
`{error, rule?, reasons?}`.

A filter that names a goal the board does not have (`GET /api/tasks?goal=`, `GET /api/milestones?goal=`) is a 400 that
lists the `goals`, not an empty list. Adding a milestone or a project works the same on the git store and the sqlite store:
the server writes the goal file only when reading it back gives the old milestones, unchanged, plus the new one, and a
goal file changed meanwhile is refused with 409, never overwritten.

## Review triage

`GET /api/review-triage` (the board page More → Review) puts every card in review that has a GitHub PR into one bucket,
in the order to clear them (a card an open rethink card replaces is left out: [runner.md](runner.md#rethink-at-the-review-limit));
the first rule that matches wins:

| Bucket | Rule |
|---|---|
| `ready` | CI green (or the PR has no checks) and a clean review recorded for the PR's head; or the PR is merged (close the card) |
| `fix` | CI red, open findings in the review of the head, or the PR was closed without a merge |
| `stale` | nothing moved for `review.stale_days` (default 3): the card, the PR and its reviews |
| `ci` | checks still running, or the PR's status is not known yet |
| `review` | no review recorded for the PR's head (`dask review-record`, or the runner's own) |

The page shows them as ready, fix, CI, review, stale. Inside a bucket: priority, then the longest wait. PR status is read
by the board with `gh pr view` (at most 4 at a time, 20 s each, 60 per sweep; a PR read in the last 5 minutes is not read
again) and kept in `run/pr-status.json`; the browser never calls GitHub. Without `gh` every PR stays in `ci` as unknown.
The page is read-only.

## Project status

`GET /api/status/<app>` answers where one project stands, read-only:

- `counts`: cards per status (`todo`, `doing`, `review`, `blocked-on-user`, `done`, `cancelled`) and `open` (not done or
  cancelled);
- `in_progress`: cards in `doing`, then `review`, with who holds the claim, the now line and how many hours since the work
  started or was claimed (doing) or last moved (review);
- `blocked`: cards that cannot move, with the `reason` from `/api/stuck` and `on`, who or what they wait on: a person for a
  card blocked on the user (`next_owner`, else `user`, and `ask`, the first line of `needs_user`), the card ids for an open,
  missing, circular or cancelled (`dep-cancelled`) dependency, the claim holder (else the owner) for a card in doing or
  review too long. Cards waiting on a person come first. A todo card nobody started is not blocked (`/api/stuck` lists it
  as `ready-idle`), nor is one whose missing dependencies are old enough for `/api/ready` to ignore;
- `recent_done`: cards that moved to done in the last 7 days, newest first, by the time in their activity log;
- `version`: the `version_target` milestone's `done`, `total`, `pct`, `ready` and `gate_card` ([versions.md](versions.md)),
  or `null` when version mode is off for the project.

Lists are capped (`in_progress` 10, `blocked` 10, `recent_done` 5); `*_rest` says how many were left out. `GET /api/status`
gives one row per project with the same counts. `?format=text` returns the same answer as short plain text, which is what
MCP `project_status` and `dasks status [app]` show (`dasks status --json` and `json: true` give the data). An unknown project
is a 404 that lists the project ids.

## Daily summary

Once a day at `summary.at` (config, `HH:MM`, default `08:30`, this Mac's time zone; a board that was off then writes it
within a minute of starting) the board writes a summary to `run/summary.json`: cards finished since the previous summary, cards
waiting on you (open decisions, approvals asked in `needs_user`, cards blocked on you), quiet machines and cards with no
news, failed runs and board warnings, and any steps an unattended run skipped for you (`skipped`, the section is left out
when there are none). It is shown at the top of the board until you press Got it (per browser), and read
with `GET /api/summary`, MCP `get_summary` and `dasks summary`. It is never sent anywhere. Its text starts with the active
milestones: cards done of total, criteria met, open cards, and a `!` flag for a late milestone, criteria that are not
checkable, or build cards that name no criterion (`milestones`, the same lines).

A skipped step is any card note in the form `HUMAN-STEP: <step> -- <why>` ([runner.md](runner.md#what-one-run-does)). It stays
on the list every day while its card is open. When the card is done the step closes: it is listed once more only if it was
noted since the last summary, so you still see it. A cancelled card lists none, and the same step noted twice on a card is
one entry.
