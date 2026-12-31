// The types the browser modules share: what the board answers, and the page's own state. Types only: no page loads this file and
// the server does not serve it; the modules name these in JSDoc and `tsc -p tsconfig.browser.json` checks them. What the board
// answers is written down once, in contracts.js, as the check a page runs on it: the types here are read off those checks.
import type * as C from './contracts.js';

export type Lang = 'en' | 'ko';
/** Values for the {name} slots of a line of UI copy. */
export type Vars = Record<string, string | number | null | undefined>;
/** Anything with a title in one or two languages. */
export interface Titled { title?: string; title_ko?: string; title_en?: string }

// ---------- answers and their checks (contracts.js) ----------
/** Where an answer does not fit, as the parts of a path: `.tasks`, `[3]`, `.id`. */
export type Place = string[];
/** Whether a value is a T; tells in `at` where it is not. */
export type Shape<T> = (v: unknown, at?: Place) => v is T;
/** The shape of a field that may be missing. */
export type Optional<T> = Shape<T | undefined> & { optional: true };
export type ShapeOf<S> = S extends (v: unknown, ...rest: never[]) => v is infer T ? T : never;
type MayMiss<F> = { [K in keyof F]: F[K] extends { optional: true } ? K : never }[keyof F];
/** The object whose fields have the shapes F. */
export type ObjectOf<F> = { [K in Exclude<keyof F, MayMiss<F>>]: ShapeOf<F[K]> } & { [K in MayMiss<F>]?: ShapeOf<F[K]> };
/** Whether an answer has its shape and is about what the parts of the path name. */
export type Route<T> = (v: unknown, parts: string[], at?: Place) => v is T;
type Routes = typeof C.ROUTES;
/** Whether the path of a request is one of the route K, part by part: a `:name` takes any one part. */
type Same<P, K> = K extends `${infer A}/${infer KR}` ? (P extends `${infer B}/${infer PR}` ? (Part<B, A> extends true ? Same<PR, KR> : false) : false) : Part<P, K>;
type Part<P, K> = K extends `${infer Q}=:${string}` ? (P extends `${Q}=${string}` ? true : false) : K extends `:${string}` ? (P extends `${string}/${string}` ? false : true) : P extends K ? true : false;
type RouteOf<R> = { [K in keyof Routes]: Same<R, K> extends true ? K : never }[keyof Routes];
/** What the board answers to a request a page makes, by method and path; nothing for one that contracts.js does not have. */
export type Reply<R extends string> = ShapeOf<Routes[RouteOf<R>]>;

// ---------- the board (GET /api/board) ----------
export type Board = ShapeOf<typeof C.board>;
export type Card = ShapeOf<typeof C.card>;
export type Status = Card['status'];
export type Goal = ShapeOf<typeof C.goal>;
export type Milestone = ShapeOf<typeof C.milestone>;
export type NorthStar = ShapeOf<typeof C.northstar>;
export type Link = ShapeOf<typeof C.link>;
export type Project = ShapeOf<typeof C.project>;
export type MilestoneView = ShapeOf<typeof C.milestoneView>;
export type StuckItem = ShapeOf<typeof C.stuckItem>;
/** Progress of a goal or, with the fields after pct, of a milestone. */
export type Roll = { pct: number } & Partial<Omit<GoalRoll, 'pct'> & Omit<GoalRoll['milestones'][number], 'pct'>>;
type GoalRoll = Board['rollup']['goals'][number];
/** What the side panel can show. */
export type PanelNode = { kind: 'northstar'; title: string; obj: NorthStar | null } | { kind: 'goal'; title: string; obj: Goal }
  | { kind: 'milestone'; title: string; obj: Milestone } | { kind: 'task'; title: string; obj: Card };

// ---------- one card's own reads ----------
export type Activity = ShapeOf<typeof C.activity>;
export type CoverageRef = ShapeOf<typeof C.coverageRef>;
export type Coverage = ShapeOf<typeof C.coverage>;
export type StaleReason = ShapeOf<typeof C.staleReason>;
export type WorkSummary = ShapeOf<typeof C.workSummary>;
export type CoverageKind = keyof WorkSummary['coverage'];
export type HandoffChange = ShapeOf<typeof C.handoffChange>;
export type HandoffBlocker = ShapeOf<typeof C.handoffBlocker>;
export type HandoffQuestion = ShapeOf<typeof C.handoffQuestion>;
export type HandoffDelta = ShapeOf<typeof C.handoffDelta>;
export type Alarm = ShapeOf<typeof C.alarm>;
export type CardRead = ShapeOf<typeof C.cardRead>;
export type Handoff = Pick<CardRead, 'work_summary' | 'handoff_delta'>;
export type Evidence = ShapeOf<typeof C.evidence>;
export type LiveWindow = ShapeOf<typeof C.liveWindow>;

// ---------- project pages, summary, triage ----------
export type MapNode = ShapeOf<typeof C.mapNode>;
export type Widget = ShapeOf<typeof C.widget>;
export type View = ShapeOf<typeof C.view>;
export type Idea = ShapeOf<typeof C.idea>;
export type SummaryCard = ShapeOf<typeof C.summaryCard>;
export type Summary = ShapeOf<typeof C.summary>;
export type TriageItem = ShapeOf<typeof C.triageItem>;
export type Triage = ShapeOf<typeof C.triage>;

// ---------- team tools, asks ----------
export type TeamToken = ShapeOf<typeof C.teamToken>;
export type SlackSync = ShapeOf<typeof C.slackSync>;
export type AskItem = ShapeOf<typeof C.askItem>;
/** effect: one of user-ask.js EFFECTS. */
export type AskOption = AskItem['options'][number];
/** A question to the user in its fixed shape (user-ask.js validateAsk). */
export interface AskShape {
  kind: string; before?: { quote: string; date: string; ref?: string } | null; wants: string; code?: { behavior: string; at: string } | null;
  options: AskOption[]; rec: { key: string; why: string };
}

// ---------- requests ----------
/** An edit of a card as sent: the fields it sets, and the rules it goes under. */
export interface CardEdit {
  title?: string; status?: string; owner?: string; lane?: string; priority?: string; needs_user?: string;
  note?: string; if_status?: string; reopen?: boolean; expected_version?: number;
}
/** The card a write came back with, as far as its confirmation reads it. */
export type CardReply = ShapeOf<typeof C.cardReply>;
/** The body of an answer that is no success. */
export type Refusal = ShapeOf<typeof C.refusal>;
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
