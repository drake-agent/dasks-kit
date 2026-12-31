// The one write path of an existing card: updateTask. Under one repo lock it reads the card, settles what the request may
// change, applies it to a copy, judges the copy as the write would leave it, and commits it with its records. The order of
// the steps is part of the contract: a refused write answers with the first rule it breaks and stores nothing.
import { randomUUID } from 'node:crypto';
import { claimHeldByAlarm } from './alarm-store.ts';
import { summaryAnchorFile } from './card-handoff.ts';
import {
  type Activity, activityContent, activityRelPath, applyContext, type Context, contextErrors, contextExempt, holderOf,
  parseContext, readActivity,
} from './collab.ts';
import { loadConfig } from './config.ts';
import { checkLine, doneLine, LIVE_CHECK_LANE } from './done-line.ts';
import { isAt, provenCommit } from './handoff-commit.ts';
import { holderSeenAt } from './lease.ts';
import { loadBoard, parseFrontmatter, taskFromParsed } from './load.ts';
import { lintNow } from './now-line.ts';
import { assertRetryAllowed } from './outcome-history.ts';
import { prLogFile } from './pr-links.ts';
import { cardPr, samePr } from './pr-status.ts';
import { formatPush, parsePush } from './push.ts';
import { depsOf } from './ready.ts';
import { assertRunCurrent } from './run-fence.ts';
import { isClosedStatus, type SpecFields, type Task, withFields } from './schema.ts';
import { assertClaimAllowed, currentSpec, historyAfterClaim } from './spec-facts.ts';
import { applyStage } from './stage.ts';
import {
  appendNote, assertNoForgedUserNote, blockOf, blockText, compactNotes, fitBlock, I18N_ONLY, readTask, readTaskRaw,
  serializeTask, sizeOf, strPatch, type TaskFields, type TaskPatch, TITLE_FIELDS, titleWarnings, TOUCHES_FIELDS,
  type UpdateOpts, validateOrThrow, withBlock,
} from './task-fields.ts';
import { isHumanActor } from './team.ts';
import { assertTransition } from './transitions.ts';
import { commitFiles, gate, HttpError, isoLocal, oneLine, withRepoLock } from './write-commit.ts';

interface BoardFile { rel: string; content: string }

/** One write of one card, under the repo lock: the card as stored, and what the request asks of it. The settle steps may
 *  still change `fields` and `context`; from the first change of the copy on they stand. */
interface CardWrite {
  readonly root: string; readonly id: string; readonly actor: string; readonly opts: UpdateOpts;
  readonly cur: Task; readonly raw: Buffer;
  readonly version: number;
  readonly fields: TaskFields;
  context: Context | undefined;
}

export function updateTask(root: string, id: string, patch: TaskPatch, actor: string, opts: UpdateOpts = {}): Task {
  const fields = checkedFields(patch, opts);
  return withRepoLock(root, () => {
    const { task: cur, raw } = readTaskRaw(root, id);
    const w: CardWrite = { root, id, actor, opts, cur, raw, version: Number(cur.version || 0), fields, context: opts.context };
    assertRunCurrent(cur, opts.run); // first: a fenced run writes nothing and renews no lease
    if (takesCard(w)) opts.specGate?.();
    settleRetryCap(w);
    assertExpected(w);
    settleLiveProof(w);
    settleFileList(w);

    const next = withFields(cur, { ...fields, ...opts.specFields });
    const hold = holdOf(w);
    assertHolder(w, hold);
    const claim = applyClaim(w, next, hold);
    applyClaimLease(w, next);
    applySummaryStamp(w, next);
    applyNowLine(w, next);
    applyStage(cur, next, fields, actor, opts.now, opts.prMerged); // the card stage (src/lib/stage.ts), after claim and status settle
    applyPush(w, next);
    applyRun(w, next, hold);
    const kind = kindOf(w);
    if (kind === 'progress' && !opts.housekeeping) next.updated = isoLocal(opts.now);
    applyBody(w, next);
    const block = opts.appendBlock ? blockOf(opts.appendBlock) : null;
    // The block goes in whole first; older notes move to the archive before any of its lines is dropped (fitBlock).
    if (block) next.body = withBlock(next.body, block, block.lines);
    dropStaleTitles(w, next);

    assertStatusMove(w, next);
    const archive = fitCard(w, next, block);
    assertContext(w, next, claim.releasedToReview);
    return persist(w, next, kind, [archive, claim.history]);
  });
}

// ---------- what the request may change ----------

/** The fields as sent, normalized. */
function checkedFields(patch: TaskPatch, opts: UpdateOpts): TaskFields {
  const titleWarns = titleWarnings(patch); // the titles as sent: strPatch folds line breaks in title_ko / title_en away
  const fields = strPatch(patch), names = Object.keys(fields);
  if (opts.housekeeping && (!names.length || names.some((k) => !TITLE_FIELDS.includes(k)) || opts.claim || opts.body !== undefined || opts.context || opts.appendBlock))
    throw new HttpError(400, 'housekeeping takes only title, title_ko, title_en (and a note)');
  opts.warnings?.push(...titleWarns);
  return fields;
}

const movesToDoing = ({ fields, cur }: CardWrite): boolean => fields.status === 'doing' && cur.status !== 'doing';
const takesCard = (w: CardWrite): boolean => w.opts.claim?.op === 'claim' || movesToDoing(w);

/** A capped card stays in the failed-terminal lane until its attempts are reset. It can still be closed, which takes it out
 *  of the lane: anyone may cancel it, and the user may mark it done. In gates: warn any actor may also mark it done, logged
 *  like other gate warnings. */
function settleRetryCap(w: CardWrite): void {
  const { root, id, actor, opts, cur, fields } = w;
  const capped = cur.lane === 'failed-terminal';
  if (fields.lane === 'failed-terminal' && !capped && opts.outcome !== 'failed')
    throw new HttpError(409, 'only the retry cap moves a card to the failed-terminal lane', { rule: 'retry-cap' });
  const warnDone = capped && fields.status === 'done' && !isHumanActor(actor) && loadConfig(root).gates !== 'enforce';
  const closesCapped = capped && !opts.claim && isClosedStatus(fields.status) && (fields.status === 'cancelled' || isHumanActor(actor) || warnDone);
  if (closesCapped) {
    fields.lane = 'none';
    if (warnDone) gate(root, id, actor, opts.warnings, () => { throw new HttpError(409, `transition ${cur.status} -> done: retry cap reached (failed-terminal); only the user may close it as done`, { rule: 'transition', from: cur.status, to: 'done' }); });
    return;
  }
  const movesCapped = capped && (!!opts.claim || fields.status !== undefined && fields.status !== cur.status || fields.lane !== undefined && fields.lane !== cur.lane);
  if (!opts.resetAttempts && (takesCard(w) || movesCapped)) assertRetryAllowed(root, cur);
}

/** The optimistic lock and the status the writer expects. */
function assertExpected({ opts, cur, version }: CardWrite): void {
  if (opts.expectedVersion !== undefined && opts.expectedVersion !== version)
    throw new HttpError(409, `version conflict: task is at version ${version}, you sent ${opts.expectedVersion}; re-read it and retry`, { current_version: version, updated: cur.updated, status: cur.status });
  if (opts.ifStatus === undefined) return;
  const allowed = Array.isArray(opts.ifStatus) ? opts.ifStatus : [opts.ifStatus];
  if (!allowed.includes(cur.status)) throw new HttpError(409, `status is "${cur.status}", expected ${allowed.join('|')}`, { current_version: version, status: cur.status });
}

/** The finish line (src/lib/done-line.ts): a card whose spec says done_at: live closes only with a check line in its
 *  result; without one it waits in review on the live-check lane. Leaving done-ready clears that lane. */
function settleLiveProof(w: CardWrite): void {
  const { root, id, opts, cur, fields } = w;
  if (fields.status !== 'done' || cur.status === 'done') return;
  const spec = currentSpec(root, id), line = spec ? doneLine(spec.text) : null;
  if (line?.done_at !== 'live' || checkLine(fields.result ?? cur.result ?? '')) {
    if (cur.lane === LIVE_CHECK_LANE && fields.lane === undefined) fields.lane = 'none';
    return;
  }
  fields.status = 'review'; fields.lane = LIVE_CHECK_LANE;
  // The card enters review here, so it gets the context block review needs (the writer's own fields win).
  const pr = fields.pr ?? cur.pr ?? '';
  if (pr && !(fields.pr_summary ?? cur.pr_summary ?? '').trim()) fields.pr_summary = `PR ${pr} merged; the end state still needs its check after the merge`;
  w.context = {
    what: `Merged, but its spec says done_at: live: ${line.done_when}`.slice(0, 400),
    why: 'A live card is done only after someone checks the end state where it is used, after the merge',
    do: 'Check the done_when line on the merged commit where it runs',
    rec: `Record the check: dask verify ${id} --evidence "<what you checked, where>" --commit <sha>`,
    after: 'The card moves to done with the check line as its result',
    ...w.context,
  };
  opts.warnings?.push(`done_at: live: ${id} waits in review (lane ${LIVE_CHECK_LANE}) until someone checks the end state after the merge (dask verify ${id} --evidence "…" --commit <sha>)`);
}

/** The PR's file list and head. */
function settleFileList({ cur, fields }: CardWrite): void {
  // Clearing a list the card does not have changes nothing (no version bump).
  for (const k of TOUCHES_FIELDS) if (fields[k] === '' && !cur[k]) delete fields[k];
  // A new PR link drops the old PR's file list and head, each unless this write sends its own: they described another head.
  if (fields.pr === undefined || samePr(fields.pr, cur.pr)) return;
  for (const k of TOUCHES_FIELDS) if (fields[k] === undefined && cur[k]) fields[k] = '';
}

// ---------- the claim ----------

/** Who holds the card, and whether that claim ran out. */
interface Hold { holder: string; stale: boolean }

/** A claim lease: a claimed task with no update for staleHours (default 6) is up for grabs without force — its session most
 *  likely died. The take-over is recorded as a warning and in the activity log. Measured from the holder's own last sign of
 *  life (its claim, or its last write in the activity log), so other actors' notes do not keep a dead session's claim alive.
 *  A pending card alarm of the holder holds the claim (src/lib/alarm-store.ts): it is waiting on purpose. */
function holdOf({ root, id, opts, cur }: CardWrite): Hold {
  const staleMs = (opts.staleHours ?? 6) * 3600_000, seen = holderSeenAt(cur, readActivity(root, id));
  const now = (opts.now ?? new Date()).getTime();
  return { holder: holderOf(cur), stale: !!cur.claimed_by && now - seen > staleMs && !claimHeldByAlarm(root, cur, now) };
}

/** finish / release by someone else while a live claim is held: refused unless forced (plain field updates by other writers
 *  still land, with a warning). */
function assertHolder({ actor, opts, cur, version }: CardWrite, { stale }: Hold): void {
  if (opts.holderOnly && cur.claimed_by && cur.claimed_by !== actor && !stale && !opts.holderOnly.force)
    throw new HttpError(409, `task is claimed by ${cur.claimed_by} since ${cur.claimed_at}; pass force=true to ${opts.action ?? 'finish'} it anyway`, { claimed_by: cur.claimed_by, claimed_at: cur.claimed_at ?? '', current_version: version, status: cur.status });
}

function applyClaim(w: CardWrite, next: Task, hold: Hold): { history: BoardFile | null; releasedToReview: boolean } {
  const { root, actor, opts, cur } = w, { claim } = opts;
  if (claim?.op === 'claim') return { history: takeClaim(w, next, hold, claim), releasedToReview: false };
  if (claim) return { history: null, releasedToReview: releaseClaim(w, next, hold, claim) };
  let history: BoardFile | null = null;
  // A write that starts the work without the claim route (status → doing) takes the card too: same rules, same history.
  if (movesToDoing(w)) { assertClaimAllowed(root, cur, actor, actor); history = historyAfterClaim(root, cur, actor); }
  if (hold.holder && hold.holder !== actor && cur.claimed_by) opts.warnings?.push(`task is claimed by ${cur.claimed_by} since ${cur.claimed_at}`);
  return { history, releasedToReview: false };
}

type Claim = NonNullable<UpdateOpts['claim']>;

/** Gives the card to claim.who; the claim history to store with it. */
function takeClaim({ root, actor, opts, cur, fields, version }: CardWrite, next: Task, { holder, stale }: Hold, { who, force }: Claim): BoardFile {
  // Spec rules first: neither force nor an expired lease gets past a Spec block or the answer key's author.
  assertClaimAllowed(root, cur, who, actor);
  // A claim for someone else counts both names (the human's own session is not a name in a history).
  const delegated = who !== actor && !isHumanActor(actor);
  if (delegated) assertClaimAllowed(root, cur, actor, actor);
  const history = historyAfterClaim(root, cur, who, delegated ? actor : undefined);
  if (!force && !stale) {
    if (holder && holder !== who)
      throw new HttpError(409, `task is held by ${holder}${cur.claimed_at ? ` since ${cur.claimed_at}` : ''}; pass force=true to take it over`, { claimed_by: holder, claimed_at: cur.claimed_at ?? '', current_version: version, status: cur.status });
    if (isClosedStatus(cur.status))
      throw new HttpError(409, `task is ${cur.status}; pass force=true to reopen and claim it`, { current_version: version, status: cur.status });
  }
  if (holder && holder !== who) opts.warnings?.push(`took over from ${holder}${stale && !force ? ` (stale claim: no update since ${cur.updated})` : ''}`);
  next.claimed_by = who;
  next.claimed_at = isoLocal(opts.now);
  if (fields.status === undefined && cur.status !== 'doing') next.status = 'doing';
  return history;
}

/** Drops the claim. True: the card went to review with its open PR. */
function releaseClaim({ actor, cur, fields, version }: CardWrite, next: Task, { holder }: Hold, { who, force, runId, prReady }: Claim): boolean {
  if (runId && cur.run_id !== runId)
    throw new HttpError(409, `the card is on another run now (${cur.run_id || 'none'}); nothing released`, { rule: 'run', run_id: cur.run_id ?? '', current_version: version });
  // The caller is the request's actor, never the `who` it sends: a release naming someone else, or of a claim the actor
  // does not hold, needs force.
  if (who !== actor && !force)
    throw new HttpError(409, `release names ${who}, not the caller ${actor}; pass force=true to release for someone else`, { claimed_by: holder, claimed_at: cur.claimed_at ?? '', current_version: version });
  if (holder && holder !== actor && !force)
    throw new HttpError(409, `task is held by ${holder}; pass force=true to release it`, { claimed_by: holder, claimed_at: cur.claimed_at ?? '', current_version: version });
  clearClaim(next);
  // A released claim goes back to the pool (otherwise its owner would still "hold" a doing task); a card whose PR is open
  // and ready for review goes to review with it, where the PR is already waiting.
  if (fields.status !== undefined || cur.status !== 'doing' || !cur.claimed_by) return false;
  const toReview = !!prReady && cardPr(cur.pr) === prReady;
  next.status = toReview ? 'review' : 'todo';
  return toReview;
}

function clearClaim(next: Task): void { next.claimed_by = ''; next.claimed_at = ''; next.claim_seen = ''; }

/** The holder's heartbeat, and the moves that end a claim. */
function applyClaimLease({ actor, opts, cur }: CardWrite, next: Task): void {
  // The holder's own write is its heartbeat (claim_seen), kept in the task itself: the activity log is capped.
  // A housekeeping rename is not a sign of life: it neither refreshes nor revives the claim lease.
  if (opts.claim) next.claim_seen = '';
  else if (next.claimed_by && (actor === next.claimed_by || opts.beat) && !opts.housekeeping) next.claim_seen = isoLocal(opts.now);
  if ((next.status === 'todo' || isClosedStatus(next.status)) && next.status !== cur.status) clearClaim(next);
  // A run that parks the card on the user is over: it holds nothing.
  if (opts.action === 'finish' && next.status === 'blocked-on-user') clearClaim(next);
}

// ---------- the other fields the server keeps ----------

/** The handoff summary carries who wrote it and when; only the server sets these. Same text again keeps the stamp. */
function applySummaryStamp({ actor, opts, cur, fields }: CardWrite, next: Task): void {
  if (fields.summary === undefined || fields.summary === (cur.summary || '')) return;
  next.summary_by = fields.summary ? actor : '';
  next.summary_at = fields.summary ? isoLocal(opts.now) : '';
}

/** The now line: stamped like the summary, plus the log mark; same line again keeps them. A finished card has none: the
 *  move into done/cancelled clears it in the same write, and a new line is refused after. */
function applyNowLine({ actor, opts, cur, fields }: CardWrite, next: Task): void {
  if (fields.now && isClosedStatus(cur.status) && next.status === cur.status)
    throw new HttpError(409, `card is ${cur.status}; a finished card has no now line`, { rule: 'now', status: cur.status });
  if (isClosedStatus(next.status) && next.status !== cur.status) next.now = '';
  if (!next.now && !cur.now) next.now = cur.now; // '' on a card with no line is no change
  if ((next.now || '') === (cur.now || '')) return;
  next.now_by = next.now ? actor : '';
  next.now_at = next.now ? isoLocal(opts.now) : '';
  next.now_lint = next.now ? lintNow(next.now) : '';
}

/** Set the user's push (opts.push), or drop one that no longer holds: the card left todo, was claimed, or moved lane. */
function applyPush({ actor, opts }: CardWrite, next: Task): void {
  if (opts.push) {
    if (!isHumanActor(actor)) throw new HttpError(403, 'only the user can push a card to the front of its lane');
    if (next.status !== 'todo' || next.claimed_by || !next.lane || next.lane === 'none')
      throw new HttpError(409, 'push needs a todo, unclaimed card on a lane', { rule: 'push', status: next.status, lane: next.lane });
    next.pushed = formatPush({ at: isoLocal(opts.now), by: actor, lane: next.lane });
    return;
  }
  const p = parsePush(next.pushed);
  if (next.pushed && (!p || next.status !== 'todo' || next.claimed_by || next.lane !== p.lane)) next.pushed = '';
}

/** The run and its attempt: a new one when the work starts or changes hands, none after a reset. */
function applyRun({ opts, cur }: CardWrite, next: Task, { holder }: Hold): void {
  // A claim (or move to doing) naming the card's current run continues that run: the runner taking its card back.
  const continues = !!opts.run && opts.run === cur.run_id;
  const taken = opts.claim?.op === 'claim' && (holder !== opts.claim.who || !cur.run_id);
  if (!continues && (next.status === 'doing' && cur.status !== 'doing' || taken)) {
    next.run_id = randomUUID();
    next.attempt = String(Number(cur.attempt || 0) + 1);
    next.started_at = isoLocal(startAfter(cur.started_at, opts.now ?? new Date()));
  }
  if (!opts.resetAttempts) return;
  next.reset_epoch = String(Number(cur.reset_epoch || 0) + 1);
  if (!opts.resetAttempts.keepClaim) { next.attempt = '0'; next.run_id = ''; clearClaim(next); }
}

/** started_at is also the run identity job runners check, at 1 s resolution: strictly later than the previous run's, so
 *  repeated restarts within a second never collide. */
function startAfter(previous: string | undefined, now: Date): Date {
  const prev = previous ? Math.floor(Date.parse(previous) / 1000) : NaN;
  return Number.isFinite(prev) && Math.floor(now.getTime() / 1000) <= prev ? new Date((prev + 1) * 1000) : now;
}

/** What a write is, as far as `updated` and the activity log are concerned. */
type WriteKind = 'progress' | 'i18n' | 'files' | 'beat';

function kindOf({ opts, fields, context }: CardWrite): WriteKind {
  const sent = Object.keys(fields);
  if (opts.claim || opts.body !== undefined || context || opts.appendNote?.trim() || opts.appendBlock) return 'progress';
  // The holder's alive beat alone: not progress, and no activity row (src/lib/stage.ts).
  if (!sent.length) return opts.beat && !opts.specFields && !opts.extraFiles && !opts.resetAttempts && !opts.push ? 'beat' : 'progress';
  // A translation-only edit is not progress: it keeps `updated`, so "done in 24h" lists and the digest stay true.
  if (sent.every((k) => (I18N_ONLY as readonly string[]).includes(k))) return 'i18n';
  // So is a write of only the PR file list.
  return sent.every((k) => (TOUCHES_FIELDS as readonly string[]).includes(k)) ? 'files' : 'progress';
}

function applyBody({ actor, opts, cur, fields, context }: CardWrite, next: Task): void {
  if (typeof opts.body === 'string') next.body = opts.body;
  if (context) next.body = applyContext(next.body, context, fields.pr_summary);
  // Keep the block's "PR summary" line in step with the pr_summary field.
  else if (fields.pr_summary !== undefined && fields.pr_summary !== cur.pr_summary && parseContext(next.body)) next.body = applyContext(next.body, {}, fields.pr_summary);
  if (next.status === 'blocked-on-user' && !next.needs_user?.trim() && context?.do) next.needs_user = context.do;
  if (opts.appendNote?.trim()) next.body = appendNote(next.body, `${isoLocal(opts.now).slice(0, 16).replace('T', ' ')} ${actor}: ${opts.appendNote.trim()}`);
}

/** A client renaming the task without new translations: drop the stale ones, so the new title shows everywhere. */
function dropStaleTitles({ cur, fields }: CardWrite, next: Task): void {
  if (fields.title === undefined || fields.title === cur.title) return;
  for (const k of I18N_ONLY) if (fields[k] === undefined && next[k]) next[k] = '';
}

// ---------- the card as this write would leave it ----------

/** The status rules, then the caller's own gate. */
function assertStatusMove({ root, id, actor, opts, cur, fields }: CardWrite, next: Task): void {
  // The user's own Done/Approve/checkbox on the board is the evidence; every other actor needs a PR, log or RESULT.md.
  if (next.status !== cur.status || fields.pr !== undefined || fields.result !== undefined)
    gate(root, id, actor, opts.warnings, () => assertTransition(cur.status, next, { reopen: opts.reopen, forcedClaim: opts.claim?.op === 'claim' && opts.claim.force, humanDone: isHumanActor(actor) }));
  if (opts.statusGate && next.status !== cur.status) opts.statusGate(cur, next);
}

/** Makes the card fit its file and checks it whole; the notes archive when notes moved there. Notes that would push the file
 *  past the limit move, so status, claim, result and note writes never get stuck on a long-lived task. Only a whole-body
 *  replace can still be refused as too big. */
function fitCard({ root, actor, opts, cur, fields, context }: CardWrite, next: Task, block: ReturnType<typeof blockOf> | null): BoardFile | null {
  assertNoForgedUserNote(actor, cur.body, next.body); // before notes move to the archive: judge what this write adds
  const archive = opts.specFields ? null : compactNotes(root, next, block ? blockText(block, block.lines).length : 0); // a spec-field write leaves the body as it is
  if (block) {
    const blockOnly = !Object.keys(fields).length && !opts.claim && opts.body === undefined && !context && !opts.appendNote?.trim();
    fitBlock(next, block, blockOnly, opts.warnings);
  }
  validateOrThrow(next, root, cur.touches_actual || cur.touches_sha ? sizeOf(cur) : cur.bytes, typeof opts.body === 'string');
  return archive;
}

/** Entering review/blocked-on-user (or writing a new context) needs the context block; exempt writers skip the check.
 *  Same-status edits that replace the body or change the PR fields are re-checked too. A release that returns its card to
 *  review skips the rule: a release must always clear the claim. */
function assertContext({ actor, opts, cur, fields, context }: CardWrite, next: Task, releasedToReview: boolean): void {
  const touched = next.status !== cur.status || typeof opts.body === 'string' || fields.pr !== undefined || fields.pr_summary !== undefined;
  if (!context && (!touched || contextExempt(actor, opts.exempt) || releasedToReview)) return;
  const errors = contextErrors(next);
  if (errors.length) throw new HttpError(400, errors.join('; '), { rule: 'context' });
}

// ---------- the commit ----------

/** Commits the card with every record that goes with the write, or returns the card as stored when nothing changed. */
function persist(w: CardWrite, next: Task, kind: WriteKind, moved: (BoardFile | null)[]): Task {
  const { root, id, actor, opts, cur, raw, fields } = w;
  // The commit this write names for the PR it leaves the card on. Naming it again, with nothing else to write, is news when
  // the card reads as being at another one, or none: checks or a review came in between, or the list is of another PR.
  const head = fields.touches_sha ?? '';
  const changes = describeChanges(w, next) || (kind === 'beat' && next.claim_seen !== cur.claim_seen ? 'alive' : '') || (head && !isAt(root, cur, head) ? 'edit touches_sha' : '');
  if (!changes && !opts.extraFiles && !opts.resetAttempts) return cur;
  next.version = String(w.version + 1);
  const entry = activityEntry(w, next, kind, changes, head);
  const serialized = serializeTask(next);
  const prepared = taskFromParsed(parseFrontmatter(serialized), cur.file, Buffer.byteLength(serialized));
  const extraFiles = typeof opts.extraFiles === 'function' ? opts.extraFiles(prepared) : opts.extraFiles ?? [];
  const activity = kind === 'beat' ? '' : activityContent(root, id, entry);
  // Whose the reviews and evidence so far are, and the commit the PR is at (src/lib/pr-links.ts).
  const prLog = prLogFile(root, cur, { next, head, standing: () => provenCommit(root, cur) });
  // A write that carries the handoff summary also records what the card stood on then (src/lib/card-handoff.ts).
  const anchor = fields.summary !== undefined && (next.summary || cur.summary) ? summaryAnchorFile(root, next, activity, actor, entry.at, opts.decisionSnapshot, prLog[0]?.content) : null;
  commitFiles(root, [
    { rel: cur.file, content: serialized },
    ...(kind === 'beat' ? [] : [{ rel: activityRelPath(id), content: activity }]),
    ...(anchor ? [anchor] : []),
    ...prLog,
    ...moved.filter((f) => f !== null),
    ...extraFiles,
    ...unblockedFiles(root, cur, next, actor, opts.now),
  ], `${actor}: ${id} ${changes}`, { [cur.file]: raw });
  return readTask(root, id);
}

function activityEntry({ actor, opts, cur, fields }: CardWrite, next: Task, kind: WriteKind, changes: string, head: string): Activity {
  const note = opts.appendNote?.trim(), moved = next.status !== cur.status;
  const derived = moved ? 'status' : note && !Object.keys(fields).length ? 'note' : kind === 'i18n' ? 'i18n' : changes === 'edit now' ? 'now' : 'edit';
  const action = opts.housekeeping ? 'rename' : opts.action ?? derived;
  const entry: Activity = { at: isoLocal(opts.now), actor, action, note: note || (action === 'edit' ? changes.replace(/^edit /, '') : action === 'now' ? next.now || 'now cleared' : '') };
  if (moved) { entry.from = cur.status; entry.to = next.status; }
  if (head || (next.touches_sha ?? '') !== (cur.touches_sha ?? '')) entry.touches_sha = head;
  return entry;
}

/** What the write changed, as the commit message says it; '' when nothing did. */
function describeChanges({ cur, fields, opts, context }: CardWrite, next: Task): string {
  const parts: string[] = [];
  if (cur.status !== next.status) parts.push(`status ${cur.status} -> ${next.status}`);
  if (opts.claim?.op === 'claim') parts.push(`claimed by ${next.claimed_by}`);
  else if (opts.claim?.op === 'release' && cur.claimed_by) parts.push('released');
  for (const k of Object.keys(fields) as (keyof TaskFields)[]) {
    if (k === 'status' || k === 'started_at') continue;
    if (cur[k] !== next[k]) parts.push(k);
  }
  if (context && next.body !== cur.body) parts.push('context');
  const specChanged = (Object.keys(opts.specFields ?? {}) as (keyof SpecFields)[]).filter((k) => JSON.stringify(cur[k] ?? null) !== JSON.stringify(next[k] ?? null));
  if (specChanged.length) parts.push(specChanged.includes('spec_state') ? `spec_state ${next.spec_state}` : specChanged.join(', '));
  if ((cur.pushed || '') !== (next.pushed || '')) parts.push(next.pushed ? 'pushed' : 'push cleared');
  if ((typeof opts.body === 'string' && opts.body !== cur.body) || opts.appendNote?.trim() || opts.appendBlock) parts.push(opts.appendNote ? 'note' : 'body');
  if (!parts.length) return '';
  const s = parts.join(', ');
  return oneLine(s.startsWith('status') ? s : 'edit ' + s, 100);
}

/** A row in the log of each card whose last open dependency this write finishes. */
export function unblockedFiles(root: string, cur: Task | null, next: Task, actor: string, now?: Date): BoardFile[] {
  if (next.status !== 'done' || cur?.status === 'done') return [];
  const tasks = loadBoard(root).tasks;
  const statuses = new Map(tasks.map((t) => [t.id, t.status]));
  statuses.set(next.id, 'done');
  return tasks.filter((t) => t.id !== next.id && t.status === 'todo' && depsOf(t).includes(next.id) && depsOf(t).every((id) => statuses.get(id) === 'done'))
    .map((t) => ({ rel: activityRelPath(t.id), content: activityContent(root, t.id, { at: isoLocal(now), actor, action: 'unblocked', note: `dependencies complete: ${next.id}` }) }));
}
