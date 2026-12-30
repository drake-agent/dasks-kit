import { type BoardCall } from './board-replies.ts';
import { type RunnerState, type RunRecord } from './runner-state.ts';
import { type Supervised } from './supervise.ts';
import type { MapView } from './codemap/map.ts';

/** A refusal of the board: its HTTP status and the reply as parsed (refusalOf reads it). */
export class BoardError extends Error {
  status: number; body: unknown;
  constructor(status: number, msg: string, body?: unknown) { super(msg); this.status = status; this.body = body; }
}

export interface FlowEnv {
  kit: string;
  runsDir: string;
  worktreesDir: string;
  machine: string;
  actor: string;
  boardUrl: string;
  /** Extra environment for every agent and helper the run starts (board URL, machine). */
  agentEnv: NodeJS.ProcessEnv;
  /** A board call as `actor`, or as `as` (another name on this machine: the build tool when claiming, the reviewer when
   *  recording its review). */
  api: BoardCall;
  update: (fn: (s: RunnerState) => void) => RunnerState;
  log: (line: string) => void;
  which: (cmd: string) => string | null;
  tickMs: number;
  graceMs: number;
  stopping: () => boolean;
  /** The agent running for a card right now (null when none), so a stop signal can end it. */
  track: (card: string, agent: Supervised | null) => void;
  /** How often a running card's worktree is checked for changes (ms). */
  activityMs?: number;
  /** runner.rethinks: rethink cards one line of cards may get at the review limit (0 = off; unset = 0). */
  rethinks?: number;
  /** The code map of a clone (null = none yet): a claimed card one import from a doing card gets a warning. */
  codemap?: (repo: string) => MapView | null;
  /** How often a build, review or fix phase posts the card's live window (ms; unset or 0 = never). */
  liveMs?: number;
  /** True once the board refused a write of this run (`runId`) as stale (409 stale-run): another run owns the card. */
  fenced?: (card: string, runId: string) => boolean;
  /** Card alarms (src/lib/alarm-park.ts): park a Claude build that ended with `RESULT: alarm <id>`; true = parked. */
  park?: (run: { card: string; session: string; record: RunRecord; title: string; resumes?: number }, result: string) => Promise<boolean>;
  onFailure?: (card: string, reason: string, elapsedMs: number) => Promise<void>;
  onSuccess?: (card: string) => Promise<void>;
}
