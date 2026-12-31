// How a run ends without a PR to hand back: its work is saved, its outcome told, its claim released and its worktree removed, in that
// order (settle). Every way out of a build goes through here, or through hand-back.ts once the draft PR is open.
import { cardReply, isRefusal } from './board-replies.ts';
import { type FlowEnv } from './flow-env.ts';
import { clearWorktree, keepLocal, saveWork } from './keep-work.ts';
import { MAX_OUTCOME_NOTE } from './outcome-history.ts';
import { oneLine } from './proc.ts';
import { FENCED, isFinal, releaseRun, runOwner, WILL_RETRY } from './run-claim.ts';
import { gitOk } from './run-git.ts';
import { endRecord, saveRecord } from './run-record.ts';
import { type HistoryRow, type RunRecord } from './runner-state.ts';
import { readParkKey } from './skip-park.ts';
import { closeRepoView } from './spec-flow.ts';
import { messageOf } from './unknown.ts';

/** Remove the run's worktree or spec view, or keep what it alone holds and log where. */
export async function dropWorktree(env: FlowEnv, card: string, r: RunRecord): Promise<string> {
  if (!r.repo || !r.dir) return '';
  const kept = r.kind === 'spec' ? await closeRepoView(r.repo, r.dir) : await clearWorktree({ repo: r.repo, dir: r.dir, card, machine: r.machine });
  if (kept) env.log(`${card}: ${kept}`);
  return kept;
}

/** Give the card back for one failed or stopped attempt. Order matters: the build's work is saved first (keep-work.ts;
 *  once per run, and whatever happens to it the card still goes back), then the outcome of THIS run (it counts toward the
 *  retry cap only when `count`), then a release that names the run. Both carry where the work is. If the board cannot be
 *  reached, the record stays with `pending` and the next look or a restart tries again: the first decision then stands, whatever is
 *  asked for now. `ownsBranch` false: the caller found the card lost, or could not ask, so the work stays on this Mac whatever the
 *  board says now. `note`: the whole release note, in place of the usual one; `skipped`: why the card is parked. `writer`: a process that
 *  may still write in the worktree: nothing in it is saved, moved or removed. Returns true when the board confirmed. */
export async function settle(env: FlowEnv, card: string, r: RunRecord, why: string, counts: boolean, { outcome: ends, ownsBranch = true, note, skipped, writer: mayWrite }: { outcome?: HistoryRow['outcome']; ownsBranch?: boolean; note?: string; skipped?: string; writer?: number } = {}): Promise<boolean> {
  const again = !!r.pending; // this release was tried before
  if (!r.pending) {
    r.phase = 'releasing';
    r.pending = { reason: why, count: counts, ...(ends ? { outcome: ends } : {}), ...(ownsBranch ? {} : { lost: true }), ...(note ? { note } : {}), ...(mayWrite ? { writer: mayWrite } : {}) };
    const { phase, pending } = r;
    env.update((s) => {
      if (s.running[card]) Object.assign(s.running[card], { phase, pending });
      if (skipped) (s.parked ??= {})[card] = { key: '', why: skipped, at: r.since }; // with the decision: a runner that dies now still knows
    });
  }
  const { reason, count, outcome = count ? 'released' : 'error', writer } = r.pending;
  if (writer) r.saved = `The worktree stays on ${r.machine} at ${r.dir}, as it is: process ${writer} may still write in it. Stop that process, or move the folder away; until then ${r.machine} starts no build of this card.`;
  if (r.saved === undefined && r.kind !== 'spec' && r.repo && r.base) {
    // A run that lost the card (a runner back from the dead, say) leaves the branch to the run that holds it now.
    const lost = !!r.pending.lost || await runOwner(env, card, r) === 'lost';
    // Its uncommitted files still stay on this Mac, set aside.
    r.saved = lost ? await keepLocal(r.repo, r.dir, r.machine) : await saveWork({ repo: r.repo, dir: r.dir, branch: r.branch, base: r.base, card, machine: r.machine, reason, gitleaks: env.which('gitleaks') });
    const saved = r.saved;
    env.update((s) => { if (s.running[card]) s.running[card].saved = saved; });
    if (saved) env.log(`${card}: ${saved}`);
  }
  const where = r.saved ? ` ${r.saved}` : '';
  if (count) {
    try {
      // Sent again under the same job when it is not confirmed: the board then answers with the outcome it stored.
      const after = cardReply(await env.api('POST', `/api/tasks/${card}/outcome`, { state: 'failed', note: oneLine(`${oneLine(`runner: ${reason}`, 600)}${where}`, MAX_OUTCOME_NOTE), evidence: [r.log], job: r.job, run_id: r.run_id, attempt: r.attempt }));
      if (after?.id !== card || !after.status || after.status === 'doing') { env.log(`${card}: outcome not recorded yet (${WILL_RETRY})`); return false; }
    } catch (e) {
      if (!isRefusal(e) || !await isFinal(env, card, r, e)) { env.log(`${card}: outcome not recorded yet (${messageOf(e)}); will retry`); return false; }
      env.log(`${card}: outcome refused: ${messageOf(e)}`);
    }
  }
  if (!await releaseRun(env, card, r, r.pending.note ?? `claim: #${r.job} closed (runner: ${oneLine(reason, 200)}). The runner gave the card back: ${oneLine(reason, 400)}.${where} Log: ${r.log}`, again)) return false;
  // Whatever `saved` says (it may be from before a restart, or tell of a save that failed), the worktree goes only when
  // nothing is lost with it. Commits stay on the local branch too; only a branch with nothing beyond its base is deleted.
  const kept = writer ? '' : await dropWorktree(env, card, r);
  if (writer && r.kind !== 'spec') env.update((s) => { (s.writers ??= {})[card] = { dir: r.dir, pid: writer }; });
  if (!writer && r.kind !== 'spec' && r.repo && r.dir && r.base && gitOk(r.repo, 'merge-base', '--is-ancestor', `refs/heads/${r.branch}`, r.base)) gitOk(r.repo, 'branch', '-D', r.branch);
  env.log(`${card}: released (${reason})${count ? '; attempt counted' : ''}`);
  if (count && r.kind !== 'spec' && !r.pending.told_breaker) {
    saveRecord(env, card, r, { pending: { ...r.pending, told_breaker: true } });
    const elapsedMs = Math.max(0, Date.now() - (Date.parse(r.since) || Date.now()));
    await env.onFailure?.(card, reason, elapsedMs).catch((e: unknown) => env.log(`${card}: breaker update skipped (${oneLine(messageOf(e), 160)})`));
  }
  endRecord(env, card, r, outcome, oneLine(reason, r.kind === 'spec' ? 300 : 150), '', kept || r.saved);
  return true;
}

/** A run the board fenced off stops here: nothing more is pushed or handed back, and the attempt does not count. */
export async function fencedStop(env: FlowEnv, card: string, r: RunRecord): Promise<boolean> {
  if (!r.run_id || !env.fenced?.(card, r.run_id)) return false;
  await settle(env, card, r, FENCED, false);
  return true;
}
/** The runner was told to stop: the card goes back and the attempt does not count. */
export async function stoppedStop(env: FlowEnv, card: string, r: RunRecord): Promise<boolean> {
  if (!env.stopping()) return false;
  await settle(env, card, r, 'the runner was stopped', false);
  return true;
}

/** A build that ended `RESULT: skipped <why>` with no commits: the card goes back uncounted and is parked in the runner
 *  state until the card changes (docs/runner.md "Skipped runs park the card"). Not parked when someone else changed the
 *  card during the run; keyed on the next look when the board could not be read now. */
export async function parkSkipped(env: FlowEnv, card: string, r: RunRecord, reason: string): Promise<void> {
  const why = reason.replace(/^skipped:\s*/, '');
  const settled = await settle(env, card, r, reason, false, { outcome: 'skipped', skipped: why });
  const key = settled ? await readParkKey(env.api, card, r.since) : null;
  env.update((s) => { if (key === 'changed') delete s.parked?.[card]; else (s.parked ??= {})[card] = { key: key ?? '', why, at: r.since }; });
  if (key === 'changed') { env.log(`${card}: not parked: the card changed during the run`); return; }
  env.log(`${card}: parked until the card changes (${oneLine(why, 200)})`);
}
