// What the runner's state file says of a run (runner-state.ts), from its claim to its row in the history. A run without a record
// here is lost when the runner dies, so the record comes first and goes last.
import { type Tool } from './agent-command.ts';
import { type FlowEnv } from './flow-env.ts';
import { oneLine } from './proc.ts';
import { type RunnerConfig } from './runner-settings.ts';
import { countStart, type HistoryRow, type RunRecord } from './runner-state.ts';

/** A time as a log file's name carries it. */
export const logStamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

/** Record a run right after its claim, and count the start: a runner that dies from here on gives the card back at its next start. */
export function startRecord(env: FlowEnv, card: string, r: RunRecord): void {
  env.update((s) => { s.running[card] = r; countStart(s, new Date(r.since), 1); });
}
export function saveRecord(env: FlowEnv, card: string, r: RunRecord, patch: Partial<RunRecord>): void {
  Object.assign(r, patch);
  env.update((s) => { if (s.running[card]) Object.assign(s.running[card], patch); });
}
/** The run is over: its record becomes a row of the history. `detail` is limited on its own; `kept` (where work was kept) is not: the
 *  next person needs the complete recovery path, even on a deeply nested checkout. */
export function endRecord(env: FlowEnv, card: string, r: RunRecord, outcome: HistoryRow['outcome'], detail: string, pr = '', kept = ''): void {
  env.update((s) => {
    delete s.running[card];
    s.history.push({ card, tool: r.tool, started: r.since, ended: new Date().toISOString(), outcome, detail: `${oneLine(detail, 300)}${kept && ` ${kept}`}`, log: r.log, ...(pr ? { pr } : {}) });
    s.history = s.history.slice(-50);
  });
}
/** A tool hit a usage or rate limit: it starts nothing until the time answered, and this run's start does not count. */
export function backOff(env: FlowEnv, r: RunRecord, tool: Tool, cfg: Pick<RunnerConfig, 'backoff_min'>): string {
  const until = new Date(Date.now() + cfg.backoff_min * 60000).toISOString();
  env.update((s) => { s.backoff[tool] = until; countStart(s, new Date(r.since), -1); });
  return until;
}
