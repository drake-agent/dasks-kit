import path from 'node:path';
import { randomUUID } from 'node:crypto';
import YAML from 'yaml';
import { assertRetryAllowed } from './outcome-history.ts';
import { assertTransition } from './transitions.ts';
import { loadConfig, type IntakeConfig } from './config.ts';
import { addIdea, readIdeas, type Idea } from './idea-store.ts';
import { depsOf } from './ready.ts';
import { formatPush, parsePush } from './push.ts';
import { loadBoard, loadGoals, parseFrontmatter, taskFromParsed } from './load.ts';
import { isValidDate } from './check.ts';
import {
  ALL_STATUSES, goalIdsOf, isClosedStatus, normProject, isMilestoneId, isTaskId, MILESTONE_STATUSES, NORTHSTAR_ID,
  type Task, TASK_ALL_FIELDS, goalOf, SPEC_TASK_FIELDS,
} from './schema.ts';
import { assertClaimAllowed, currentSpec, historyAfterClaim, newClaimHistory } from './spec-facts.ts';
import { checkLine, doneLine, LIVE_CHECK_LANE } from './done-line.ts';
import { lintNow } from './now-line.ts';
import {
  type Activity, type Context, activityContent, activityRelPath, applyContext, contextErrors, contextExempt, holderOf,
  parseContext, readActivity,
} from './collab.ts';
import { holderSeenAt } from './lease.ts';
import { applyStage } from './stage.ts';
import { claimHeldByAlarm } from './alarm-store.ts';
import { assertRunCurrent } from './run-fence.ts';
import { cardPr, samePr } from './pr-status.ts';
import { cleanProfileInput } from './profile.ts';
import { summaryAnchorFile } from './card-handoff.ts';
import { gateCard, versionRows, versionStatus, versionTarget, type VersionStatus } from './version-mode.ts';
import * as boardFiles from './board-files.ts';
import { isHumanActor, isTeamMode } from './team.ts';
import { HttpError, isoLocal, oneLine, gate, withRepoLock, commitFiles, safeAbs } from './write-commit.ts';
import {
  taskRelPath, serializeTask, type TaskPatch, type UpdateOpts, isGoal, cleanTitle, titleWarnings, FIELD_CAPS, capField,
  I18N_ONLY, readTask, readTaskRaw, TOUCHES_FIELDS, sizeOf, validateOrThrow, compactNotes, strPatch, normDeps,
  TITLE_FIELDS, blockOf, blockText, withBlock, fitBlock, assertNoForgedUserNote, appendNote, titleSlug, slugify, str,
} from './task-fields.ts';
export {
  HttpError, isoLocal, sanitizeActor, breakIfOwner, pidAlive, gate, withRepoLock, clearStaleIndexLock, gitCommonDir,
  withDirLock, recoverJournal, corruptJournals, corruptJournalHelp, recoverRepo, GIT_TIMEOUT_MS, GIT_BOUND,
  gitTimeoutNamed, git, lastCommitted, committedSinceReload, isOwnEcho, journalPath, commitFiles, safeAbs, atomicWrite,
  fsyncDir,
} from './write-commit.ts';
export {
  taskRelPath, serializeTask, type TaskPatch, type UpdateOpts, boardIndex, isGoal, cleanTitle, TITLE_SOFT_MAX,
  titleWarnings, I18N_ONLY, readTask, notesArchiveRelPath, normSummary, normDeps, userNoteCount, appendNote, slugify,
} from './task-fields.ts';

export function updateTask(root: string, id: string, patch: TaskPatch, actor: string, opts: UpdateOpts = {}): Task {
  // Soft-check the titles as sent (strPatch folds line breaks in title_ko / title_en away).
  const titleWarns = titleWarnings(patch);
  const fields = strPatch(patch);
  if (opts.housekeeping && (!Object.keys(fields).length || Object.keys(fields).some((k) => !TITLE_FIELDS.includes(k)) || opts.claim || opts.body !== undefined || opts.context || opts.appendBlock))
    throw new HttpError(400, 'housekeeping takes only title, title_ko, title_en (and a note)');
  opts.warnings?.push(...titleWarns);
  return withRepoLock(root, () => {
    const { task: cur, raw: curRaw } = readTaskRaw(root, id);
    assertRunCurrent(cur, opts.run); // first: a fenced run writes nothing and renews no lease
    if (opts.specGate && (opts.claim?.op === 'claim' || fields.status === 'doing' && cur.status !== 'doing')) opts.specGate();
    if (fields.lane === 'failed-terminal' && cur.lane !== 'failed-terminal' && opts.outcome !== 'failed')
      throw new HttpError(409, 'only the retry cap moves a card to the failed-terminal lane', { rule: 'retry-cap' });
    // A capped card can still be closed: anyone may cancel it, and the user may mark it done. It leaves the terminal lane.
    // In gates: warn any actor may also mark it done, logged like other gate warnings.
    const warnDone = cur.lane === 'failed-terminal' && fields.status === 'done' && !isHumanActor(actor) && loadConfig(root).gates !== 'enforce';
    const closesCapped = cur.lane === 'failed-terminal' && !opts.claim && isClosedStatus(fields.status) && (fields.status === 'cancelled' || isHumanActor(actor) || warnDone);
    if (closesCapped) fields.lane = 'none';
    if (closesCapped && warnDone) gate(root, id, actor, opts.warnings, () => { throw new HttpError(409, `transition ${cur.status} -> done: retry cap reached (failed-terminal); only the user may close it as done`, { rule: 'transition', from: cur.status, to: 'done' }); });
    if (!opts.resetAttempts && !closesCapped && (opts.claim?.op === 'claim' || fields.status === 'doing' && cur.status !== 'doing' || cur.lane === 'failed-terminal' && (opts.claim || fields.status !== undefined && fields.status !== cur.status || fields.lane !== undefined && fields.lane !== cur.lane))) assertRetryAllowed(root, cur);
    const curVersion = Number(cur.version || 0);
    if (opts.expectedVersion !== undefined && opts.expectedVersion !== curVersion)
      throw new HttpError(409, `version conflict: task is at version ${curVersion}, you sent ${opts.expectedVersion}; re-read it and retry`, { current_version: curVersion, updated: cur.updated, status: cur.status });
    if (opts.ifStatus !== undefined) {
      const allowed = Array.isArray(opts.ifStatus) ? opts.ifStatus : [opts.ifStatus];
      if (!allowed.includes(cur.status)) throw new HttpError(409, `status is "${cur.status}", expected ${allowed.join('|')}`, { current_version: curVersion, status: cur.status });
    }
    // The finish line (src/lib/done-line.ts): a card whose spec says done_at: live closes only with a check line in its
    // result; without one it waits in review on the live-check lane. Leaving done-ready clears that lane.
    if (fields.status === 'done' && cur.status !== 'done') {
      const sp = currentSpec(root, id);
      const live = !!sp && doneLine(sp.text).done_at === 'live';
      if (live && !checkLine(fields.result ?? cur.result ?? '')) {
        fields.status = 'review'; fields.lane = LIVE_CHECK_LANE;
        // The card enters review here, so it gets the context block review needs (the writer's own fields win).
        const pr = fields.pr ?? cur.pr ?? '';
        if (pr && !(fields.pr_summary ?? cur.pr_summary ?? '').trim()) fields.pr_summary = `PR ${pr} merged; the end state still needs its check after the merge`;
        opts.context = {
          what: `Merged, but its spec says done_at: live: ${doneLine(sp!.text).done_when}`.slice(0, 400),
          why: 'A live card is done only after someone checks the end state where it is used, after the merge',
          do: 'Check the done_when line on the merged commit where it runs',
          rec: `Record the check: dask verify ${id} --evidence "<what you checked, where>" --commit <sha>`,
          after: 'The card moves to done with the check line as its result',
          ...(opts.context ?? {}),
        };
        opts.warnings?.push(`done_at: live: ${id} waits in review (lane ${LIVE_CHECK_LANE}) until someone checks the end state after the merge (dask verify ${id} --evidence "…" --commit <sha>)`);
      } else if (cur.lane === LIVE_CHECK_LANE && fields.lane === undefined) fields.lane = 'none';
    }
    // Clearing a list the card does not have changes nothing (no version bump).
    for (const k of TOUCHES_FIELDS) if (fields[k] === '' && !(cur as any)[k]) delete fields[k];
    // A new PR link drops the old PR's file list: it described another head.
    const otherPr = fields.pr !== undefined && !samePr(fields.pr, cur.pr);
    if (otherPr && fields.touches_actual === undefined && (cur.touches_actual || cur.touches_sha)) { fields.touches_actual = ''; fields.touches_sha = ''; }
    const next: Task = { ...cur, ...fields } as Task;
    const holder = holderOf(cur);
    // A claim lease: a claimed task with no update for staleHours (default 6) is up for grabs without force — its
    // session most likely died. The take-over is recorded as a warning and in the activity log.
    // Measured from the holder's own last sign of life (its claim, or its last write in the activity log), so other
    // actors' notes on the task do not keep a dead session's claim alive.
    const staleMs = (opts.staleHours ?? 6) * 3600_000;
    const holderSeen = holderSeenAt(cur, readActivity(root, id));
    // A pending card alarm of the holder holds the claim (src/lib/alarm-store.ts): it is waiting on purpose.
    const staleClaim = !!cur.claimed_by && (opts.now ?? new Date()).getTime() - holderSeen > staleMs && !claimHeldByAlarm(root, cur, (opts.now ?? new Date()).getTime());
    // finish / release by someone else while a live claim is held: refused unless forced (plain field updates by other
    // writers still land, with a warning).
    if (opts.holderOnly && cur.claimed_by && cur.claimed_by !== actor && !staleClaim && !opts.holderOnly.force)
      throw new HttpError(409, `task is claimed by ${cur.claimed_by} since ${cur.claimed_at}; pass force=true to ${opts.action ?? 'finish'} it anyway`, { claimed_by: cur.claimed_by, claimed_at: cur.claimed_at ?? '', current_version: curVersion, status: cur.status });
    let claimHistory: { rel: string; content: string } | null = null;
    let releasedToReview = false;
    // A write that starts the work without the claim route (status → doing) takes the card too: same rules, same history.
    if (!opts.claim && fields.status === 'doing' && cur.status !== 'doing') { assertClaimAllowed(root, cur, actor, actor); claimHistory = historyAfterClaim(root, cur, actor); }
    if (opts.claim?.op === 'claim') {
      const who = opts.claim.who;
      // Spec rules first: neither force nor an expired lease gets past a Spec block or the answer key's author.
      assertClaimAllowed(root, cur, who, actor);
      // A claim for someone else counts both names (the human's own session is not a name in a history).
      const delegated = who !== actor && !isHumanActor(actor);
      if (delegated) assertClaimAllowed(root, cur, actor, actor);
      claimHistory = historyAfterClaim(root, cur, who, delegated ? actor : undefined);
      if (!opts.claim.force && !staleClaim) {
        if (holder && holder !== who)
          throw new HttpError(409, `task is held by ${holder}${cur.claimed_at ? ` since ${cur.claimed_at}` : ''}; pass force=true to take it over`, { claimed_by: holder, claimed_at: cur.claimed_at ?? '', current_version: curVersion, status: cur.status });
        if (isClosedStatus(cur.status))
          throw new HttpError(409, `task is ${cur.status}; pass force=true to reopen and claim it`, { current_version: curVersion, status: cur.status });
      }
      if (holder && holder !== who) opts.warnings?.push(`took over from ${holder}${staleClaim && !opts.claim.force ? ` (stale claim: no update since ${cur.updated})` : ''}`);
      next.claimed_by = who;
      next.claimed_at = isoLocal(opts.now);
      if (fields.status === undefined && cur.status !== 'doing') next.status = 'doing';
    } else if (opts.claim?.op === 'release') {
      if (opts.claim.runId && cur.run_id !== opts.claim.runId)
        throw new HttpError(409, `the card is on another run now (${cur.run_id || 'none'}); nothing released`, { rule: 'run', run_id: cur.run_id ?? '', current_version: curVersion });
      // The caller is the request's actor, never the `who` it sends: a release naming someone else, or of a claim the
      // actor does not hold, needs force.
      if (opts.claim.who !== actor && !opts.claim.force)
        throw new HttpError(409, `release names ${opts.claim.who}, not the caller ${actor}; pass force=true to release for someone else`, { claimed_by: holder, claimed_at: cur.claimed_at ?? '', current_version: curVersion });
      if (holder && holder !== actor && !opts.claim.force)
        throw new HttpError(409, `task is held by ${holder}; pass force=true to release it`, { claimed_by: holder, claimed_at: cur.claimed_at ?? '', current_version: curVersion });
      next.claimed_by = ''; next.claimed_at = ''; next.claim_seen = '';
      // A released claim goes back to the pool (otherwise its owner would still "hold" a doing task); a card whose PR is
      // open and ready for review goes to review with it, where the PR is already waiting.
      if (fields.status === undefined && cur.status === 'doing' && cur.claimed_by) {
        releasedToReview = !!opts.claim.prReady && cardPr(cur.pr) === opts.claim.prReady;
        next.status = releasedToReview ? 'review' : 'todo';
      }
    } else if (holder && holder !== actor && cur.claimed_by) {
      opts.warnings?.push(`task is claimed by ${cur.claimed_by} since ${cur.claimed_at}`);
    }
    // The holder's own write is its heartbeat (claim_seen), kept in the task itself: the activity log is capped.
    // A housekeeping rename is not a sign of life: it neither refreshes nor revives the claim lease.
    if (next.claimed_by && (actor === next.claimed_by || opts.beat) && !opts.claim && !opts.housekeeping) next.claim_seen = isoLocal(opts.now);
    if (opts.claim) next.claim_seen = '';
    if ((next.status === 'todo' || isClosedStatus(next.status)) && next.status !== cur.status) { next.claimed_by = ''; next.claimed_at = ''; next.claim_seen = ''; }
    // A run that parks the card on the user is over: it holds nothing.
    if (opts.action === 'finish' && next.status === 'blocked-on-user') { next.claimed_by = ''; next.claimed_at = ''; next.claim_seen = ''; }
    (next as any).__present = [...new Set([...((cur as any).__present ?? []), ...Object.keys(fields)])];
    for (const [k, v] of Object.entries(opts.specFields ?? {})) {
      (next as any)[k] = v;
      (next as any).__present = v === undefined ? (next as any).__present.filter((x: string) => x !== k) : [...new Set([...(next as any).__present, k])];
    }
    // Reviews and evidence so far were for the PR this write drops (src/lib/card-handoff.ts). A first PR drops none.
    if (otherPr && cur.pr?.trim()) {
      next.pr_replaced = String(Number(cur.pr_replaced || 0) + 1);
      (next as any).__present = [...new Set([...(next as any).__present, 'pr_replaced'])];
    }
    // The handoff summary carries who wrote it and when; only the server sets these. Same text again keeps the stamp.
    if (fields.summary !== undefined && fields.summary !== (cur.summary || '')) {
      next.summary_by = fields.summary ? actor : '';
      next.summary_at = fields.summary ? isoLocal(opts.now) : '';
      (next as any).__present = [...new Set([...(next as any).__present, 'summary_by', 'summary_at'])];
    }
    // The now line: stamped like the summary, plus the log mark; same line again keeps them.
    // A finished card has none: the move into done/cancelled clears it in the same write, and a new line is refused after.
    if (fields.now && isClosedStatus(cur.status) && next.status === cur.status)
      throw new HttpError(409, `card is ${cur.status}; a finished card has no now line`, { rule: 'now', status: cur.status });
    if (isClosedStatus(next.status) && next.status !== cur.status) next.now = '';
    if (!next.now && !cur.now) next.now = cur.now; // '' on a card with no line is no change
    if ((next.now || '') !== (cur.now || '')) {
      next.now_by = next.now ? actor : '';
      next.now_at = next.now ? isoLocal(opts.now) : '';
      next.now_lint = next.now ? lintNow(next.now) : '';
      (next as any).__present = [...new Set([...(next as any).__present, 'now', 'now_by', 'now_at', 'now_lint'])];
    }
    applyStage(cur, next, fields, actor, opts.now, opts.prMerged); // the card stage (src/lib/stage.ts), after claim and status settle
    applyPush(cur, next, actor, opts);
    // A claim (or move to doing) naming the card's current run continues that run: the runner taking its card back.
    const continuesRun = !!opts.run && opts.run === cur.run_id;
    const startsRun = !continuesRun && (next.status === 'doing' && cur.status !== 'doing'
      || opts.claim?.op === 'claim' && (holder !== opts.claim.who || !cur.run_id));
    if (startsRun) {
      next.run_id = randomUUID();
      next.attempt = String(Number(cur.attempt || 0) + 1);
    }
    if (opts.resetAttempts) {
      next.reset_epoch = String(Number(cur.reset_epoch || 0) + 1);
      if (!opts.resetAttempts.keepClaim) {
        next.attempt = '0'; next.run_id = '';
        next.claimed_by = ''; next.claimed_at = ''; next.claim_seen = '';
      }
    }
    if (startsRun) {
      // started_at is also the run identity job runners check: never reuse the previous run's value (1 s resolution).
      // Strictly later than the previous run's started_at, so repeated restarts within a second never collide.
      let at = opts.now ?? new Date();
      const prev = cur.started_at ? Date.parse(cur.started_at) : NaN;
      if (Number.isFinite(prev) && Math.floor(at.getTime() / 1000) <= Math.floor(prev / 1000)) at = new Date(Math.floor(prev / 1000) * 1000 + 1000);
      next.started_at = isoLocal(at);
    }
    // A translation-only edit is not progress: it keeps `updated`, so "done in 24h" lists and the digest stay true.
    const i18nOnly = Object.keys(fields).length > 0 && Object.keys(fields).every((k) => I18N_ONLY.includes(k)) && !opts.claim
      && opts.body === undefined && !opts.context && !opts.appendNote?.trim() && !opts.appendBlock;
    // So is a write of only the PR file list: it says nothing about progress.
    const filesOnly = Object.keys(fields).length > 0 && Object.keys(fields).every((k) => TOUCHES_FIELDS.includes(k)) && !opts.claim
      && opts.body === undefined && !opts.context && !opts.appendNote?.trim() && !opts.appendBlock;
    // The holder's alive beat alone: not progress either, and no activity row (src/lib/stage.ts).
    const beatOnly = !!opts.beat && !Object.keys(fields).length && !opts.claim && opts.body === undefined && !opts.context && !opts.appendNote?.trim()
      && !opts.appendBlock && !opts.specFields && !opts.extraFiles && !opts.resetAttempts && !opts.push;
    if (!i18nOnly && !filesOnly && !beatOnly && !opts.housekeeping) next.updated = isoLocal(opts.now);
    if (typeof opts.body === 'string') next.body = opts.body;
    if (opts.context) next.body = applyContext(next.body, opts.context, fields.pr_summary);
    // Keep the block's "PR summary" line in step with the pr_summary field.
    else if (fields.pr_summary !== undefined && fields.pr_summary !== cur.pr_summary && parseContext(next.body)) next.body = applyContext(next.body, {}, fields.pr_summary);
    if (next.status === 'blocked-on-user' && !next.needs_user?.trim() && opts.context?.do) next.needs_user = opts.context.do;
    if (opts.appendNote?.trim()) next.body = appendNote(next.body, `${isoLocal(opts.now).slice(0, 16).replace('T', ' ')} ${actor}: ${opts.appendNote.trim()}`);
    // The block goes in whole first; older notes move to the archive before any of its lines is dropped (fitBlock).
    const block = opts.appendBlock ? blockOf(opts.appendBlock) : null;
    if (block) next.body = withBlock(next.body, block, block.lines);
    // A client renaming the task without new translations: drop the stale ones, so the new title shows everywhere.
    if (fields.title !== undefined && fields.title !== cur.title)
      for (const k of I18N_ONLY) if (fields[k] === undefined && (next as any)[k]) { (next as any)[k] = ''; (next as any).__present = [...(next as any).__present, k]; }
    if (next.status !== cur.status || fields.pr !== undefined || fields.result !== undefined)
      // The user's own Done/Approve/checkbox on the board is the evidence; every other actor needs a PR, log or RESULT.md.
      gate(root, id, actor, opts.warnings, () => assertTransition(cur.status, next, { reopen: opts.reopen, forcedClaim: opts.claim?.op === 'claim' && opts.claim.force, humanDone: isHumanActor(actor) }));
    // After every field and body change: the gate judges the card as this write would leave it.
    if (opts.statusGate && next.status !== cur.status) opts.statusGate(cur, next);
    // Notes that would push the file past the limit move to the notes archive, so status, claim, result and note writes
    // never get stuck on a long-lived task. Only a whole-body replace can still be refused as too big.
    assertNoForgedUserNote(actor, cur.body, next.body); // before notes move to the archive: judge what this write adds
    const archive = opts.specFields ? null : compactNotes(root, next, block ? blockText(block, block.lines).length : 0); // a spec-field write leaves the body as it is
    if (block) {
      const blockOnly = !Object.keys(fields).length && !opts.claim && opts.body === undefined && !opts.context && !opts.appendNote?.trim();
      fitBlock(next, block, blockOnly, opts.warnings);
    }
    validateOrThrow(next, root, cur.touches_actual || cur.touches_sha ? sizeOf(cur) : cur.bytes, typeof opts.body === 'string');
    // Entering review/blocked-on-user (or writing a new context) needs the context block; exempt writers skip the check.
    // Same-status edits that replace the body or change the PR fields are re-checked too.
    const touchesCtx = typeof opts.body === 'string' || fields.pr !== undefined || fields.pr_summary !== undefined;
    // A release that returns its card to review skips the context rule: a release must always clear the claim.
    if (((next.status !== cur.status || touchesCtx) && !contextExempt(actor, opts.exempt) && !releasedToReview) || opts.context) {
      const ce = contextErrors(next);
      if (ce.length) throw new HttpError(400, ce.join('; '), { rule: 'context' });
    }
    const changes = describeChanges(cur, next, fields, opts) || (beatOnly && next.claim_seen !== cur.claim_seen ? 'alive' : '');
    if (!changes && !opts.extraFiles && !opts.resetAttempts) return cur;
    next.version = String(curVersion + 1);
    const action = opts.housekeeping ? 'rename' : opts.action ?? (next.status !== cur.status ? 'status' : opts.appendNote?.trim() && Object.keys(fields).length === 0 ? 'note' : i18nOnly ? 'i18n' : changes === 'edit now' ? 'now' : 'edit');
    const entry: Activity = { at: isoLocal(opts.now), actor, action, note: opts.appendNote?.trim() || (action === 'edit' ? changes.replace(/^edit /, '') : action === 'now' ? next.now || 'now cleared' : '') };
    if (next.status !== cur.status) { entry.from = cur.status; entry.to = next.status; }
    const serialized = serializeTask(next);
    const prepared = taskFromParsed(parseFrontmatter(serialized), cur.file, Buffer.byteLength(serialized));
    const extraFiles = typeof opts.extraFiles === 'function' ? opts.extraFiles(prepared) : opts.extraFiles ?? [];
    const activity = beatOnly ? '' : activityContent(root, id, entry);
    // A write that carries the handoff summary also records what the card stood on then (src/lib/card-handoff.ts).
    const anchor = fields.summary !== undefined && (next.summary || cur.summary) ? summaryAnchorFile(root, next, activity, actor, entry.at, opts.decisionSnapshot) : null;
    commitFiles(root, [
      { rel: cur.file, content: serialized },
      ...(beatOnly ? [] : [{ rel: activityRelPath(id), content: activity }]),
      ...(anchor ? [anchor] : []),
      ...(archive ? [archive] : []),
      ...(claimHistory ? [claimHistory] : []),
      ...extraFiles,
      ...unblockedFiles(root, cur, next, actor, opts.now),
    ], `${actor}: ${id} ${changes}`, { [cur.file]: curRaw });
    return readTask(root, id);
  });
}

/** Set the user's push (opts.push), or drop one that no longer holds: the card left todo, was claimed, or moved lane. */
function applyPush(cur: Task, next: Task, actor: string, opts: UpdateOpts): void {
  if (opts.push) {
    if (!isHumanActor(actor)) throw new HttpError(403, 'only the user can push a card to the front of its lane');
    if (next.status !== 'todo' || next.claimed_by || !next.lane || next.lane === 'none')
      throw new HttpError(409, 'push needs a todo, unclaimed card on a lane', { rule: 'push', status: next.status, lane: next.lane });
    next.pushed = formatPush({ at: isoLocal(opts.now), by: actor, lane: next.lane });
    (next as any).__present = [...new Set([...(next as any).__present, 'pushed'])];
    return;
  }
  const p = parsePush(next.pushed);
  if (next.pushed && (!p || next.status !== 'todo' || next.claimed_by || next.lane !== p.lane)) next.pushed = '';
  void cur;
}

function unblockedFiles(root: string, cur: Task | null, next: Task, actor: string, now?: Date): { rel: string; content: string }[] {
  if (next.status !== 'done' || cur?.status === 'done') return [];
  const tasks = loadBoard(root).tasks;
  const statuses = new Map(tasks.map((t) => [t.id, t.status]));
  statuses.set(next.id, 'done');
  return tasks.filter((t) => t.id !== next.id && t.status === 'todo' && depsOf(t).includes(next.id) && depsOf(t).every((id) => statuses.get(id) === 'done'))
    .map((t) => ({ rel: activityRelPath(t.id), content: activityContent(root, t.id, { at: isoLocal(now), actor, action: 'unblocked', note: `dependencies complete: ${next.id}` }) }));
}

function describeChanges(cur: Task, next: Task, fields: Record<string, string>, opts: UpdateOpts): string {
  const parts: string[] = [];
  if (cur.status !== next.status) parts.push(`status ${cur.status} -> ${next.status}`);
  if (opts.claim?.op === 'claim') parts.push(`claimed by ${next.claimed_by}`);
  else if (opts.claim?.op === 'release' && cur.claimed_by) parts.push('released');
  for (const k of Object.keys(fields)) {
    if (k === 'status' || k === 'started_at') continue;
    if ((cur as any)[k] !== (next as any)[k]) parts.push(k);
  }
  if (opts.context && next.body !== cur.body) parts.push('context');
  const specChanged = Object.keys(opts.specFields ?? {}).filter((k) => JSON.stringify((cur as any)[k] ?? null) !== JSON.stringify((next as any)[k] ?? null));
  if (specChanged.length) parts.push(specChanged.includes('spec_state') ? `spec_state ${next.spec_state}` : specChanged.join(', '));
  if ((cur.pushed || '') !== (next.pushed || '')) parts.push(next.pushed ? 'pushed' : 'push cleared');
  if ((typeof opts.body === 'string' && opts.body !== cur.body) || opts.appendNote?.trim() || opts.appendBlock) parts.push(opts.appendNote ? 'note' : 'body');
  if (!parts.length) return '';
  const s = parts.join(', ');
  return oneLine(s.startsWith('status') ? s : 'edit ' + s, 100);
}

export interface NewTask { [k: string]: unknown }

export interface CreateOpts {
  context?: Context; exempt?: string[];
  /** Filled with human-readable warnings (title rule). */
  warnings?: string[];
  /** The idea this task is promoted from (stored as `idea`), and more files to commit in the same commit (the ideas file). */
  idea?: string;
  extraFiles?: (t: Task) => { rel: string; content: string }[];
  /** Extra words for the commit message. */
  note?: string;
  /** Out: set true when the create was a retry of a recent identical create and the stored task came back. */
  replayed?: boolean;
  /** The intake brake (config `intake`; the server passes it). Without it nothing is limited. */
  intake?: IntakeConfig;
  /** Skip the near-duplicate check (never the limit). */
  force?: boolean;
}

/** A create the intake limit turned into an idea (202): nothing but the idea was written. */
export interface IntakeIdea { intake: 'idea'; goal: string; open_todo: number; limit: number; idea: Idea }

/** Title as compared for a near-duplicate: NFKC, lowercase, each run of non-letters/digits one space, trimmed. */
export const normTitle = (s: string): string => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The oldest open task of the goal that this title repeats (same normTitle, or id <goal>.t-<slug> / <slug>-N), or null.
 *  The id rule is off for a title with no slug of its own (no a-z0-9: every such title shares the `task` fallback). An id
 *  made from its card's own title slug counts only when the whole slugs match: 'Phase' does not repeat 'Phase 2'
 *  (t-phase-2), and two long titles that share their first 40 slug characters are two cards. */
export function nearDuplicate(tasks: Pick<Task, 'id' | 'goal' | 'status' | 'title' | 'created'>[], goal: string, title: string): string | null {
  const key = normTitle(title), slug = titleSlug(title), whole = titleSlug(title, false), base = `${goal}.t-${slug}`;
  const slugRe = new RegExp(`^${base.replace(/\./g, '\\.')}(?:-\\d+)?$`); // ids are [a-z0-9.-] only
  const idRepeats = (t: Pick<Task, 'id' | 'title'>) => {
    if (slug === '' || !slugRe.test(t.id)) return false;
    const tt = String(t.title ?? ''), own = titleSlug(tt);
    // The id is the open card's own title slug (with -N): then the whole slugs decide; else the id alone does.
    const ownId = own !== '' && new RegExp(`^${own}(?:-\\d+)?$`).test(t.id.slice(goal.length + 3));
    return !ownId || titleSlug(tt, false) === whole;
  };
  // A title with no letters or digits at all ("🔔") has no normalized form: only the same title, exactly, repeats it.
  const exact = key === '' ? title.normalize('NFKC').trim() : '';
  const hits = tasks.filter((t) => t.goal === goal && !isClosedStatus(t.status)
    && ((key !== '' && normTitle(String(t.title ?? '')) === key) || (exact !== '' && String(t.title ?? '').normalize('NFKC').trim() === exact) || idRepeats(t)));
  hits.sort((a, b) => String(a.created ?? '').localeCompare(String(b.created ?? '')) || a.id.localeCompare(b.id));
  return hits[0]?.id ?? null;
}

/** The goal's todo limit (goal_limits wins over todo_limit); 0 = off. */
export const intakeLimit = (cfg: IntakeConfig, goal: string): number => (Object.hasOwn(cfg.goal_limits, goal) ? cfg.goal_limits[goal] : cfg.todo_limit);

/** Every task of one goal as its files are now (under the lock); unparseable files are skipped. */
function goalTasks(root: string, goal: string): Task[] {
  let names: string[] = [];
  try { names = boardFiles.readdirSync(path.join(root, 'data', 'tasks', goal)); } catch { return []; }
  const out: Task[] = [];
  for (const n of names) {
    if (!n.endsWith('.md')) continue;
    try { out.push(readTask(root, `${goal}.${n.slice(0, -3)}`)); } catch { /* not a task: never counted */ }
  }
  return out;
}

const stamp = (d: Date) => isoLocal(d).slice(0, 16).replace('T', ' ');

/** Over the limit: the create lands as an idea of the goal (a retry within CREATE_REPLAY_MS gets the same idea back). */
function intakeIdea(root: string, input: NewTask, actor: string, goal: string, n: number, limit: number, now: Date): IntakeIdea {
  const full = oneLine(String(input.title ?? '') || str(input.title_ko), Infinity);
  const title = oneLine(full, 120);
  const source = `intake-limit: ${actor}`;
  const body = typeof input.body === 'string' ? input.body : '';
  const ROOM = 'promote it when there is room';
  const note = oneLine(`intake limit: ${goal} has ${n} todo (limit ${limit}); created by ${actor} ${stamp(now)}; ${ROOM} ${body.slice(0, 500)}`, 600);
  const tail = (s: string) => { const k = s.indexOf(ROOM); return k < 0 ? null : s.slice(k + ROOM.length); };
  // A retry: same source, the same whole title (a title cut to 120 never matches, so two long titles that share
  // their first 120 characters both land) and the same body excerpt, within the replay window.
  const prev = full === title ? readIdeas(root, goal).ideas.find((i) => {
    const age = now.getTime() - Date.parse(i.added_at);
    return i.status === 'open' && i.source === source && i.title === title && tail(i.note) === tail(note) && age >= 0 && age <= CREATE_REPLAY_MS;
  }) : undefined;
  // The English title too (the idea id is made from it; a Korean-only title would give `<goal>.i-task`).
  const en = oneLine(str(input.title_en) || (str(input.title_ko) ? String(input.title ?? '') : ''), 120);
  const idea = prev ?? addIdea(root, goal, { title, ...(en && en !== title ? { title_en: en } : {}), note, source }, actor, { now });
  return { intake: 'idea', goal, open_todo: n, limit, idea };
}

/** A create equal to one made this recently (goal, title, body) returns that task: a client retry after a timeout. */
export const CREATE_REPLAY_MS = 15 * 60_000;

/** The body as compared for a replay: the file stores it as "\n" + body + "\n" (serializeTask). */
const bodyKey = (b: string) => b.replace(/^[\r\n]+|[\r\n]+$/g, '');

/** Under the repo lock: the task this create repeats, if any. Explicit id: that id
 *  only; else the base id and each existing `<base>-N`, lowest first. */
function findReplay(root: string, base: string, explicit: boolean, goal: string, title: string, body: string, now: Date, project = ''): Task | null {
  const key = bodyKey(body);
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!boardFiles.existsSync(path.join(root, taskRelPath(id)))) return null;
    let t: Task | null = null;
    try { t = readTask(root, id); } catch { /* unparseable: never a replay target */ }
    // A finished card is not the create the client is retrying: cancelling a card and filing it again makes a new one.
    if (t && !isClosedStatus(t.status) && t.goal === goal && t.title === title && bodyKey(t.body ?? '') === key && (t.project ?? '') === project) {
      const age = now.getTime() - Date.parse(t.created);
      if (age >= 0 && age <= CREATE_REPLAY_MS) return t;
    }
    if (explicit) return null;
  }
}

/** The default when a client does not pick a milestone: the goal's version target, else its first active milestone, else its first. */
function defaultMilestone(root: string, goal: string): string {
  const g = loadGoals(root).goals.find((g) => g.id === goal);
  return (g && versionTarget(g)) || (g?.milestones.find((m) => m.status === 'active') ?? g?.milestones[0])?.id || '';
}

export function createTask(root: string, input: NewTask, actor: string, now = new Date(), copts: CreateOpts = {}): Task {
  const out = createTaskOrIdea(root, input, actor, now, copts);
  if ('intake' in out) throw new HttpError(500, 'create was turned into an idea where a task was expected');
  return out;
}

/** createTask with the intake brake: a task, or (with copts.intake, over the goal's limit) the idea it became. */
export function createTaskOrIdea(root: string, input: NewTask, actor: string, now = new Date(), copts: CreateOpts = {}): Task | IntakeIdea {
  if (input.lane === 'failed-terminal') throw new HttpError(409, 'only the retry cap moves a card to the failed-terminal lane', { rule: 'retry-cap' });
  const goal = String(input.goal ?? '');
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) throw new HttpError(400, 'title is required');
  for (const k of Object.keys(FIELD_CAPS)) if (typeof input[k] === 'string') capField(k, k === 'title' ? title : input[k] as string);
  copts.warnings?.push(...titleWarnings(input));
  let project: string;
  try { project = normProject(input.project); } catch (e: any) { throw new HttpError(400, e.message, { rule: 'project' }); }
  const serverOnly = (SPEC_TASK_FIELDS as readonly string[]).filter((k) => Object.hasOwn(input, k));
  if (serverOnly.length) throw new HttpError(400, `field(s) ${serverOnly.join(', ')} are set by the board (spec routes), not on create`);
  return withRepoLock(root, () => {
    // Goals are data-driven (data/goals/*.yaml): checked against the files as they are now, under the lock.
    if (!isGoal(root, goal)) throw new HttpError(400, `unknown goal "${goal}" (goals: ${goalIdsOf(loadGoals(root)).join(', ')})`);
    const explicit = typeof input.id === 'string' && input.id ? input.id : '';
    let id = explicit || `${goal}.t-${slugify(title)}`;
    if (!isTaskId(id) || goalOf(id) !== goal) throw new HttpError(400, `bad task id "${id}" (want ${goal}.t-<slug>)`);
    // A retry of a create seen moments ago (the client timed out) gets the first task back: no write or commit. Idea promotion never replays (its idea file must still be written).
    if (!copts.idea && !copts.extraFiles) {
      let body = typeof input.body === 'string' ? input.body : '';
      if (copts.context) body = applyContext(body, copts.context, str(input.pr_summary));
      const hit = findReplay(root, id, !!explicit, goal, title, body, now, project);
      if (hit) { copts.replayed = true; return hit; }
    }
    if (!explicit) { let n = 2; const base = id; while (boardFiles.existsSync(path.join(root, taskRelPath(id)))) id = `${base}-${n++}`; }
    else if (boardFiles.existsSync(path.join(root, taskRelPath(id)))) throw new HttpError(409, `task "${id}" already exists`);
    const ts = isoLocal(now);
    const t: any = {
      id, title, goal,
      milestone: str(input.milestone) || defaultMilestone(root, goal), owner: str(input.owner) || actor, lane: str(input.lane) || 'none',
      kind: str(input.kind) || 'impl', status: str(input.status) || 'todo', priority: str(input.priority) || 'p2',
      pr: str(input.pr), pr_summary: str(input.pr_summary), result: str(input.result), needs_user: str(input.needs_user),
      approvals: str(input.approvals) || 'none', created: ts, updated: ts,
      title_ko: cleanTitle(str(input.title_ko), 'title_ko'), title_en: cleanTitle(str(input.title_en), 'title_en'), idea: copts.idea ?? '', depends_on: normDeps(input.depends_on), secrets: normDeps(input.secrets), project,
      started_by: str(input.started_by) || (isHumanActor(actor) ? 'user' : 'bot'),
      body: typeof input.body === 'string' ? input.body : '',
      file: taskRelPath(id),
    };
    if (t.status === 'doing') t.started_at = ts;
    if (copts.context) t.body = applyContext(t.body, copts.context, t.pr_summary);
    if (t.status === 'blocked-on-user' && !t.needs_user.trim() && copts.context?.do) t.needs_user = copts.context.do;
    t.version = '1';
    t.__present = [...TASK_ALL_FIELDS];
    gate(root, id, actor, copts.warnings, () => assertTransition(null, t, { humanDone: isHumanActor(actor) }));
    assertNoForgedUserNote(actor, '', t.body);
    validateOrThrow(t, root);
    if (copts.context || !contextExempt(actor, copts.exempt)) {
      const ce = contextErrors(t);
      if (ce.length) throw new HttpError(400, ce.join('; '), { rule: 'context' });
    }
    // Intake brake, after the replay check: near-duplicate (409), then the goal's todo
    // limit (the create becomes an idea). Exempt actors and idea promotion (a deliberate create) skip both. The limit
    // counts todo cards, so it holds only a create that lands in todo (a card filed straight into review is written).
    const ik = copts.intake;
    const exemptHuman = ik?.exempt_actors.includes('user') && isHumanActor(actor);
    if (ik && !copts.idea && !copts.extraFiles && !ik.exempt_actors.includes(actor) && !exemptHuman) {
      const mine = goalTasks(root, goal);
      if (ik.dup_check && !copts.force) {
        const dup = nearDuplicate(mine, goal, title);
        if (dup) throw new HttpError(409, `near-duplicate of ${dup}`, { rule: 'near-duplicate', existing: dup });
      }
      const limit = intakeLimit(ik, goal), n = mine.filter((x) => x.status === 'todo').length;
      // A rethink card (first body line `rethink: <card>`, naming a card of this goal) takes over a card blocked at the
      // review limit, so it adds no work; as an idea it would leave that card's PR waiting while PR-first holds the todo.
      const replaces = /^rethink:[ \t]*(\S+)[ \t]*(?:\n|$)/.exec(String(t.body ?? '').trimStart())?.[1];
      const isRethink = !!replaces && mine.some((x) => x.id === replaces);
      if (t.status === 'todo' && limit > 0 && n >= limit && !isRethink) return intakeIdea(root, input, actor, goal, n, limit, now);
    }
    const entry: Activity = { at: ts, actor, action: 'create', to: t.status, ...(copts.idea ? { note: `from idea ${copts.idea}` } : {}) };
    commitFiles(root, [
      { rel: t.file, content: serializeTask(t) },
      { rel: activityRelPath(id), content: activityContent(root, id, entry) },
      ...(copts.extraFiles ? copts.extraFiles(t as Task) : []),
      newClaimHistory(id), // a complete, empty claim history (lib/spec-state.ts)
      ...unblockedFiles(root, null, t, actor, now),
    ], `${actor}: create ${id} (${t.status})${copts.note ? ` ${copts.note}` : ''}`);
    return readTask(root, id);
  });
}

// ---------- goals / milestones / north star ----------
const NODE_EDITABLE: Record<string, string[]> = {
  northstar: ['title', 'title_ko', 'title_en', 'why', 'horizon'],
  goal: ['title', 'title_ko', 'title_en', 'why', 'owner', 'repo', 'profile', 'version_target'],
  milestone: ['title', 'title_ko', 'title_en', 'status', 'due', 'done_criteria'],
};

export interface NodeOpts {
  /** Refuse (409) unless the node's title is still this one (a translation of an older title must not land). */
  expectedTitle?: string;
  /** Refuse (409) a title_ko / title_en that is already set (fill only what is missing). */
  ifMissing?: boolean;
  /** field -> the value the writer last saw (done_criteria: lines joined by "\n"); 409 if any changed meanwhile. */
  expected?: Record<string, string>;
  /** A milestone edit, before it is committed: the milestone as stored and as it will be, and whether done_criteria was
   *  sent. Throwing refuses the write (the server's milestone criteria check, src/lib/milestones.ts). */
  onMilestone?: (before: { status: string; done_criteria: unknown[] }, after: { status: string; done_criteria: unknown[] }, criteriaSent: boolean) => void;
}

export function updateNode(root: string, id: string, patch: Record<string, unknown>, actor: string, nopts: NodeOpts = {}): void {
  return withRepoLock(root, () => {
    let rel: string; let kind: 'northstar' | 'goal' | 'milestone';
    if (id === NORTHSTAR_ID) { rel = 'data/northstar.yaml'; kind = 'northstar'; }
    else if (isGoal(root, id)) { rel = `data/goals/${id}.yaml`; kind = 'goal'; }
    else if (isMilestoneId(id) && isGoal(root, goalOf(id))) { rel = `data/goals/${goalOf(id)}.yaml`; kind = 'milestone'; }
    else throw new HttpError(400, `bad node id "${id}" (tasks use /api/tasks/:id)`);
    const abs = safeAbs(root, rel);
    let doc: YAML.Document;
    try { doc = YAML.parseDocument(boardFiles.readFileSync(abs, 'utf8')); } catch { throw new HttpError(404, `no node "${id}"`); }
    let target: YAML.YAMLMap;
    if (kind === 'milestone') {
      const ms = doc.get('milestones') as YAML.YAMLSeq | undefined;
      const node = ms?.items.find((it: any) => it?.get?.('id') === id) as YAML.YAMLMap | undefined;
      if (!node) throw new HttpError(404, `no milestone "${id}"`);
      target = node;
    } else target = doc.contents as YAML.YAMLMap;
    const changed: string[] = [];
    const curTitle = String(target.get('title') ?? '');
    if (nopts.expectedTitle !== undefined && nopts.expectedTitle !== curTitle)
      throw new HttpError(409, `title of ${id} changed since (now "${curTitle}")`, { title: curTitle });
    for (const [k, want] of Object.entries(nopts.expected ?? {})) {
      const v = target.get(k);
      const now = v === undefined || v === null ? '' : YAML.isSeq(v) ? (v as YAML.YAMLSeq).toJSON().map(String).join('\n') : String(v);
      if (now !== String(want)) throw new HttpError(409, `${id}: ${k} changed since you read it`, { field: k, current: now });
    }
    const was = kind === 'milestone' ? target.toJSON() as Record<string, any> : null;
    if (nopts.ifMissing) for (const k of ['title_ko', 'title_en']) if (patch[k] !== undefined && target.get(k)) throw new HttpError(409, `${id} already has ${k}`, { [k]: String(target.get(k)) });
    for (const [k, v] of Object.entries(patch)) {
      if (!NODE_EDITABLE[kind].includes(k)) throw new HttpError(400, `field "${k}" is not editable on a ${kind}`);
      if (k === 'profile') {
        // The whole block is replaced; null removes it. as_of and by are the server's (lib/profile.ts).
        if (v === null) { if (target.has('profile')) { target.delete('profile'); changed.push('profile removed'); } continue; }
        let p;
        try { p = cleanProfileInput(v); } catch (e: any) { throw new HttpError(400, e.message); }
        target.set('profile', doc.createNode({ as_of: isoLocal(), by: actor, ...p }));
        changed.push('profile');
        continue;
      }
      if (k === 'version_target') {
        // Empty turns version mode off. Checked against the file under the lock.
        if (typeof v !== 'string') throw new HttpError(400, 'field "version_target" must be a string');
        const own = ((doc.get('milestones') as YAML.YAMLSeq | undefined)?.items ?? []).some((it: any) => it?.get?.('id') === v);
        if (v && !own) throw new HttpError(400, `version_target "${v}" is not a milestone of ${id}`);
        if (v) target.set(k, v); else target.delete(k);
        changed.push(`version_target -> ${v || 'none'}`);
        continue;
      }
      if (k === 'done_criteria') {
        if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new HttpError(400, 'done_criteria must be a list of strings');
        target.set(k, doc.createNode((v as string[]).map((x) => x.trim()).filter(Boolean)));
      } else {
        if (typeof v !== 'string') throw new HttpError(400, `field "${k}" must be a string`);
        if (k === 'status' && !(MILESTONE_STATUSES as readonly string[]).includes(v)) throw new HttpError(400, `bad milestone status "${v}"`);
        if (k === 'due' && v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new HttpError(400, 'due must be YYYY-MM-DD or empty');
        if (k === 'title' && !v.trim()) throw new HttpError(400, 'title cannot be empty');
        if (k === 'title_ko' || k === 'title_en') {
          // Per-language display title: one line; empty removes it. The original `title` is never touched by these.
          const c = cleanTitle(v, k);
          if (c) target.set(k, c); else target.delete(k);
          changed.push(k);
          continue;
        }
        if (k === 'title' && v !== curTitle) for (const tk of ['title_ko', 'title_en']) if (patch[tk] === undefined) target.delete(tk); // stale translations go
        target.set(k, v);
      }
      changed.push(k === 'status' ? `status -> ${v}` : k);
    }
    // The commit skips the whole-board hook, so check the edited node against the same rules `dasks check` uses.
    const o = target.toJSON() as Record<string, unknown>;
    const bad = (m: string) => { throw new HttpError(400, `${id}: ${m}`); };
    const strOf = (k: string) => (o[k] === undefined || o[k] === null ? '' : String(o[k]));
    if (!strOf('title').trim()) bad('title is empty');
    if (kind === 'northstar') { for (const k of ['why', 'horizon']) if (!strOf(k).trim()) bad(`${k} is empty`); }
    if (kind === 'goal' && !strOf('owner').trim()) bad('owner is empty');
    if (kind === 'milestone') {
      if (!(MILESTONE_STATUSES as readonly string[]).includes(strOf('status'))) bad(`bad status "${strOf('status')}"`);
      if (strOf('due') && !isValidDate(strOf('due'))) bad(`bad due "${strOf('due')}" (a real date YYYY-MM-DD, or empty)`);
      if (o.done_criteria !== undefined && o.done_criteria !== null && !Array.isArray(o.done_criteria)) bad('done_criteria must be a list');
    }
    if (was && nopts.onMilestone) nopts.onMilestone({ status: String(was.status ?? ''), done_criteria: Array.isArray(was.done_criteria) ? was.done_criteria : [] },
      { status: strOf('status'), done_criteria: Array.isArray(o.done_criteria) ? o.done_criteria : [] }, Object.hasOwn(patch, 'done_criteria'));
    // Team mode: editing any approval-scoped field (`title`, `why`, `repo`) on a goal bumps version and demotes
    // an `official` project back to `proposed` so the Owner can re-approve the updated scope cleanly.
    if (kind === 'goal' && isTeamMode()) {
      const approvalScopedChanged = changed.some((c) => c === 'title' || c === 'why' || c === 'repo');
      if (approvalScopedChanged) {
        const curVer = Number(target.get('version') ?? 1);
        target.set('version', (Number.isInteger(curVer) && curVer >= 1 ? curVer : 1) + 1);
        if (String(target.get('lifecycle') ?? 'official') === 'official') {
          target.set('lifecycle', 'proposed');
          target.delete('approved_by');
          target.delete('approved_at');
          target.delete('approval_id');
          changed.push('lifecycle -> proposed (scope changed)');
        }
      }
    }
    const content = doc.toString({ lineWidth: 0 });
    // Nothing really changed (same values sent again): no empty commit.
    if (!changed.length || content === boardFiles.readFileSync(abs, 'utf8')) return;
    commitFiles(root, [{ rel, content }], `${actor}: ${id} ${oneLine(changed.join(', '), 100)}`);
  });
}

export const STATUS_LIST = ALL_STATUSES;

// Makes the gate card of a ready version (docs/versions.md). The server's tick calls this; it holds the board's write
// lock, reads the files as they are now and uses a fixed card id, so any number of callers make the card once.

/** Goals whose version is ready and has no gate card yet: a cheap read of the loaded board, before any lock. */
export const gatesDue = (b: Parameters<typeof versionRows>[0]): VersionStatus[] => versionRows(b).filter((s) => s.ready && !s.gate_card);

/** The new gate card, or null when none was due. Without intake options, so the limit never turns it into an idea. */
export function makeGate(root: string, goal: string, now = new Date()): Task | null {
  return withRepoLock(root, () => {
    const b = loadBoard(root);
    const g = b.goals.find((x) => x.id === goal);
    const s = g ? versionStatus(g, b.tasks) : null;
    if (!g || !s?.ready || s.gate_card) return null;
    const opts: CreateOpts = {};
    const t = createTask(root, gateCard(s, g.owner), 'board', now, opts);
    return opts.replayed ? null : t;
  });
}
