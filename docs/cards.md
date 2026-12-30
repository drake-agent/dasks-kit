# Cards

A card is one Markdown file with YAML front matter in the board's data repo: `data/tasks/<project>/t-<slug>.md`, id
`<project>.t-<slug>`. Every write is a git commit by the server; the activity log sits next to it in `data/activity/`.

Statuses: `todo` → `doing` → `review` or `blocked-on-user` → `done` (or `cancelled`). A claim moves a card to `doing` and
names its holder; a release gives it back.

## Release

A release (the release route, or the board releasing a quiet runner's card: [fleet.md](fleet.md)) of a `doing` card
sends it back to `todo`, the ready pool, where the next run resumes the saved work. One exception: when the card's `pr`
is a GitHub PR that is open and not a draft, the card goes to `review` with its PR, where the PR is already waiting. A
draft, a closed or merged PR, or a PR the board cannot read (no `gh`, an error, a timeout) sends the card to `todo` as
before. A link to a PR sub page (`/pull/12/files`, `/commits`) counts as the card's PR everywhere the board reads it; PR
number 0 does not.

## Notes

New notes go at the end of the card's `## Notes` section (one section, also on a card whose body has CRLF line endings).
When a write would push the card past its size limit, the oldest notes move to the notes archive
(`data/notes/<project>/t-<slug>.md`) and the card keeps a `(N older notes: …)` line. The newest 3 notes always stay, and
so do a `launch_gate` note and the newest claim lock line (`claim: #<job> open|closed`): both are read from the card.

## Versions

A project can build one milestone at a time: set `version_target` on its goal and the runner starts only that milestone's
cards. `launch_gate: <milestone>` and `version_gate: <milestone>` lines mark cards that stay out of the version's count.
See [versions.md](versions.md).

## Milestones

Each goal has milestones, and each milestone a list of `done_criteria`: one checkable sentence each, saying what is true
when the milestone is done and how it is checked ("Login survives an app restart (e2e login-persist passes)"). A line
that is empty, a placeholder (`TBD`), only a link or a path, a wish with nothing to check ("is better", "improve UX"), or
too short (under 12 characters or 3 words) is weak.

- By default (config `"milestones": {"criteria": "warn"}`) weak criteria are a warning, never a refusal: the Home
  milestones list and the milestone panel show a red "Criteria not checkable" flag, and `GET /api/milestones` and the
  reply of a milestone write carry `criteria_warnings`.
- `"criteria": "enforce"` refuses (400, `rule: milestone-criteria`) a milestone that is added, turns `active`, or has its
  criteria edited while not done, when its criteria are not checkable. Renaming an old milestone or marking it done
  still works.
- A build card (kind `impl`) names the criterion it serves with a body line `criterion: 2` (or `criteria: 1, 3`). The
  milestones view links each criterion to its cards (`met` when they are all done) and lists open build cards that name
  none (`unlinked`); creating such a card answers with a warning. A card whose body has a `fix:` line needs none.

Add milestones and projects with `POST /api/nodes/<goal>/milestones` and `POST /api/nodes` ([api.md](api.md#writes)),
MCP `add_milestone`, or `dasks milestone add` / `dasks project add`. `dasks milestones` and MCP `list_milestones` show the
progress.

## Project field

A card may name the small project it belongs to inside its goal: `project`, one line of 1-60 characters (spaces are
folded, `""` clears it). It is set on create and update, filtered with `GET /api/tasks?project=…` (MCP `list_tasks`,
`dasks tasks --project`), listed in `fields=slim`, and shown in the card panel.

## Context block

Moving a card to `review` or `blocked-on-user` needs a short context, so you can act without opening anything else.
It is stored as the first section of the body:

```markdown
## Context
What: A draft PR for this card is open: Add a contact form
Why: Claude built it; the review is clean
Do: Read the PR and its checks; merge it or ask for changes
Recommend: Merge when CI is green
After: Mark the card done
PR summary: Adds /contact with a form that sends mail.
```

Clients send the fields `what`, `why`, `do`, `rec`, `after` (and `pr_summary` with a PR); any language works.
`needs_user` (the question on a blocked-on-user card) must be one yes/no question that says what approving does.

## Spec review

A card's spec is versioned text next to it (`GET/PUT /api/tasks/<id>/spec`). Its `spec_state` decides whether it is
ready to build:

| State | Meaning |
|---|---|
| `none` | no spec yet: the board body is the card |
| `draft` | a spec exists, not reviewed |
| `ready` | the current version passed a text review by a different model family than its writer |
| `blocked` | someone blocked it for Spec (`dask block`); the user lifts it, or someone who wrote a newer spec version and never claimed the card |

`dask ready` and the runner pick only `ready` cards. Families come from actor names (`claude*` → anthropic, `codex*` and
`gpt*` → openai); `config.json` `families` maps other actors to any family name. An actor no rule maps has no family and
cannot pass a spec review. Whoever wrote the current Acceptance tests or Oracle section cannot claim the card.
A spec's `impl:` and `review:` header lines name the models that build and review the card (`impl: claude`,
`review: codex`; config `families` names other models the same way); the board refuses a spec whose two lines are of
the same family or of no known family.
Writing specs (the runner's spec pass, `dask spec`), the often × bad rule and the finish line (`done_when`,
`done_at`, the `live-check` lane): [specs.md](specs.md).

## touches

The first `touches:` line above the first `##` heading lists the paths a card changes:

```markdown
touches: src/contact/, public/contact.html
```

Two cards with overlapping touches are never built at the same time in the same repo. `.` or `**` means the whole repo;
no line means the card overlaps nothing.

The line is a guess made before the work. Once the runner has opened the card's PR, it stores the files the PR head
really changes on the task: `touches_actual` (`a, b`, renames by both names) and `touches_sha` (the head commit it read).
While the card is worked again (`doing`), the board's claim check holds those files instead of the `touches:` line. The
line itself is never rewritten.

- Any task write may set both: `touches_actual` as `a, b` or a list of paths, `touches_sha` as 40 hex or empty.
  An empty list clears both, so does a new `pr` link. A write of only these two keeps `updated`.
- Each stored path is a real file name, never a pattern: `app/[id]/page.tsx` holds that one file, not all of `app/`.
- The list is capped at 3000 characters. A longer one is shortened to folder entries (`src/lib/`, holding the whole
  folder), deepest level first; root files stay. If even the top-level folders do not fit, nothing is stored and the
  `touches:` line holds. The list never counts toward the card's size limit.
- The runner reads the list with `gh` (GitHub PRs only). If GitHub does not answer, the head moves while it is read, or
  fewer files come back than the PR has, nothing is stored and the run goes on.

## Check items

A card's `## Done criteria` list (or its spec's `pass_checks:`) becomes check items an agent reports one by one
(MCP `report_item`, `get_items`). Reports never change the card's status.

## Card messages

Short notes between the agents on one card (`dask msg`, `dask inbox`, `dask wait`, MCP `card_msg` / `card_inbox` /
`card_wait`), at most 2 KB, no secrets. They are information only: never an approval, a status change or an
instruction from you.

## Alarms

An agent holding a card can ask the board to wake it later instead of waiting in its own turn: `dask alarm <card>
--in 10m "check CI, merge if green"` (or `--at <ISO time>`, MCP `card_alarm`). Only the holder sets one, 1 minute to
24 hours ahead, at most 3 pending per card, and the prompt (at most 2,000 bytes) may hold no secret. When it rings the
board posts the prompt to the holder as a card message (`alarm <id>: <prompt>`) and renews the claim. While an alarm is
pending, and for `alarms.grace_minutes` (default 15) after its time, the holder's claim does not go stale, and
`/api/claims/dead` leaves the card out. An alarm whose card closed or changed holder is dropped with a note. A
decision you make on the card (approve, reject, an answer to its question) rings the holder's pending alarms at once,
without writing the card. The card panel shows the next pending alarm. The runner parks a build that waits on an
alarm and resumes it when it rings ([runner.md](runner.md#waiting-on-a-card-alarm)).

## Stage

`stage` says where a card's work stands: `claimed`, `building`, `pr-open`, `reviewing`, `waiting-ci`, `merging`,
`merged`. A claim sets `claimed`; the holder moves the work stages (`dask stage <card> <stage>`, the runner does it for
its builds); anyone may say `merged`. The board sets `pr-open` when a card moves to review with a PR, and on any move to
done sets `merged` when it saw the PR merged, else clears the stage; todo and cancelled clear it. `stage_at` and
`stage_by` are stamped by the board and move only when the stage changes. `dask alive <card>` (`POST
/api/tasks/<id>/alive`) is the holder's beat: the claim stays fresh and the stage time does not move, so a session alive
but stuck still shows. A claimed doing or review card in one stage longer than `stage.stall_min` (default 60 minutes)
carries `stage_stall_min`, shown amber in the card panel with the holder's last sign of life.

## Now line

One line, at most 120 characters, saying what the agent on a card is doing right now (`dask now <card> "<line>"`).
Moving the card to done clears it.

## Handoff

A card's `summary` (at most 5 lines) is what the last agent leaves for the next one. The write that carries it also stores
what the card stood on at that moment, in `data/handoffs/<project>/t-<slug>.json`: the card version, the commit, the latest
review pass and the latest human decision. A single-card read (`GET /api/tasks/<id>`, MCP `get_task`, `dasks show`,
`dask status`, the card panel) compares that with the card now.

`work_summary` says whether the summary still holds. Its `state` is `current`, `partial` (some evidence is missing or
cannot be linked), `stale` or `missing`, and commit, review and decision each have a status:

| Status | Meaning |
|---|---|
| `current` | the summary was written with this in view, and it still holds |
| `stale` | something newer exists: another commit, a later review pass or decision, or a card that changed after its approval |
| `absent` | the card has none |
| `unlinked` | it exists, but nothing proves the summary was written after it (cards from before this was recorded) |
| `unverified` | the decision ledger does not verify or was deleted, or an answer has no signed entry; it is never shown as an approval |

A note, edit or status move after the summary makes it stale too; renames, translations, the now line and picking the card
up do not. `covered_version` is `null` when it is unknown; `0` is a real version.

`handoff_delta` says what changed since the last agent (or, right after a handoff, what that agent did), what blocks the
card, which questions are unanswered, and who is next with the reason. A claim hands nothing off, so whoever worked on the
card before it is still the last agent. Blockers are open dependencies, a blocked spec, the retry cap, open review findings,
failed check items, a failed last run, and every failed CI check of the evidence bundle by name (`evidence_failed`). A
decision carries its `id`, so two answers of one person at one version can be told apart. A card in review points back to
the builder when findings are open, a check failed, or a human rejected/retried it, and otherwise waits for review (merge
eligibility stays owned by the board's merge gates). Reviews and evidence belong to the PR linked when they were recorded,
or to the first one linked after them: replacing or unlinking that PR sets them aside, whichever write did it. Linking it
again brings its stored reviews back, and its evidence only while the card still has it: a card keeps just its latest
evidence bundle. One GitHub PR counts as the same under any letter case or sub page. The board logs a card's PR
links, and the latest commits each PR was at, in `data/pr-links/<project>/t-<slug>.json`. For what that log does not hold
(reviews and evidence from before it, and a `pr` or `touches_sha` changed by committing the card file yourself) it reads the
card's own stored versions, once per such change, and the next write of the card adds what it found to the log. Where such a
change would matter even when it was undone since, it reads them once per commit of the board: for a card without a PR whose
reviews or evidence wait for one, and for a PR without a file list of its own or that checks or a review moved past it. So
does a write that changes the PR: the card may have linked the new one by hand before; and each write of a card without a PR
while commits wait for one, so that they still go to it after the board's history is squashed. A file-list commit belongs to the PR
it was listed for: a commit that changes `pr` and leaves `touches_sha` as it was says nothing about the new PR, which shows
the latest commit already known for it, or none. When those
cannot tell either, open findings and failed checks keep counting, but say nothing about which commit the PR is at. A
dependency your token may not read is `restricted`, whatever its state, and the `unblocked` entry that would tell it is
done is left out of the activity too. Both are information only: no gate reads them.

In the card panel, runs of routine agent steps (now lines, plain notes and edits, claims, renames) fold into one line that
opens to every entry. Anything from a person, and every question, answer, decision, blocker and failure, keeps its own line.

## Lessons

Agents propose lessons for the next card on a project (`dask lesson add`, MCP `add_lesson`); you confirm or retire them
on the project page. Confirmed lessons come with every card prompt on that project.

## Project profile

Milestone progress counts closed cards, so it cannot say what a project can do. Each project (goal) may keep a profile
next to its `why`: what works today and what is still missing, read from the project's latest code. It sits in the
goal file:

```yaml
why: The company website and its contact form
profile:
  as_of: 2026-11-03T10:12:00+09:00   # stamped by the board
  by: claude-code@laptop             # stamped by the board
  features:                          # what works today, up to 10
    - area: Contact
      text: The contact form sends a mail to the team
      ref: docs/contact.md              # optional: where to see it
  gaps:                              # what is missing, up to 10
    - text: No spam filter on the form
      must: true                     # needed for the current version
      why: bots fill the inbox       # optional
```

`area` is one line of at most 40 characters; `text`, `ref` and `why` one line of at most 200. A profile needs at least
one feature or gap. A write replaces the whole block, and `why` (and the titles) can change in the same commit; values
sent for `as_of` and `by` are ignored.

- CLI: `dasks profile <app>` prints it (`profile: null` when never written); `dasks profile set <app> <file|->` takes
  JSON `{profile: {features, gaps} | null, why?, title?, title_ko?, title_en?}`. `profile: null` removes it.
- MCP: `get_profile`, `set_profile`; `list_goals` shows `profile_as_of` for a project that has one.
- HTTP: `POST /api/nodes/<goal>` with `{profile, why?}` ([api.md](api.md)).
- `dasks check` reports a hand-edited profile that breaks these rules.
- The project page shows the why, "Works today" and "Missing" (must-haves first) after the stat cards, unless the
  page's view places a `profile` widget itself. A project without one shows no profile section.

## Ideas

"Ideas for later" per project (MCP `add_idea`, `promote_idea`): not cards yet; promoting one makes a card.

## Decisions

When a card needs you, it goes to `blocked-on-user` with a question. Today and `/asks` show these; you answer after
logging in. Answers are signed into a ledger in the data repo. A merge OK names one exact PR head: a new push needs a new
OK, and the merge gate checks exactly that.
