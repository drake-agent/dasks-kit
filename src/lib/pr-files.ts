// The files a PR really changes, read from GitHub and stored on its card (touches-actual.ts says how they are kept).
import { spawnSync } from 'node:child_process';
import { type FlowEnv } from './flow-env.ts';
import { prFilesRoute, SHA_RE } from './touches-actual.ts';
import { fieldsOf, messageOf, parseJson } from './unknown.ts';

/** Store the PR head's real file list on the card (touches_actual + touches_sha, docs/cards.md "touches"), so the board's
 *  claim check holds the files the PR really changes when the card is worked again. Best effort: when GitHub cannot
 *  say, the head moves while it is read, or the board refuses, the card keeps its planned `touches:` and the run goes on. */
export async function recordPrFiles(env: Pick<FlowEnv, 'api' | 'log'>, card: string, pr: string): Promise<void> {
  const route = prFilesRoute(pr);
  if (!route) return;
  const head = () => {
    const v = spawnSync('gh', ['pr', 'view', pr, '--json', 'headRefOid,changedFiles'], { encoding: 'utf8', timeout: 60_000 });
    if (v.status !== 0) return null;
    try {
      const { headRefOid, changedFiles } = fieldsOf(parseJson(v.stdout));
      if (typeof headRefOid !== 'string' || typeof changedFiles !== 'number' || !Number.isSafeInteger(changedFiles) || changedFiles < 0) return null;
      return { sha: headRefOid.toLowerCase(), count: changedFiles };
    } catch { return null; }
  };
  const before = head();
  // A rename changes two paths: its new name and the one it had.
  const list = spawnSync('gh', ['api', '--paginate', route, '--jq', '.[] | .filename + "\\t" + (.previous_filename // "")'], { encoding: 'utf8', timeout: 120_000 });
  const after = head();
  const rows = list.status === 0 ? list.stdout.split('\n').filter(Boolean) : [];
  const why = !before || list.status !== 0 ? 'GitHub did not answer' : !SHA_RE.test(before.sha) || before.sha !== after?.sha ? 'the head moved while it was read' : rows.length !== before.count ? `${rows.length} of ${before.count} files listed` : '';
  if (why) {
    // A list from an older head no longer says what the PR changes: drop it, so the planned line holds.
    env.log(`${card}: ${pr} file list not stored (${why}); its touches line holds`);
    try { await env.api('POST', `/api/tasks/${card}`, { touches_actual: '' }); } catch (e) { env.log(`${card}: the old file list was not cleared (${messageOf(e)})`); }
    return;
  }
  try {
    await env.api('POST', `/api/tasks/${card}`, { touches_actual: rows.flatMap((r) => r.split('\t')).filter(Boolean), touches_sha: before!.sha });
  } catch (e) { env.log(`${card}: ${pr} file list not stored (${messageOf(e)}); its touches line holds`); }
}
