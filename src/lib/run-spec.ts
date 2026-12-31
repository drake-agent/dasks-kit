// A spec run of the runner: it writes a card's spec instead of building it (the draft/review loop itself is spec-flow.ts).
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { agentCommand, otherTool, TOOL_NAME, type Tool } from './agent-command.ts';
import { RATE_LIMITED } from './agent-output.ts';
import { cardReply } from './board-replies.ts';
import { type FlowEnv } from './flow-env.ts';
import { oneLine } from './proc.ts';
import { agentPhase } from './run-agent.ts';
import { claim, releaseRun } from './run-claim.ts';
import { dropWorktree, settle, stoppedStop } from './run-end.ts';
import { backOff, endRecord, logStamp, saveRecord, startRecord } from './run-record.ts';
import { SPEC_RETRIES, type SpecPicked } from './runner-schedule.ts';
import { type RunnerConfig } from './runner-settings.ts';
import { type RunRecord } from './runner-state.ts';
import { type AgentRun, openRepoView, repoSource, specLoop } from './spec-flow.ts';
import { messageOf } from './unknown.ts';

export interface SpecRunEnv extends FlowEnv {
  viewsDir: string;
  cacheDir: string;
  families: Record<string, string>;
}

/** One spec run of the runner (docs/specs.md): claim the card as the runner (not as a tool, so neither tool enters the
 *  claim history and the drafter may write its answer key), open a read-only view of the project's default branch, run
 *  the draft/review loop, then give the card back with what happened as its note. Nothing is pushed, no branch is made
 *  and the project's checkout is never written: the spec goes to the board and the note to the card. */
export async function runSpecCard(env: SpecRunEnv, p: SpecPicked, cfg: RunnerConfig, title: string): Promise<void> {
  const { card, drafter, reviewer } = p;
  const t0 = new Date();
  const job = `spec-${randomUUID()}`;
  fs.mkdirSync(env.runsDir, { recursive: true });
  const logFile = path.join(env.runsDir, `${card}-spec-${logStamp(t0)}.log`);
  const claimed = await claim(env, card, job, { note: `claim: #${job} open (runner spec, ${env.machine}, ${drafter} drafts${reviewer ? `, ${reviewer} reviews` : ''})` });
  if (!claimed) return;
  const r: RunRecord = {
    kind: 'spec', tool: drafter, run_id: claimed.run_id, attempt: claimed.attempt, job, machine: env.machine,
    since: t0.toISOString(), deadline: new Date(t0.getTime() + cfg.max_min * 60000).toISOString(), log: logFile,
    touches: [], repo: '', dir: '', branch: '', base: '', start_sha: '', pid: 0, phase: 'speccing',
  };
  startRecord(env, card, r);
  const save = (patch: Partial<RunRecord>) => saveRecord(env, card, r, patch);
  env.log(`${card}: claimed for spec as ${env.actor} (run ${r.run_id}); ${drafter} drafts${reviewer ? `, ${reviewer} reviews` : ', no reviewer here'}; log ${logFile}`);

  const src = repoSource(p.repo);
  let view;
  try {
    if (!src) throw new Error(`project ${p.goal} has no repo`);
    view = openRepoView(src, env.viewsDir, env.cacheDir, card, env.which('gh'), '', save); // where it is, also when a hook fails or this runner dies meanwhile
    save({ base: view.base, start_sha: view.sha });
    fs.appendFileSync(logFile, `# ${card} spec run: read-only view of ${view.label} at ${view.base} (${view.sha}) in ${view.dir}${view.note ? `; ${view.note}` : ''}\n`);
  } catch (e) {
    fs.appendFileSync(logFile, `view: ${messageOf(e)}\n`);
    await settle(env, card, r, `spec run: could not read the project's code: ${messageOf(e)}`, false); return;
  }
  let body = '';
  try { body = cardReply(await env.api('GET', `/api/tasks/${card}?log=0`))?.body ?? ''; } catch { /* the card text stays empty */ }
  const hit: { tool: Tool | null } = { tool: null };
  const run = async (tool: Tool, prompt: string, label: string): Promise<AgentRun> => {
    const res = await agentPhase(env, card, r, cfg, tool, agentCommand(tool, 'spec', { model: cfg.model, prompt, dir: view!.dir, session: randomUUID() }), logFile.replace(/\.log$/, `.${label}.log`));
    if (res.code !== 0 && RATE_LIMITED.test(res.raw)) hit.tool = tool;
    return res;
  };
  let out;
  try {
    out = await specLoop({
      card, title, goal: p.goal, lane: p.lane, cardText: body, view, drafter, author: `${drafter}@${env.machine}`,
      reviewer: reviewer ? { tool: reviewer, actor: `${reviewer}@${env.machine}` } : null,
      noReviewer: env.which(otherTool(drafter)) ? 'Claude and Codex are one model family in this board\'s config (families)' : `only ${TOOL_NAME[drafter]} is installed on ${env.machine}; a Mac with the other harness (or a person) must review it`,
      families: env.families, run, api: env.api, log: env.log,
    });
  } catch (e) {
    await settle(env, card, r, `spec run failed: ${oneLine(messageOf(e), 300)}`, false); return;
  }
  if (await stoppedStop(env, card, r)) return;
  if (hit.tool) {
    const until = backOff(env, r, hit.tool, cfg);
    env.log(`${card}: ${hit.tool} hit a usage or rate limit during the spec run; it waits ${cfg.backoff_min} min (until ${until})`);
  }
  // Failure memory (by the card text's hash): a run that stored nothing and recorded no review counts; any progress clears.
  if (!out.progressed && !hit.tool) {
    const at = new Date().toISOString();
    env.update((s) => { const f = s.spec_failures ??= {}; const prev = f[card]; f[card] = { hash: p.hash ?? '', count: prev && prev.hash === (p.hash ?? '') ? prev.count + 1 : 1, at }; });
    out.note += ` Spec run failed on card text ${(p.hash ?? '').slice(0, 8)}; after ${SPEC_RETRIES} such runs it waits until the card changes.`;
  } else if (out.progressed) env.update((s) => { if (s.spec_failures) delete s.spec_failures[card]; });
  fs.appendFileSync(logFile, `# ${out.note}\n`);
  save({ phase: 'releasing', pending: { reason: out.note, count: false } });
  if (!await releaseRun(env, card, r, `claim: #${job} closed (runner spec). ${out.note} Log: ${logFile}`, false)) return;
  const kept = await dropWorktree(env, card, r);
  env.log(`${card}: ${out.note}`);
  endRecord(env, card, r, out.state === 'ready' ? 'spec-ready' : 'spec-draft', out.note, '', kept);
}
