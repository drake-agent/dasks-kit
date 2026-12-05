# How to Author Cards and Specs

Follow these steps to create well-scoped cards, draft and review specs across models, build one version at a time, and run cross-model PR reviews.

## 1. Create a Card

1. Add a card with clear `touches:` paths and a `criterion:` link to its milestone:

   ```bash
   dasks new web "Add a contact form" \
     --milestone web.m-v1 \
     --lane claude \
     --body $'touches: src/contact/, public/contact.html\ncriterion: 1\n\n## Done criteria\n- Submitting the form sends a test email\n- Empty submissions return a validation error'
   ```

   - `touches:` lists paths the card changes. Two cards with overlapping `touches:` never build simultaneously in the same repo.
   - `criterion:` links a build card (`kind: impl`) to its milestone's numbered `done_criteria`.
   - For urgent bugs, pass `--kind bug`. Bug fixes run before regular cards.
   - If the default branch CI is red, file a `--kind bug` card whose title starts with `main is red:`. The runner prioritizes it ahead of every other card and bypasses `pr_limit`.

2. If the card needs API keys, attach secret labels (never values):

   ```bash
   dasks update web.t-contact-form --secrets mail-api-key
   ```

See [docs/cards.md](../cards.md) for all card fields, notes archiving, project profiles, ideas, and lessons.

## 2. Draft and Adversarially Review a Spec

The card runner builds only cards whose `spec_state` is `ready`. A spec becomes `ready` only after a reviewer from a **different model family** passes the current version.

> [!IMPORTANT]
> Never build a card whose Acceptance tests or Oracle section you wrote. Do not claim a card before running `dask spec`.

### Option A: Let the runner draft specs automatically

Keep `runner.spec: true` (the default) in `~/.dasks/data/config.json`. Whenever a poll starts no ready build card, free runner slots draft and adversarially review specs for open cards in lanes `claude` and `codex`.

### Option B: Run `dask spec` from your session

1. Draft with your current tool and review with the other model family:

   ```bash
   dask spec web.t-contact-form
   ```

2. Or write a spec file following [`skills/spec-writer/SKILL.md`](../../skills/spec-writer/SKILL.md), then store and review it:

   ```bash
   dask spec web.t-contact-form --file /tmp/spec.md
   ```

3. Verify every required contract header before storing:
   - `impl:` and `review:` must belong to different known model families (for example, `impl: claude` and `review: codex`).
   - `done_when:` states a single checkable outcome (at most 200 characters).
   - `done_at:` is `pr` (done at merge) or `live` (done only after verifying the running system).
   - `pass_checks:` lists 3 to 5 commands that can fail.
   - Keep the first spec version under **1,500 words** (later revisions under **1,600 words**).

4. Score every open question with `- [Q] often=<1-10> bad=<1-10> kind=<type>`:
   - `security`, `data-loss`, and `approval` questions always block until you answer.
   - Any other question with `often × bad >= 30` blocks.
   - Plain `what`, `where`, or `done` questions under `30` do not block; the builder decides.

5. Check exit status:
   - Exit `0`: the spec is `ready`.
   - Exit `3`: the spec stayed `draft` after two full review passes and one narrow pass; read the card note for the open findings.

See [docs/specs.md](../specs.md) for the complete spec lifecycle and contract rules.

## 3. Verify a `done_at: live` Card After Merge

When a card with `done_at: live` merges, it moves to `review` on lane `live-check` instead of `done`.

1. Verify `done_when` on the deployed service, installed app, or running job.
2. Record the verification evidence with the deployed commit SHA:

   ```bash
   dask verify web.t-contact-form \
     --evidence "Sent test form on staging and received email" \
     --commit 1a2b3c4
   ```

## 4. Build One Version (Milestone) at a Time

1. Set `version_target` on a goal to focus the runner on one milestone:

   ```bash
   curl -fsS -X POST http://127.0.0.1:4747/api/nodes/web \
     -H "Authorization: Bearer $DASKS_TOKEN" \
     -H "Content-Type: application/json" \
     -d '{"version_target":"web.m-v1"}'
   ```

   - New cards created without a milestone route to `web.m-v1`.
   - The runner starts only `web.m-v1` cards (plus `p0` cards) for that project.

2. If a release-switch card can close only after judging the version, add `launch_gate: web.m-v1` to its body so it does not hold back version readiness.

3. Check version progress:

   ```bash
   curl -fsS http://127.0.0.1:4747/api/versions
   ```

   When every counted card in the target milestone is done, the board creates a single `Judge version web.m-v1` gate card for you.

See [docs/versions.md](../versions.md) for full details.

## 5. Run and Record a Cross-Model PR Review

For PRs built in an interactive session (`dask begin` and `dask submit`), run a review from the **other model family** following [`skills/review-loop/SKILL.md`](../../skills/review-loop/SKILL.md).

1. From the reviewing model's session, inspect the card (`dask card <card>`), the PR diff, and `.dask/logs/<card>/`.
2. Write numbered findings (`R1`, `R2`, …) with `VERDICT: clean` or `VERDICT: changes` into `review.md`.
   - A finding blocks only if it has a `repro:` line right below it or a `[security]`, `[data-loss]`, `[approval]`, or `[money]` tag.
   - Non-blocking findings go under `## Follow-ups` in the PR body.
3. Record the review pass against the exact 40-character PR head SHA:

   ```bash
   dask review-record web.t-contact-form \
     --head <40-char-sha> \
     --impl claude \
     --reviewer "codex" \
     --verdict clean \
     --answer-file review.md
   ```

4. Respect the **2-pass limit**:
   - Pass 1 reviews the full change.
   - Pass 2 checks only pass-1 fixes and regressions.
   - If the PR is still not clean after pass 2, leave it as a draft and block the card back to spec with `dask block web.t-contact-form --note "<open findings>"`.

## 6. Maintain Project Profiles and Lessons

- **Inspect or update a project profile** (what works today and what is missing):

  ```bash
  dasks profile web
  dasks profile set web profile.json
  ```

- **Propose a lesson** for future cards on a project (you confirm proposals on the project page):

  ```bash
  dask lesson add web "Run npm run typecheck before opening a PR" --task web.t-contact-form
  ```

## Related Docs

- [Cards Reference](../cards.md)
- [Specs Reference](../specs.md)
- [Versions Reference](../versions.md)
- [`skills/dasks/SKILL.md`](../../skills/dasks/SKILL.md)
- [`skills/spec-writer/SKILL.md`](../../skills/spec-writer/SKILL.md)
- [`skills/review-loop/SKILL.md`](../../skills/review-loop/SKILL.md)
