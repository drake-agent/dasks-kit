// One agent at work for a run: a build, a review, a fix or a spec pass, under the card's limits and with its log and live window.
import { agentText } from './agent-output.ts';
import { type Tool } from './agent-command.ts';
import { type FlowEnv } from './flow-env.ts';
import { livePusher } from './live-push.ts';
import { runEnv } from './run-claim.ts';
import { saveRecord } from './run-record.ts';
import { type RunnerConfig } from './runner-settings.ts';
import { type RunRecord } from './runner-state.ts';
import { supervise, worktreeStamp } from './supervise.ts';
import { procStartSec } from './write-commit.ts';

/** One agent phase under the card's limits; the agent is tracked so a stop signal ends it. Past timeout_min the run is
 *  kept while its log or its worktree still changes (docs/runner.md "Limits"). */
export async function agentPhase(env: FlowEnv, card: string, r: RunRecord, cfg: RunnerConfig, tool: Tool, cmd: { cmd: string; args: string[] }, logFile: string) {
  const agent = supervise({
    cmd: cmd.cmd, args: cmd.args, cwd: r.dir, logFile, cardStart: Date.parse(r.since), limits: cfg, tickMs: env.tickMs, graceMs: env.graceMs,
    env: { ...process.env, ...env.agentEnv, ...runEnv(card, r.run_id), DASK_TOOL: tool, DASK_SESSION: 'runner' },
    onStart: (pid) => { const pid_start = procStartSec(pid); env.update((s) => { if (s.running[card]) Object.assign(s.running[card], { pid, pid_start }); }); },
    activity: () => worktreeStamp(r.dir), activityMs: env.activityMs,
    onKept: (idle) => env.log(`${card}: past ${cfg.timeout_min} min and still writing (last change ${Math.floor(idle)} min ago): kept until ${cfg.idle_min} min without a change or ${cfg.max_min} min in all`),
  });
  env.track(card, agent);
  // The card's live window (src/lib/live-push.ts): not for spec runs, which change no worktree.
  const live = r.kind !== 'spec' && env.liveMs ? livePusher({ api: env.api, card, runId: r.run_id || r.job, phase: r.phase, dir: r.dir, base: r.start_sha || 'HEAD', logFile, intervalMs: env.liveMs }) : null;
  const res = await agent.done;
  saveRecord(env, card, r, { pid: 0 }); // it and its group are gone: the number may soon be another program's
  await live?.stop();
  env.track(card, null);
  return { ...res, text: agentText(res.raw) };
}
