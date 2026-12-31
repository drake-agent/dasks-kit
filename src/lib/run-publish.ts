// A reviewed build leaves this Mac: a secret scan of its commits, one more look whether the run still holds the card, then the push,
// the draft PR and the hand-back. What is about to be published (the reviewed commit, the PR's text, a mark for it, the card as it is)
// is in the run's record before anything leaves, so a runner that dies in between goes on from there (finishPublish): it pushes only
// that commit, once, to the place it was for, and hands its own PR back whatever became of it. Once gh was asked to open the PR, one may
// be there: no error, no silence and no empty list says otherwise, only a day without it.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { TOOL_NAME } from './agent-command.ts';
import { type FlowEnv } from './flow-env.ts';
import { MERGE_DIFFS, scannedClean } from './gitleaks-output.ts';
import { handBack } from './hand-back.ts';
import { handBackFields, isWholeCard } from './hand-back-fields.ts';
import { type HumanStep, humanStepLine } from './human-steps.ts';
import { originRef, pushableBranch } from './keep-work.ts';
import { oneLine } from './proc.ts';
import { FENCED, ownerIn, readCard, runOwner } from './run-claim.ts';
import { settle, stoppedStop } from './run-end.ts';
import { git, gitOk, pushesTo } from './run-git.ts';
import { saveRecord } from './run-record.ts';
import { type ReviewResult } from './run-review.ts';
import { followUpsEdit, prBody } from './runner-pr-body.ts';
import { fateOf, findPr, type FoundPr, gh, isCut, isRejected, originRepo, type PrFate, type PrSearch, prUrlIn, saidBy, viewPr } from './runner-prs.ts';
import { type DraftPr, type PublishIntent, type RunRecord } from './runner-state.ts';
import { messageOf } from './unknown.ts';

/** The build to publish. `built`: what the agent said it built, '' when it did not. */
export interface BuiltCard { title: string; built: string; review: ReviewResult; humanSteps: HumanStep[] }

/** Scan the build, record what is to be published, then publish it and hand the card back. True: the run is over; false: something did
 *  not answer, and its record stays for the next look. */
export async function publish(env: FlowEnv, card: string, r: RunRecord, { title, built, review: rv, humanSteps }: BuiltCard): Promise<boolean> {
  const { branch, dir } = r;
  saveRecord(env, card, r, { phase: 'pushing' });
  if (!pushableBranch(branch, r.base)) return settle(env, card, r, 'refusing to push a default branch', false);
  const gl = env.which('gitleaks');
  if (!gl) return settle(env, card, r, 'gitleaks is not installed (brew install gitleaks); nothing was pushed', false);
  /** Why nothing may be pushed when this is the card, '' when the run holds it. */
  const notHeld = (now: unknown) => ({ held: '', lost: FENCED, unknown: 'could not confirm with the board that this run still holds the card; nothing was pushed' })[ownerIn(env, card, r, now, true)];
  const before = await readCard(env, card); // the scan can take minutes: what differs on the card after it is somebody's edit
  if (notHeld(before)) return settle(env, card, r, notHeld(before), false, { ownsBranch: false });
  const tip = rv.head ?? git(r.repo, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  const scan = spawnSync(gl, ['git', '--no-banner', '--redact', '--log-opts', `${r.base}..${tip} ${MERGE_DIFFS}`, dir], { encoding: 'utf8', timeout: 180_000 });
  // An exit 0 counts only with a scan that read the commits (scannedClean): gitleaks also exits 0 when its git log fails.
  if (scan.status !== 0 || !scannedClean(`${scan.stdout ?? ''}\n${scan.stderr ?? ''}`)) return settle(env, card, r, 'gitleaks flagged the new commits (or failed); nothing was pushed', true);
  // The scan made no board request: another run may have claimed the card meanwhile. Ask before the branch or PR moves.
  const lost = notHeld(await readCard(env, card));
  if (lost) return settle(env, card, r, lost, false, { ownsBranch: false });
  if (await stoppedStop(env, card, r)) return true;

  const mark = randomUUID(), summary = oneLine(built || `${git(r.repo, 'rev-list', '--count', `${r.base}..${tip}`)} commit(s) by ${TOOL_NAME[r.tool]}`, 300), to = pushesTo(dir);
  saveRecord(env, card, r, { publish: {
    at: new Date().toISOString(), ...(to ? { to } : {}), tip, base: r.base.replace(/^origin\//, ''), mark, title: `${card}: ${title}`.slice(0, 200),
    body: prBody({ summary: built || `Built by ${TOOL_NAME[r.tool]} for ${card}.`, card, note: rv.note, open: rv.open, blocked: rv.blocked, followUps: rv.followUps, skipped: humanSteps.map((s) => `${s.step}${s.why ? `: ${s.why}` : ''}`), actor: env.actor, mark }),
    follow_ups: rv.followUps, draft: { title, summary, review_note: rv.note, open: rv.open, blocked: rv.blocked, skipped: humanSteps.map(humanStepLine) },
    ...(isWholeCard(before) ? { card: handBackFields(before) } : {}),
  } });
  return finishPublish(env, card, r, true);
}

/** Where publishing got to: the PR to hand back, a reason to give the card back, or something that did not answer. */
type Step = { pr: string } | { giveUp: string; count?: boolean } | { later: string };
/** A run that cannot tell for this long what became of its push or PR gives the card back all the same. */
const GIVE_UP_MS = 24 * 3600_000;
const isOverdue = (p: PublishIntent) => !(Date.now() - Date.parse(p.at) < GIVE_UP_MS); // also when no time can be read

/** Go on with what the record says is to be published, from wherever it got to: safe to do again after a restart. `isHeld`: the board
 *  said just now that the run holds the card. */
export async function finishPublish(env: FlowEnv, card: string, r: RunRecord, isHeld = false): Promise<boolean> {
  const p = r.publish!, cwd = fs.existsSync(r.dir) ? r.dir : r.repo;
  let step = await publishStep(env, card, r, p, cwd, isHeld).catch((e: unknown): Step => ({ later: messageOf(e) }));
  if ('pr' in step) return handBackPr(env, card, r, p, step.pr);
  if ('later' in step && isOverdue(p)) step = { giveUp: `gave up publishing after a day: ${step.later}` };
  const said = 'later' in step ? step.later : step.giveUp;
  try { fs.appendFileSync(r.log, `\n# ${said}\n`); } catch { /* the log line is optional */ }
  if ('later' in step) { env.log(`${card}: not published yet (${said}); will retry`); return false; }
  // The branch was for this run to push once, and may be somebody's by now, or taken away on purpose: what is left stays on this Mac.
  return settle(env, card, r, step.giveUp, step.count ?? false, { ownsBranch: false });
}

/** A hand-back that did not end goes on. An older runner's record does not say what the review read: it is handed back as it stands. */
export async function resumeHandBack(env: FlowEnv, card: string, r: RunRecord): Promise<boolean> {
  return r.publish ? handBackPr(env, card, r, r.publish, r.handback!.pr) : handBack(env, card, r, r.handback!);
}

/** Hand back a PR that is known, whatever became of it, on each try after a look where its branch is on origin: that is the PR's head,
 *  whatever a list of GitHub still says, and somebody may have moved it. While origin does not answer it waits, for a day at most. What
 *  it says is made of the review as it was recorded, so no try adds to the words of the one before. */
async function handBackPr(env: FlowEnv, card: string, r: RunRecord, p: PublishIntent, pr: string): Promise<boolean> {
  const cwd = fs.existsSync(r.dir) ? r.dir : r.repo, at = originTip(cwd, r.branch);
  if (at === null && !isOverdue(p)) { env.log(`${card}: not handed back yet (origin does not say where ${r.branch} is); will retry`); return false; }
  const repo = originRepo(cwd), fate = repo && fateOf({ cwd, repo, branch: r.branch, card, intent: p }, pr);
  const draft = at === p.tip ? p.draft : notAsReviewed(p.draft, p.tip, at);
  return handBack(env, card, r, { ...(fate ? notAsOpened(draft, fate) : draft), pr });
}

/** The hand-back of a PR that somebody closed, merged or moved to another base: it says so, first of all. */
function notAsOpened(draft: PublishIntent['draft'], fate: PrFate): Omit<DraftPr, 'pr'> & { fate: PrFate } {
  const said = `the PR was ${fate} meanwhile`;
  return { ...draft, fate, review_note: `${said}: ${draft.review_note}`, open: [said, ...draft.open] };
}

/** The hand-back of a PR whose branch somebody moved, or deleted (`at` ''), after the review, or of which origin does not say
 *  where it is (null): it says so, first of all, and calls nothing else reviewed. */
function notAsReviewed(draft: PublishIntent['draft'], tip: string, at: string | null): Omit<DraftPr, 'pr'> {
  const [read, now] = [tip, at ?? ''].map((sha) => sha.slice(0, 7));
  if (at === null) return { ...draft, review_note: `origin did not say where the PR's branch is; the review read ${read}: ${draft.review_note}`, open: [`it is not known whether the PR still is at the reviewed ${read}`, ...draft.open] };
  if (!at) return { ...draft, review_note: `the PR's branch is gone from origin; the review read ${read}: ${draft.review_note}`, open: [`the PR's branch is gone from origin since the review of ${read}`, ...draft.open] };
  return { ...draft, review_note: `not reviewed as it is now: the PR is at ${now}, the review read ${read}. At ${read}: ${draft.review_note}`, open: [`the PR's commits since ${read} have no review`, ...draft.open] };
}

async function publishStep(env: FlowEnv, card: string, r: RunRecord, p: PublishIntent, cwd: string, isHeld: boolean): Promise<Step> {
  const notHeld = async (): Promise<Step | null> => {
    const owner = await runOwner(env, card, r, true);
    return owner === 'held' ? null : owner === 'unknown' ? { later: 'the board does not say who holds the card' } : { giveUp: FENCED };
  };
  const stop = isHeld ? null : await notHeld();
  if (stop) return stop;
  const to = pushesTo(cwd);
  if (p.to !== undefined && to !== p.to) return { giveUp: `origin no longer pushes to where it did at the review, so nothing more was pushed and ${r.branch} stays on this Mac (then ${p.to}, now ${to || 'nowhere'})` };
  const repo = originRepo(cwd), wasAsked = !!p.creating;
  if (!repo) return { giveUp: 'push or PR failed: the URL of origin names no GitHub repo' };
  const search: PrSearch = { cwd, repo, branch: r.branch, card, intent: p }, take = (found: FoundPr) => takePr(env, card, r, search, found);
  if (!wasAsked) { const failed = pushTip(cwd, r, p); if (failed) return failed; }
  const found = findPr(search);
  if (found.kind === 'unknown') return wasAsked ? { later: found.why } : { giveUp: `push or PR failed: ${found.why}` };
  if (found.kind !== 'none') return take(found);
  // Asked before, and no list shows it yet. Asking again is safe, as GitHub opens no second PR of a branch, but only for the reviewed
  // commit, and not for a branch that somebody took away.
  if (wasAsked && originTip(cwd, r.branch) !== p.tip) return { later: `the PR asked for is not to be seen, and origin's ${r.branch} is not at the reviewed ${p.tip.slice(0, 7)}` };
  const lost = await notHeld(); // the push may have taken minutes
  if (lost) return lost;
  saveRecord(env, card, r, { publish: { ...p, creating: true } });
  const c = gh(cwd, ['pr', 'create', '--repo', repo.arg, '--draft', '--base', p.base, '--head', r.branch, '--title', p.title, '--body', p.body], 120_000);
  const url = prUrlIn(`${c.stdout ?? ''}\n${c.stderr ?? ''}`, repo), why = `gh pr create: ${saidBy(c)}`;
  if (c.status === 0 && url) return { pr: url };
  if (c.status === 0 && /https:\/\/\S+\/pull\/\d/.test(c.stdout)) return { giveUp: `gh opened a PR outside ${repo.arg}: ${oneLine(c.stdout, 200)}` };
  // It may be there all the same: the answer was lost, or cut off by the time limit, or names the one that is.
  const named = url ? viewPr(search, url) : null, after = named && named.kind !== 'unknown' && named.kind !== 'none' ? named : findPr(search);
  if (after.kind !== 'unknown' && after.kind !== 'none') return take(after);
  return !wasAsked && isRejected(c) ? { giveUp: `push or PR failed: ${why}` } : { later: after.kind === 'unknown' ? `${why}; ${after.why}` : why };
}

/** Where the run's branch is on origin, '' when it has none, null when origin does not say. */
function originTip(cwd: string, branch: string): string | null {
  const got = spawnSync('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], { cwd, encoding: 'utf8', timeout: 60_000 });
  return got.status === 0 ? got.stdout.split(/\s/)[0] : null;
}
/** Put the reviewed commit on origin's branch, unless it is there. Null = it is. Never by force. */
function pushTip(cwd: string, r: RunRecord, p: PublishIntent): Step | null {
  const before = originTip(cwd, r.branch);
  if (before === p.tip) return null;
  if (before === null) return { later: 'origin does not answer' };
  let why = '';
  // On from the reviewed commit already: a push would say "up to date", and the PR would show commits nobody reviewed.
  if (before && gitOk(r.repo, 'fetch', '-q', 'origin', `+refs/heads/${r.branch}:${originRef(r.branch)}`) && gitOk(r.repo, 'merge-base', '--is-ancestor', p.tip, before)) return { giveUp: `origin's ${r.branch} has commits after the reviewed ${p.tip.slice(0, 7)}; no PR was opened` };
  try { git(cwd, 'push', 'origin', `${p.tip}:refs/heads/${r.branch}`); } catch (e) { why = messageOf(e); }
  if (why) {
    const after = originTip(cwd, r.branch);
    if (after === null) return { later: why };
    if (after !== p.tip) return { giveUp: `push or PR failed: ${why}` };
  }
  gitOk(cwd, 'branch', '-q', `--set-upstream-to=origin/${r.branch}`, r.branch); // a person's own `git push` there then goes to it
  return null;
}

/** Hand back a PR that is there. This run's own stays as it is, also a closed one: whoever changed it since did so on purpose. An
 *  earlier run's gets this run's follow-ups, and is a draft again when the review stopped at the limit. Somebody else's is never written to. */
function takePr(env: FlowEnv, card: string, r: RunRecord, search: PrSearch, { kind, pr, isDraft, body }: FoundPr): Step {
  const { cwd } = search, p = r.publish!;
  if (kind === 'ours' || p.updated === pr) return { pr };
  if (kind === 'theirs') {
    if (p.draft.blocked && !isDraft) return { giveUp: `${pr} is not the runner's and could not be put back to draft`, count: true };
    if (p.follow_ups.length) env.log(`${card}: follow-ups not added to ${pr}: it is not the runner's`);
    return { pr };
  }
  if (p.draft.blocked && !isDraft) {
    const undo = gh(cwd, ['pr', 'ready', pr, '--undo']);
    if (undo.status !== 0) {
      const now = viewPr(search, pr); // its answer may be all that was lost
      if (!('isDraft' in now && now.isDraft)) {
        env.log(`${card}: ${pr} not put back to draft: ${saidBy(undo)}`);
        return isCut(undo) || now.kind === 'unknown' && undo.stderr ? { later: `${pr} is not known to be a draft again` } : { giveUp: `${pr} could not be put back to draft`, count: true };
      }
    }
  }
  const next = p.follow_ups.length ? followUpsEdit(body, p.follow_ups) : null; // null: the PR already lists them
  const edit = next === null ? null : gh(cwd, ['pr', 'edit', pr, '--body', next]);
  if (edit && edit.status !== 0) env.log(`${card}: follow-ups not added to ${pr}: ${saidBy(edit)}`);
  saveRecord(env, card, r, { publish: { ...p, updated: pr } }); // from here on it is as this run wants it; what changes later is a person's
  return { pr };
}
