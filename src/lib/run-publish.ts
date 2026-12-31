// A reviewed build leaves this Mac: a secret scan of its commits, one more look whether the run still holds the card, then the push,
// the draft PR and the hand-back. What is about to be published (the reviewed commit, the PR's text, a mark for it) is in the run's
// record before anything leaves, so a runner that dies in between goes on from there (finishPublish): it pushes only that commit, and
// takes a PR for its own only by the mark. gh or origin not answering is never read as "there is none" once a PR may be there.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { TOOL_NAME } from './agent-command.ts';
import { type FlowEnv } from './flow-env.ts';
import { MERGE_DIFFS, scannedClean } from './gitleaks-output.ts';
import { handBack } from './hand-back.ts';
import { type HumanStep, humanStepLine } from './human-steps.ts';
import { originRef, pushableBranch } from './keep-work.ts';
import { oneLine } from './proc.ts';
import { FENCED, runOwner } from './run-claim.ts';
import { settle, stoppedStop } from './run-end.ts';
import { commitsAfter, git, gitOk } from './run-git.ts';
import { saveRecord } from './run-record.ts';
import { type ReviewResult } from './run-review.ts';
import { followUpsEdit, isMarked, isRunnerBody, prBody } from './runner-pr-body.ts';
import { type PublishIntent, type RunRecord } from './runner-state.ts';
import { fieldsOf, listOf, messageOf, parseJson } from './unknown.ts';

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
  const tip = git(r.repo, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`);
  const scan = spawnSync(gl, ['git', '--no-banner', '--redact', '--log-opts', `${r.base}..${tip} ${MERGE_DIFFS}`, dir], { encoding: 'utf8', timeout: 180_000 });
  // An exit 0 counts only with a scan that read the commits (scannedClean): gitleaks also exits 0 when its git log fails.
  if (scan.status !== 0 || !scannedClean(`${scan.stdout ?? ''}\n${scan.stderr ?? ''}`)) return settle(env, card, r, 'gitleaks flagged the new commits (or failed); nothing was pushed', true);
  // The scan made no board request: another run may have claimed the card meanwhile. Ask before the branch or PR moves.
  const owner = await runOwner(env, card, r, true);
  if (owner !== 'held') return settle(env, card, r, owner === 'lost' ? FENCED : 'could not confirm with the board that this run still holds the card; nothing was pushed', false, { ownsBranch: false });
  if (await stoppedStop(env, card, r)) return true;

  const mark = randomUUID(), summary = oneLine(built || `${commitsAfter(r.repo, r.base, branch)} commit(s) by ${TOOL_NAME[r.tool]}`, 300);
  saveRecord(env, card, r, { publish: {
    at: new Date().toISOString(), tip, base: r.base.replace(/^origin\//, ''), mark, title: `${card}: ${title}`.slice(0, 200),
    body: prBody({ summary: built || `Built by ${TOOL_NAME[r.tool]} for ${card}.`, card, note: rv.note, open: rv.open, blocked: rv.blocked, followUps: rv.followUps, skipped: humanSteps.map((s) => `${s.step}${s.why ? `: ${s.why}` : ''}`), actor: env.actor, mark }),
    follow_ups: rv.followUps, draft: { title, summary, review_note: rv.note, open: rv.open, blocked: rv.blocked, skipped: humanSteps.map(humanStepLine) },
  } });
  return finishPublish(env, card, r, true);
}

/** Where publishing got to: the PR to hand back, a reason to give the card back, or something that did not answer. */
type Step = { pr: string } | { giveUp: string; count?: boolean; ownsBranch?: false } | { later: string };
/** A run that cannot tell for this long what became of its push or PR gives the card back all the same. */
const GIVE_UP_MS = 24 * 3600_000;

/** Go on with what the record says is to be published, from wherever it got to: safe to do again after a restart. `isHeld`: the board
 *  said just now that the run holds the card. */
export async function finishPublish(env: FlowEnv, card: string, r: RunRecord, isHeld = false): Promise<boolean> {
  const p = r.publish!;
  let step = await publishStep(env, card, r, p, isHeld).catch((e: unknown): Step => ({ later: messageOf(e) }));
  if ('later' in step && !(Date.now() - Date.parse(p.at) < GIVE_UP_MS)) step = { giveUp: `gave up publishing after a day: ${step.later}` };
  if ('pr' in step) return handBack(env, card, r, { ...p.draft, pr: step.pr });
  const said = 'later' in step ? step.later : step.giveUp;
  try { fs.appendFileSync(r.log, `\n# ${said}\n`); } catch { /* the log line is optional */ }
  if ('later' in step) { env.log(`${card}: not published yet (${said}); will retry`); return false; }
  return settle(env, card, r, step.giveUp, step.count ?? false, { ownsBranch: step.ownsBranch ?? true });
}

async function publishStep(env: FlowEnv, card: string, r: RunRecord, p: PublishIntent, isHeld: boolean): Promise<Step> {
  const cwd = fs.existsSync(r.dir) ? r.dir : r.repo;
  const notHeld = async (): Promise<Step | null> => {
    const owner = await runOwner(env, card, r, true);
    return owner === 'held' ? null : owner === 'unknown' ? { later: 'the board does not say who holds the card' } : { giveUp: FENCED, ownsBranch: false };
  };
  const stop = isHeld ? null : await notHeld();
  if (stop) return stop;
  const found = p.creating ? findPr(cwd, card, r, p) : null; // before the push: who has our PR may have gone on with its branch
  if (found?.kind === 'unknown') return { later: found.why };
  const isOurs = found?.kind === 'ours' || found?.kind === 'gone';
  if (!isOurs) { const failed = pushTip(cwd, r, p); if (failed) return failed; }
  const now = isOurs ? found : findPr(cwd, card, r, p);
  if (now.kind === 'unknown') return p.creating ? { later: now.why } : { giveUp: `push or PR failed: ${now.why}` };
  if (now.kind !== 'none') return takePr(env, card, r, p, cwd, now);
  const lost = await notHeld(); // the push may have taken minutes
  if (lost) return lost;
  p = { ...p, creating: true };
  saveRecord(env, card, r, { publish: p });
  const c = gh(cwd, ['pr', 'create', '--draft', '--base', p.base, '--head', r.branch, '--title', p.title, '--body', p.body], 120_000);
  const url = c.stdout?.trim().split('\n').pop() ?? '';
  if (c.status === 0 && PR_URL.test(url)) return { pr: url };
  // It may be there all the same: the answer was lost, or cut off by the time limit.
  const after = findPr(cwd, card, r, p), why = `gh pr create: ${oneLine(c.stderr || c.stdout || String(c.error ?? 'no answer'), 300)}`;
  if (after.kind === 'unknown') return { later: `${why}; ${after.why}` };
  if (after.kind !== 'none') return takePr(env, card, r, p, cwd, after);
  return c.status ? { giveUp: `push or PR failed: ${why}` } : { later: why };
}

/** Put the reviewed commit on origin's branch, unless it is there. Null = it is. Never by force. */
function pushTip(cwd: string, r: RunRecord, p: PublishIntent): Step | null {
  const onOrigin = () => { const got = spawnSync('git', ['ls-remote', '--heads', 'origin', `refs/heads/${r.branch}`], { cwd, encoding: 'utf8', timeout: 60_000 }); return got.status === 0 ? got.stdout.split(/\s/)[0] : null; };
  const before = onOrigin();
  if (before === p.tip) return null;
  if (before === null) return { later: 'origin does not answer' };
  let why = '';
  // On from the reviewed commit already: a push would say "up to date", and the PR would show commits nobody reviewed.
  if (before && gitOk(r.repo, 'fetch', '-q', 'origin', `+refs/heads/${r.branch}:${originRef(r.branch)}`) && gitOk(r.repo, 'merge-base', '--is-ancestor', p.tip, before)) return { giveUp: `origin's ${r.branch} has commits after the reviewed ${p.tip.slice(0, 7)}; no PR was opened` };
  try { git(cwd, 'push', 'origin', `${p.tip}:refs/heads/${r.branch}`); } catch (e) { why = messageOf(e); }
  if (why) {
    const after = onOrigin();
    if (after === null) return { later: why };
    if (after !== p.tip) return { giveUp: `push or PR failed: ${why}` };
  }
  gitOk(cwd, 'branch', '-q', `--set-upstream-to=origin/${r.branch}`, r.branch); // a person's own `git push` there then goes to it
  return null;
}

const PR_URL = /^https:\/\/\S+$/;
const gh = (cwd: string, args: string[], timeout = 60_000) => spawnSync('gh', args, { cwd, encoding: 'utf8', timeout, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
/** ours: this run opened it. earlier: open, of an earlier run of the card. theirs: open, somebody else's. gone: this run's, but closed,
 *  merged or moved to another base. */
interface FoundPr { kind: 'ours' | 'earlier' | 'theirs' | 'gone'; pr: string; isDraft: boolean; body: string; state: string }
/** The PR of the run's branch in origin's repo. Only gh's whole list can say that there is none. */
function findPr(cwd: string, card: string, r: RunRecord, p: PublishIntent): FoundPr | { kind: 'none' } | { kind: 'unknown'; why: string } {
  const got = gh(cwd, ['pr', 'list', '--head', r.branch, '--state', 'all', '--limit', '200', '--json', 'url,state,isDraft,body,baseRefName,headRefName,headRepository,headRepositoryOwner']);
  if (got.status !== 0) return { kind: 'unknown', why: `gh pr list: ${oneLine(got.stderr || got.stdout || String(got.error ?? 'no answer'), 300)}` };
  let rows: unknown;
  try { rows = parseJson(got.stdout); } catch { rows = null; }
  if (!Array.isArray(rows)) return { kind: 'unknown', why: 'gh pr list gave no list' };
  const repo = repoOf(git(cwd, 'config', '--get', 'remote.origin.url'));
  const prs = listOf(rows).map((row) => {
    const x = fieldsOf(row), from = `${String(fieldsOf(x.headRepositoryOwner).login ?? '')}/${String(fieldsOf(x.headRepository).name ?? '')}`.toLowerCase();
    return { pr: String(x.url ?? ''), state: String(x.state ?? ''), isDraft: x.isDraft === true, body: String(x.body ?? ''), isHere: x.headRefName === r.branch && (!repo || from === repo), isOnBase: x.baseRefName === p.base };
  }).filter((x) => x.isHere && PR_URL.test(x.pr));
  const own = prs.filter((x) => isMarked(x.body, p.mark)), fits = (x: typeof prs[number]) => x.state === 'OPEN' && x.isOnBase;
  const mine = own.find(fits);
  if (mine) return { ...mine, kind: 'ours' };
  if (own.length) return { ...own[0], kind: 'gone' };
  const other = prs.find(fits);
  return other ? { ...other, kind: isRunnerBody(other.body, card) ? 'earlier' : 'theirs' } : { kind: 'none' };
}
/** owner/name of a remote's URL in lower case, '' for a path on this Mac. */
function repoOf(url: string): string {
  const m = /^(?:[a-z+]+:\/\/[^/]+\/|[^/:]+:)(?:.*\/)?([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m && !/^file:/i.test(url) ? m[1].toLowerCase() : '';
}

/** Hand back a PR that is there. This run's own stays as it is: whoever changed it since did so on purpose. An earlier run's gets this
 *  run's follow-ups, and is a draft again when the review stopped at the limit. Somebody else's is never written to. */
function takePr(env: FlowEnv, card: string, r: RunRecord, p: PublishIntent, cwd: string, { kind, pr, isDraft, body, state }: FoundPr): Step {
  if (kind === 'gone') return { giveUp: `the runner's draft PR ${pr} was ${state === 'OPEN' ? 'moved to another base' : state.toLowerCase()} meanwhile` };
  if (kind === 'ours' || p.updated === pr) return { pr };
  if (kind === 'theirs') {
    if (p.draft.blocked && !isDraft) return { giveUp: `${pr} is not the runner's and could not be put back to draft`, count: true };
    if (p.follow_ups.length) env.log(`${card}: follow-ups not added to ${pr}: it is not the runner's`);
    return { pr };
  }
  if (p.draft.blocked) {
    const undo = gh(cwd, ['pr', 'ready', pr, '--undo']);
    if (undo.status !== 0) { env.log(`${card}: ${pr} not put back to draft: ${oneLine(undo.stderr || undo.stdout || String(undo.error), 200)}`); return { giveUp: `${pr} could not be put back to draft`, count: true }; }
  }
  const next = p.follow_ups.length ? followUpsEdit(body, p.follow_ups) : null; // null: the PR already lists them
  const edit = next === null ? null : gh(cwd, ['pr', 'edit', pr, '--body', next]);
  if (edit && edit.status !== 0) env.log(`${card}: follow-ups not added to ${pr}: ${oneLine(edit.stderr || edit.stdout || String(edit.error), 200)}`);
  saveRecord(env, card, r, { publish: { ...p, updated: pr } }); // from here on it is as this run wants it; what changes later is a person's
  return { pr };
}
