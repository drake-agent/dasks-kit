// A reviewed build leaves this Mac: a secret scan of its commits, one more look whether the run still holds the card, then the push
// and the draft PR. Nothing is pushed unless each step before it passed.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { TOOL_NAME } from './agent-command.ts';
import { type FlowEnv } from './flow-env.ts';
import { MERGE_DIFFS, scannedClean } from './gitleaks-output.ts';
import { type HumanStep } from './human-steps.ts';
import { pushableBranch } from './keep-work.ts';
import { oneLine } from './proc.ts';
import { FENCED, runOwner } from './run-claim.ts';
import { settle, stoppedStop } from './run-end.ts';
import { git } from './run-git.ts';
import { saveRecord } from './run-record.ts';
import { type ReviewResult } from './run-review.ts';
import { followUpsEdit, prBody } from './runner-pr-body.ts';
import { type RunRecord } from './runner-state.ts';
import { messageOf } from './unknown.ts';

/** A PR left by an earlier attempt: its follow-ups are brought up to date, and a card stopped at the review limit puts
 *  it back to draft. False when that draft step failed: the card must not be handed back as a draft. A failed edit of the
 *  follow-ups is only logged. */
function updateOpenPr(env: FlowEnv, card: string, dir: string, pr: string, rv: ReviewResult): boolean {
  const gh = (...args: string[]) => spawnSync('gh', args, { cwd: dir, encoding: 'utf8', timeout: 60_000 });
  if (rv.blocked) {
    const undo = gh('pr', 'ready', pr, '--undo');
    if (undo.status !== 0) { env.log(`${card}: ${pr} not put back to draft: ${oneLine(undo.stderr || undo.stdout || String(undo.error), 200)}`); return false; }
  }
  if (!rv.followUps.length) return true;
  const body = gh('pr', 'view', pr, '--json', 'body', '-q', '.body');
  const next = body.status === 0 ? followUpsEdit(body.stdout, rv.followUps) : null;
  if (body.status === 0 && next === null) return true; // the PR already lists these follow-ups: no edit call
  const edit = next !== null ? gh('pr', 'edit', pr, '--body', next) : body;
  if (edit.status !== 0) env.log(`${card}: follow-ups not added to ${pr}: ${oneLine(edit.stderr || edit.stdout || String(edit.error), 200)}`);
  return true;
}

/** The build to publish. `built`: what the agent said it built, '' when it did not. */
export interface BuiltCard { title: string; built: string; review: ReviewResult; humanSteps: HumanStep[] }
/** Push the run's branch and open its draft PR, or bring the open one up to date: the PR's URL, or null when the run was settled
 *  here instead. */
export async function publish(env: FlowEnv, card: string, r: RunRecord, { title, built, review: rv, humanSteps }: BuiltCard): Promise<string | null> {
  const refuse = async (why: string, count = false) => { await settle(env, card, r, why, count); return null; };
  const { branch, dir } = r;
  saveRecord(env, card, r, { phase: 'pushing' });
  if (!pushableBranch(branch, r.base)) return refuse('refusing to push a default branch');
  const gl = env.which('gitleaks');
  if (!gl) return refuse('gitleaks is not installed (brew install gitleaks); nothing was pushed');
  const scan = spawnSync(gl, ['git', '--no-banner', '--redact', '--log-opts', `${r.base}..${branch} ${MERGE_DIFFS}`, dir], { encoding: 'utf8', timeout: 180_000 });
  // An exit 0 counts only with a scan that read the commits (scannedClean): gitleaks also exits 0 when its git log fails.
  if (scan.status !== 0 || !scannedClean(`${scan.stdout ?? ''}\n${scan.stderr ?? ''}`)) return refuse('gitleaks flagged the new commits (or failed); nothing was pushed', true);
  // The scan made no board request: another run may have claimed the card meanwhile. Ask before the branch or PR moves.
  const owner = await runOwner(env, card, r, true);
  if (owner !== 'held') {
    await settle(env, card, r, owner === 'lost' ? FENCED : 'could not confirm with the board that this run still holds the card; nothing was pushed', false, { ownsBranch: false });
    return null;
  }
  if (await stoppedStop(env, card, r)) return null;
  let pr = '';
  try {
    git(dir, 'push', '-u', 'origin', `refs/heads/${branch}:refs/heads/${branch}`);
    // Only an open PR is this work's: a closed or merged one of an earlier attempt never takes the hand-back to review.
    const have = spawnSync('gh', ['pr', 'view', branch, '--json', 'url,state', '-q', 'select(.state == "OPEN") | .url'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    pr = have.status === 0 ? have.stdout.trim() : '';
    if (pr) {
      if (!updateOpenPr(env, card, dir, pr, rv)) return await refuse(`${pr} could not be put back to draft`, true);
    } else {
      const body = prBody({ summary: built || `Built by ${TOOL_NAME[r.tool]} for ${card}.`, card, note: rv.note, open: rv.open, blocked: rv.blocked, followUps: rv.followUps, skipped: humanSteps.map((s) => `${s.step}${s.why ? `: ${s.why}` : ''}`), actor: env.actor });
      const c = spawnSync('gh', ['pr', 'create', '--draft', '--base', r.base.replace(/^origin\//, ''), '--head', branch, '--title', `${card}: ${title}`.slice(0, 200), '--body', body], { cwd: dir, encoding: 'utf8', timeout: 120_000 });
      if (c.status !== 0) throw new Error(`gh pr create: ${oneLine(c.stderr || c.stdout || String(c.error), 300)}`);
      pr = c.stdout.trim().split('\n').pop() ?? '';
    }
    if (!/^https:\/\/\S+$/.test(pr)) throw new Error(`gh gave no PR URL (${oneLine(pr, 100)})`);
  } catch (e) {
    fs.appendFileSync(r.log, `\n# ${messageOf(e)}\n`);
    return refuse(`push or PR failed: ${messageOf(e)}`);
  }
  return pr;
}
