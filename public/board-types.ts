// The shapes the browser modules share: what the board answers, and the page's own state. Types only: no page loads this file
// and the server does not serve it; the modules name these in JSDoc and `tsc -p tsconfig.browser.json` checks them.
// Each names only the fields a screen reads. board-types-check.ts holds them to the server's own types.
import type { Goal, Link, Milestone, NorthStar, Status, Task } from '../src/lib/schema.ts';

export type Lang = 'en' | 'ko';
/** Values for the {name} slots of a line of UI copy. */
export type Vars = Record<string, string | number | null | undefined>;
/** Anything with a title in one or two languages. */
export interface Titled { title?: string; title_ko?: string; title_en?: string }

// ---------- the board (GET /api/board) ----------
/** A card as served: its version is a number and what the server works out for each read is added. */
export interface Card extends Omit<Task, 'version' | 'bytes' | 'blocked_spec_version' | 'spec_review' | '__present' | '__unknown'> {
  version: number;
  blocked_spec_version?: number;
  /** When it moved to done; only on cards done in the last days. */
  done_at?: string;
  decision_request?: { card: string; revision: number; scope: string; scope_hash: string };
  user_ask?: { id: string; kind: string };
  stage_stall_min?: number; holder_seen?: string;
}
export type { Goal, Link, Milestone, NorthStar, Status };
export interface Roll {
  id?: string; pct: number;
  /** Milestones only. */
  done?: number; total?: number; late?: boolean; needsDate?: boolean;
  /** Goals only. */
  milestones?: Roll[]; version?: { milestone: string; total: number; done: number; ready: boolean };
}
export interface MilestoneView extends Titled {
  id: string; goal: string; status: string; current: boolean; pct: number; done: number; total: number; late: boolean;
  criteria: unknown[]; criteria_met: number; criteria_warnings: string[];
}
export interface StuckItem { id: string; reason: string; age_hours: number; root_blocker?: string; missing?: string[]; missing_ignored?: string[] }
/** A configured project; in team mode with where its approval stands. */
export interface Project extends Titled { id: string; name?: string; why?: string; lifecycle?: string; proposed_by?: string; version?: number }
interface Holder { id: string; display_actor: string }
export interface Board {
  version: number; now: string;
  northstar: NorthStar | null; goals: Goal[]; tasks: Card[]; links: Link[]; projects: Project[]; lanes: readonly string[];
  rollup: { pct: number; goals: (Roll & { id: string; milestones: (Roll & { id: string })[] })[] };
  milestones: { milestones: MilestoneView[] }[];
  hands_off: boolean; stuck?: { items: StuckItem[] };
  team_mode?: boolean; owners?: string[]; members?: string[]; collisions?: { a: Holder; b: Holder }[];
}
/** What the side panel can show. */
export type PanelNode = { kind: 'northstar'; title: string; obj: NorthStar | null } | { kind: 'goal'; title: string; obj: Goal }
  | { kind: 'milestone'; title: string; obj: Milestone } | { kind: 'task'; title: string; obj: Card };

// ---------- one card's own reads ----------
export interface Activity { at: string; actor: string; action: string; from?: string; to?: string; note?: string }
/** The reference one row of the handoff's evidence points at; each kind fills its own fields. */
export interface CoverageRef { sha?: string; pass?: number; verdict?: string; open?: number; head?: string; id?: string; choice?: string; who?: string; revision?: number | null }
export interface Coverage { status: string; covered?: CoverageRef | null; current?: CoverageRef | null }
export type CoverageKind = 'commit' | 'review' | 'decision';
export interface StaleReason { kind: string; code: string; detail: string }
export interface WorkSummary {
  present: boolean; text: string; by: string; at: string; covered_version: number | null; current_version: number;
  state: 'missing' | 'current' | 'partial' | 'stale'; coverage: Record<CoverageKind, Coverage>; stale_reasons: StaleReason[];
}
export interface HandoffChange extends Activity {
  kind: string; id?: string; pass?: number; verdict?: string; open?: number; head?: string; choice?: string; verified?: boolean; checks_failed?: number; seq?: number;
}
export interface HandoffBlocker { kind: string; note?: string; id?: string; state?: string; open?: number; pass?: number; item?: number; name?: string }
export interface HandoffQuestion { kind: string; text: string; from: string; seq?: number }
export interface HandoffDelta {
  last_agent: { actor: string; at: string } | null; from_version: number | null; to_version: number;
  changes_since_last_agent: HandoffChange[]; changes_omitted: number; last_agent_changes: HandoffChange[];
  blockers: HandoffBlocker[]; questions: HandoffQuestion[]; next_responsible: { actor: string | null; role: string; code: string };
}
export interface Handoff { work_summary?: WorkSummary; handoff_delta?: HandoffDelta }
export interface Alarm { at: string; prompt: string; state: string }
export interface CardRead extends Card, Handoff { activity?: Activity[]; alarms?: Alarm[]; alarms_unavailable?: boolean }
export interface Evidence {
  ci_sha?: string; summary?: string; recorded_by?: string; recorded_at?: string;
  checks?: { name: string; status: string; detail?: string }[]; artifacts?: { label: string; url: string }[];
}
export interface LiveWindow {
  run_id: string | null; phase: string | null; updated_at: string | null; seq: number; ended: boolean; diff: string; diff_truncated: boolean;
  steps: { at: string; text: string }[]; files: { path: string; status: string; added: number; deleted: number }[];
}
export interface DelegateRun { id: string; card_id: string; provider: string; provider_label: string; status: string; display_actor: string; pr_url: string; summary: string }
export interface Delegates { enabled: boolean; providers: { id: string; label: string }[]; runs: DelegateRun[] }

// ---------- project pages, summary, triage ----------
export interface MapNode { label: string; label_ko?: string; label_en?: string; milestone?: string; match?: string[]; rest?: boolean }
/** One widget of a project page; which fields it has depends on its type (src/lib/view-config.ts WIDGETS). */
export interface Widget extends Titled {
  type: string; span?: string; auto?: boolean; limit?: number; days?: number; items?: string[]; milestones?: string[]; match?: string[]; nodes?: MapNode[];
  date?: string; time?: string; tz?: string; label?: string; label_ko?: string; label_en?: string;
}
export interface View extends Titled {
  widgets: Widget[]; tagline?: string; tagline_ko?: string; tagline_en?: string; structure?: string; version?: number; updated?: string; updated_by?: string; default?: boolean;
}
export interface Idea extends Titled {
  id: string; note: string; note_ko?: string; note_en?: string; source: string; added_by: string; added_at: string; status: string; promoted_task_id?: string;
}
export interface SummaryCard { id: string; title: string; hours?: number }
export interface Summary {
  at: string; day: string; finished: SummaryCard[]; waiting: Record<'asks' | 'approve' | 'blocked', SummaryCard[]>;
  stuck: { machines: { machine: string; last_seen: string }[]; cards: SummaryCard[] };
  failures: { id: string; note: string }[]; warnings: string[]; skipped?: { id: string; title: string; step: string; why: string }[];
}
export interface TriageItem { id: string; title: string; goal: string; pr: string; ci: string; review: string; why: string }
export interface Triage { stale_days: number; total: number; order: readonly string[]; buckets: Record<string, TriageItem[]> }

// ---------- team tools, session, fleet, asks ----------
export interface TeamToken { id: string; display_actor: string; project_scope: string; note: string; expires_at: string | null; revoked_at: string | null; listening: boolean }
export interface SlackSync { id: string; project_id: string; slack_channel: string; state: string }
/** GET and POST /api/session. */
export interface Session { ok?: boolean; logged_in?: boolean; csrf?: string; member?: string; role?: string; team_mode?: boolean; expires_at?: string; error?: string }
export interface Fleet {
  dead_min: number;
  machines: { machine: string; state: string; last_seen: string; slots: number; harnesses: string[]; cards: string[]; version: string; update?: string; behind: boolean | null }[];
}
export interface Captain { lease: { holder: string; expires_at: string } | null }
export interface CaptainChat { last_seq: number; messages: { from: string; at: string; text: string }[] }
/** effect: one of user-ask.js EFFECTS. */
export interface AskOption { key: string; text: string; effect: string }
/** A question to the user in its fixed shape (user-ask.js validateAsk). */
export interface AskShape {
  kind: string; before?: { quote: string; date: string; ref?: string } | null; wants: string; code?: { behavior: string; at: string } | null;
  options: AskOption[]; rec: { key: string; why: string };
}
/** One open question as the /asks queue lists it. */
export interface AskItem {
  card: string; title: string; app: string; kind: string; asked_at: string; lines: { label: string; value: string }[]; options: AskOption[];
  rec?: { key: string; why: string }; request: { ask: string; revision: number; scope: string };
}

// ---------- requests ----------
/** What the board answers to a read, by its path: the one place a screen's data gets its type. */
export type Reads<P extends string> =
  P extends '/api/board' ? Board
    : P extends '/api/summary' ? { summary: Summary | null }
      : P extends '/api/review-triage' ? Triage
        : P extends `/api/views/${string}` ? View
          : P extends `/api/ideas/${string}` ? { ideas: Idea[] }
            : P extends '/api/team/tokens' ? { tokens?: TeamToken[] }
              : P extends '/api/slack/syncs' ? { syncs?: SlackSync[] }
                : P extends `/api/delegates?card=${string}` ? Delegates
                  : P extends `/api/tasks/${string}/evidence` ? { evidence: Evidence | null }
                    : P extends `/api/tasks/${string}/live` ? LiveWindow
                      : P extends `/api/tasks/${string}/spec` ? { metadata: { version: number } }
                        : P extends `/api/tasks/${string}` ? CardRead
                          : unknown;
/** An edit of a card as sent: the fields it sets, and the rules it goes under. */
export interface CardEdit {
  title?: string; status?: string; owner?: string; lane?: string; priority?: string; needs_user?: string;
  note?: string; if_status?: string; reopen?: boolean; expected_version?: number;
}
/** The part of WriteReply that tells which card is meant and where it stands. */
export interface CardReply { id?: string; version?: unknown; status?: string; lane?: string; body?: string; spec_state?: string }
/** The board's answer to a write before anyone looked: any field may be missing or be of another change. */
export interface WriteReply extends CardReply {
  ok?: boolean; version?: number;
  card?: string; choice?: string; token?: string; connect_prompt?: string; disconnected?: number; accept_command?: string; client_request_id?: string;
  run?: { id?: string; card_id?: string; provider?: string }; sync?: Partial<SlackSync>; project?: { id?: string; title?: string; why?: string; repo?: string };
}
/** The answer to an answer (POST /api/asks/<card>/answer), as unread as WriteReply. */
export interface AnswerReply {
  effect?: string; error?: string; task?: { id?: string; version?: number | string };
  ask?: { id?: string; answer?: { effect?: string; choice?: string; comment?: string } };
}
/** The body of an answer that is no success. */
export interface Refusal { error?: string; rule?: string; login?: boolean; decision?: { choice?: string; scope_hash?: string }; decision_request?: unknown }
/** What a refused or failed request throws. */
export interface BoardError extends Error {
  status?: number; rule?: string | null; data?: Refusal | null;
  /** The write may have landed; the person left before it went out; the login was closed. */
  unconfirmed?: boolean; left?: boolean; cancelled?: boolean;
}

// ---------- the page's own state (app-state.js S) ----------
export interface AppState {
  data: Board | null; shown: Board | null; view: string | null; selected: string | null; expanded: Set<string>;
  scope: string; mode: string; q: string; link: number | null; commenting: string | null;
  pview: View | null; ideas: { ideas: Idea[] } | null; summary: Summary | null; triage: Triage | null;
  panelMode: 'quick' | 'full'; opener: { id?: string; link?: number } | null; keepSelection: boolean;
  more: Set<string>; boardDone: boolean; boardStuck: boolean; archive: boolean;
  prog: { app: string; kind: ProgressKind } | null; folders: Set<string>; drawer: boolean;
  needOpen: Set<string>; rawOpen: Set<string>; todayProjOpen: boolean; answered: { id: string; key: string; title: string; at: number }[];
  composing: boolean; drawLater: boolean;
  teamTool: string | null; teamTokens: TeamToken[]; teamSyncs: SlackSync[]; teamMintedToken: string; teamMintedPrompt: string; teamSyncCmd: string;
}
export type ProgressKind = 'turn' | 'doing' | 'stalled';
