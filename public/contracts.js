// What the board answers to its pages, written once: each shape below is the check the page runs on an answer before it uses it,
// and its type is what the page draws from (board-types.ts) and what the server may send (src/routes/page-reply.ts). A shape names
// the fields a page reads; an answer may say more. `opt` is for what the board leaves out, or an older record lacks.
// Pure: no DOM, no requests, no state, no imports.
/** @import { ObjectOf, Optional, Place, Reply, Route, Shape } from './board-types.ts' */

/** Notes where an answer does not fit, the innermost place first; always false.
 *  @param {Place | undefined} at @param {string} place */
const no = (at, place) => { at?.unshift(place); return false; };
/** @type {Shape<string>} */
const text = (v) => typeof v === 'string';
/** @type {Shape<string>} */
const filled = (v) => typeof v === 'string' && v.trim() !== '';
/** @type {Shape<number>} */
const num = (v) => typeof v === 'number' && Number.isFinite(v);
/** A version, a position or a number of things.
 *  @type {Shape<number>} */
const count = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
/** @type {Shape<boolean>} */
const flag = (v) => typeof v === 'boolean';
/** @type {Shape<true>} */
const yes = (v) => v === true;
/** Raw as an agent wrote it; who draws it looks at every part (app-project.js profile).
 *  @type {Shape<unknown>} */
const raw = (_v) => true;
/** @template {string} T
 *  @param {T[]} words @returns {Shape<T>} */
const oneOf = (...words) => {
  /** @type {Shape<T>} */
  const fits = (v) => words.some((w) => w === v);
  return fits;
};
/** @template T
 *  @param {Shape<T>} shape @returns {Shape<T | null>} */
const orNull = (shape) => (v, at) => v === null || shape(v, at);
/** A field that may be missing; one that is there must fit.
 *  @template T
 *  @param {Shape<T>} shape @returns {Optional<T>} */
const opt = (shape) => {
  /** @type {Shape<T | undefined>} */
  const fits = (v, at) => v === undefined || shape(v, at);
  return Object.assign(fits, { optional: /** @type {const} */ (true) });
};
/** @template T
 *  @param {Shape<T>} shape @returns {Shape<T[]>} */
const list = (shape) => {
  /** @type {Shape<T[]>} */
  const fits = (v, at) => Array.isArray(v) && v.every((x, i) => shape(x, at) || no(at, `[${i}]`));
  return fits;
};
/** @type {Shape<object>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
/** Any names, each with the same shape.
 *  @template T
 *  @param {Shape<T>} shape @returns {Shape<Record<string, T>>} */
const record = (shape) => {
  /** @type {Shape<Record<string, T>>} */
  const fits = (v, at) => isObject(v) && Object.entries(v).every(([k, x]) => shape(x, at) || no(at, `.${k}`));
  return fits;
};
/** @template {Record<string, Shape<unknown>>} F
 *  @param {F} fields @returns {Shape<ObjectOf<F>>} */
const obj = (fields) => {
  const parts = Object.entries(fields);
  /** @type {Shape<ObjectOf<F>>} */
  const fits = (v, at) => isObject(v) && parts.every(([k, shape]) => shape(Object.hasOwn(v, k) ? Reflect.get(v, k) : undefined, at) || no(at, `.${k}`));
  return fits;
};

/** The shape, and a rule between its fields; `place` names what breaks the rule.
 *  @template T
 *  @param {Shape<T>} shape @param {(v: T) => boolean} rule @param {string} place @returns {Shape<T>} */
const where = (shape, rule, place) => {
  /** @type {Shape<T>} */
  const fits = (v, at) => shape(v, at) && (rule(v) || no(at, place));
  return fits;
};

// ---------- the board ----------
/** A title in one or two languages. */
const titles = { title: text, title_ko: opt(text), title_en: opt(text) };
const cardFields = {
  id: filled, ...titles, goal: text, milestone: text, owner: text, lane: text, kind: text,
  status: oneOf('todo', 'doing', 'review', 'done', 'blocked-on-user', 'cancelled'),
  priority: text, pr: opt(text), pr_summary: text, result: text, needs_user: text, approvals: text, created: text, updated: text, started_by: text,
  started_at: opt(text), version: count, claimed_by: text, claimed_at: text, claim_seen: opt(text), idea: opt(text), depends_on: opt(text), next_owner: opt(text),
  run_id: opt(text), attempt: opt(text), reset_epoch: opt(text), pushed: opt(text), secrets: opt(text), project: opt(text),
  summary: opt(text), summary_by: opt(text), summary_at: opt(text), now: opt(text), now_by: opt(text), now_at: opt(text), now_lint: opt(text),
  stage: opt(text), stage_at: opt(text), stage_by: opt(text),
  spec_state: text, blocked_by: opt(text), blocked_at: opt(text), block_note: opt(text), blocked_spec_version: opt(count),
  body: text, file: text,
  /** When it moved to done; only on cards done in the last days (GET /api/board). */
  done_at: opt(text),
  decision_request: opt(obj({ card: text, revision: count, scope: text, scope_hash: text })),
  user_ask: opt(obj({ id: text, kind: text })),
  stage_stall_min: opt(num), holder_seen: opt(text),
};
/** A card as served: its version is a number and what the board works out for each read is added. */
export const card = where(obj(cardFields), (c) => !c.decision_request || c.decision_request.card === c.id, '.decision_request.card');
export const milestone = obj({ id: text, ...titles, done_criteria: orNull(list(text)), due: text, status: text });
export const goal = obj({ id: text, ...titles, why: text, owner: text, repo: opt(text), profile: opt(raw), milestones: list(milestone) });
export const northstar = obj({ ...titles, why: text, horizon: text });
export const link = obj({ from: text, to: text, type: text, note: text });
/** A configured project; in team mode with where its approval stands. */
export const project = obj({
  id: text, title: opt(text), title_ko: opt(text), title_en: opt(text), name: opt(text), why: opt(text), lifecycle: opt(text), proposed_by: opt(text), version: opt(count),
});
const milestoneRoll = obj({ id: text, pct: num, done: count, total: count, late: flag, needsDate: flag });
const goalRoll = obj({ id: text, pct: num, milestones: list(milestoneRoll), version: opt(obj({ milestone: text, total: count, done: count, ready: flag })) });
export const milestoneView = obj({
  id: text, goal: text, ...titles, status: text, current: flag, pct: num, done: count, total: count, late: flag, criteria: list(raw), criteria_met: count, criteria_warnings: list(text),
});
export const stuckItem = obj({ id: text, reason: text, age_hours: num, root_blocker: opt(text), missing: opt(list(text)), missing_ignored: opt(list(text)) });
const holder = obj({ id: text, display_actor: text });
export const board = obj({
  version: count, now: text, northstar: orNull(northstar), goals: list(goal), tasks: list(card), links: list(link), projects: list(project), lanes: list(text),
  rollup: obj({ pct: num, goals: list(goalRoll) }), milestones: list(obj({ milestones: list(milestoneView) })), hands_off: flag, stuck: obj({ items: list(stuckItem) }),
  team_mode: opt(flag), owners: opt(list(text)), members: opt(list(text)), collisions: opt(list(obj({ a: holder, b: holder }))),
});

// ---------- one card's own reads ----------
const activityFields = { at: text, actor: text, action: text, from: opt(text), to: opt(text), note: opt(text) };
export const activity = obj(activityFields);
export const alarm = obj({ card: text, at: text, prompt: text, state: text });
/** The reference one row of the handoff's evidence points at; each kind fills its own fields. */
export const coverageRef = obj({
  sha: opt(text), pass: opt(num), verdict: opt(text), open: opt(num), head: opt(text), id: opt(text), choice: opt(text), who: opt(text), revision: opt(orNull(num)),
});
export const coverage = obj({ status: text, covered: orNull(coverageRef), current: orNull(coverageRef) });
export const staleReason = obj({ kind: text, code: text, detail: text });
export const workSummary = obj({
  present: flag, text, by: text, at: text, covered_version: orNull(num), current_version: num, state: oneOf('missing', 'current', 'partial', 'stale'),
  coverage: obj({ commit: coverage, review: coverage, decision: coverage }), stale_reasons: list(staleReason),
});
export const handoffChange = obj({
  ...activityFields, kind: text, id: opt(text), pass: opt(num), verdict: opt(text), open: opt(num), head: opt(text), choice: opt(text), verified: opt(flag), checks_failed: opt(num), seq: opt(num),
});
export const handoffBlocker = obj({ kind: text, note: opt(text), id: opt(text), state: opt(text), open: opt(num), pass: opt(num), item: opt(num), name: opt(text) });
export const handoffQuestion = obj({ kind: text, text, from: text, seq: opt(num) });
export const handoffDelta = obj({
  last_agent: orNull(obj({ actor: text, at: text })), from_version: orNull(num), to_version: num,
  changes_since_last_agent: list(handoffChange), changes_omitted: count, last_agent_changes: list(handoffChange),
  blockers: list(handoffBlocker), questions: list(handoffQuestion), next_responsible: obj({ actor: orNull(text), role: text, code: text }),
});
export const cardRead = where(
  obj({ ...cardFields, activity: list(activity), alarms: list(alarm), alarms_unavailable: opt(flag), outcomes_incomplete: opt(flag), work_summary: workSummary, handoff_delta: handoffDelta }),
  (c) => (!c.decision_request || c.decision_request.card === c.id) && c.alarms.every((a) => a.card === c.id), ' (a part of another card)');
export const evidence = obj({
  card: text, ci_sha: opt(text), summary: opt(text), recorded_by: opt(text), recorded_at: opt(text),
  checks: opt(list(obj({ name: text, status: text, detail: opt(text) }))), artifacts: opt(list(obj({ label: text, url: text }))),
});
export const liveWindow = obj({
  card: text, run_id: orNull(text), phase: orNull(text), updated_at: orNull(text), seq: num, ended: flag, diff: text, diff_truncated: flag,
  steps: list(obj({ at: text, text })), files: list(obj({ path: text, status: text, added: num, deleted: num })),
});
export const delegateRun = obj({ id: filled, card_id: text, provider: text, provider_label: text, status: text, display_actor: text, pr_url: text, summary: text });
export const delegates = obj({ enabled: flag, providers: list(obj({ id: text, label: text })), runs: list(delegateRun) });

// ---------- project pages, summary, triage ----------
export const mapNode = obj({ label: text, label_ko: opt(text), label_en: opt(text), milestone: opt(text), match: opt(list(text)), rest: opt(flag) });
/** One widget of a project page; which fields it has depends on its type (src/lib/view-config.ts WIDGETS). */
export const widget = obj({
  type: text, title: opt(text), title_ko: opt(text), title_en: opt(text), span: opt(oneOf('full', 'half')), limit: opt(num), days: opt(num),
  items: opt(list(text)), milestones: opt(list(text)), match: opt(list(text)), nodes: opt(list(mapNode)),
  date: opt(text), time: opt(text), tz: opt(text), label: opt(text), label_ko: opt(text), label_en: opt(text),
});
export const view = obj({
  app: text, ...titles, tagline: text, tagline_ko: opt(text), tagline_en: opt(text), structure: text, widgets: list(widget), version: count, updated: text, updated_by: text, default: opt(flag),
});
/** note, source, added_at: an idea written by hand may lack them (src/lib/idea-store.ts ideaErrors). */
export const idea = obj({
  id: text, ...titles, note: opt(text), note_ko: opt(text), note_en: opt(text), source: opt(text), added_by: text, added_at: opt(text), status: text, promoted_task_id: opt(text),
});
export const summaryCard = obj({ id: text, title: text, hours: opt(num) });
export const summary = obj({
  at: text, day: text, finished: list(summaryCard), waiting: obj({ asks: list(summaryCard), approve: list(summaryCard), blocked: list(summaryCard) }),
  stuck: obj({ machines: list(obj({ machine: text, last_seen: text })), cards: list(summaryCard) }),
  failures: list(obj({ id: text, note: text })), warnings: list(text),
  /** A summary written before this field has none. */
  skipped: opt(list(obj({ id: text, title: text, step: text, why: text }))),
});
export const triageItem = obj({ id: text, title: text, goal: text, pr: text, ci: text, review: text, why: text });
export const triage = obj({ stale_days: num, total: count, order: list(text), buckets: record(list(triageItem)) });

// ---------- team tools, session, fleet, asks ----------
export const teamToken = obj({ id: text, display_actor: text, project_scope: text, note: text, expires_at: orNull(text), revoked_at: orNull(text), listening: flag });
export const slackSync = obj({ id: filled, project_id: text, slack_channel: text, state: text });
/** Who is logged in, whole: the board names the person (`user` on a board of one) and the token of the session each time. One
 *  that lacks a part would read as another person, and what the first one typed would go. */
const session = { member: filled, role: filled, team_mode: flag, csrf: filled, expires_at: opt(text) };
export const fleet = obj({
  dead_min: num,
  machines: list(obj({
    machine: text, state: text, last_seen: text, slots: num, harnesses: list(text), cards: list(text), version: text, update: opt(text), behind: orNull(flag),
  })),
});
export const captain = obj({ lease: orNull(obj({ holder: text, expires_at: text })) });
const chatMessage = obj({ seq: count, from: text, at: text, text });
const chatRead = obj({ last_seq: count, messages: list(chatMessage) });
/** One open question as the /asks queue lists it. `effect`: one of user-ask.js EFFECTS. */
export const askItem = where(obj({
  card: filled, title: text, app: text, kind: text, asked_at: text, lines: list(obj({ label: text, value: text })), options: list(obj({ key: text, text, effect: text })),
  rec: opt(orNull(obj({ key: text, why: text }))), request: obj({ card: opt(text), ask: text, revision: count, scope: text }),
}), (i) => i.request.card === undefined || i.request.card === i.card, '.request.card');

// ---------- answers to writes ----------
/** The card a write came back with, as far as its confirmation reads it (write-replies.js): any field may be missing, and then
 *  it shows nothing. */
export const cardReply = obj({
  id: filled, version: opt(count), status: opt(text), title: opt(text), owner: opt(text), lane: opt(text), priority: opt(text), needs_user: opt(text), body: opt(text), spec_state: opt(text),
});
const answerReply = obj({
  effect: text, ask: obj({ id: text, answer: obj({ effect: text, choice: text, comment: opt(text) }) }), task: obj({ id: text, version: count }),
});
/** The board's own word that nobody is logged in (a 401). A proxy in front of it answers 401 too, and knows nothing of the login. */
export const loggedOutReply = obj({ login: yes, team_mode: opt(flag) });
/** The body of an answer that is no success: the board always says why, or that nobody is logged in. */
export const refusal = where(obj({
  error: opt(text), rule: opt(text), login: opt(flag), team_mode: opt(flag), decision: opt(obj({ choice: opt(text), scope_hash: opt(text) })), decision_request: opt(raw),
}), (r) => !!r.error || r.login === true, '.error');
/** Refusals of a read that nobody else words this way: no access, and no such card (as every kit since 1.3.0). */
const noAccess = obj({ error: filled, rule: oneOf('auth'), reason: text }), noCard = obj({ error: oneOf('not found'), close: list(text), hint: filled });
/** Whether an answer to a read is surely the board's own no. A proxy says `unauthorized` or `not found` as well, and knows
 *  nothing of what the page shows: such an answer is none.
 *  @param {number | undefined} status @param {unknown} body */
export const isBoardsNo = (status, body) => (status === 401 && loggedOutReply(body)) || (status === 403 && noAccess(body)) || (status === 404 && noCard(body));

/** Where a cloud run has ended; `queued` and `running` have not. */
const ENDED = ['completed', 'failed', 'cancelled'];
/** `of`: whether the answer is about what the path names (its parts in order): a cache or a proxy can answer with another card's.
 *  @template T
 *  @param {Shape<T>} shape @param {(reply: T, ...parts: string[]) => boolean} [of] @returns {Route<T>} */
const route = (shape, of = () => true) => {
  /** @type {Route<T>} */
  const fits = (v, parts, at) => shape(v, at) && (of(v, ...parts) || no(at, ' (of something else)'));
  return fits;
};
const editedCard = route(cardReply, (r, id) => r.id === id);
/** A project's approval or archiving, shown by where the project stands now.
 *  @param {string} lifecycle */
const decidedProject = (lifecycle) => route(obj({ ok: yes, project: obj({ id: text, lifecycle: text, version: count }) }), (r, id) => r.project.id === id && r.project.lifecycle === lifecycle);
/** Every request a page makes, by method and path (`:name` is one part), with what the board answers when it says yes. */
export const ROUTES = {
  'GET /api/board': route(board),
  'GET /api/summary': route(obj({ summary: orNull(summary) })),
  'GET /api/review-triage': route(triage, (r) => r.order.every((b) => Object.hasOwn(r.buckets, b))),
  'GET /api/views/:app': route(view, (r, app) => r.app === app),
  'GET /api/ideas/:app': route(obj({ app: text, ideas: list(idea) }), (r, app) => r.app === app && r.ideas.every((i) => i.id.startsWith(`${app}.`))),
  'GET /api/team/tokens': route(obj({ tokens: list(teamToken) })),
  'GET /api/slack/syncs': route(obj({ syncs: list(slackSync) })),
  'GET /api/delegates?card=:id': route(delegates, (r, id) => r.runs.every((run) => run.card_id === id)),
  'GET /api/tasks/:id': route(cardRead, (r, id) => r.id === id),
  'GET /api/tasks/:id/evidence': route(obj({ card: text, evidence: orNull(evidence) }), (r, id) => r.card === id && (!r.evidence || r.evidence.card === id)),
  'GET /api/tasks/:id/live': route(liveWindow, (r, id) => r.card === id),
  'GET /api/tasks/:id/spec': route(obj({ metadata: obj({ version: count }) })),
  'GET /api/session': route(obj({ logged_in: yes, ...session })),
  // unavailable: open questions whose card the board could not read just now
  'GET /api/asks': route(obj({ items: list(askItem), unavailable: opt(list(obj({ card: filled, error: text }))) })),
  'GET /api/captain': route(captain),
  'GET /api/fleet': route(fleet),
  'GET /api/captain/chat': route(chatRead),
  'GET /api/captain/chat?since=:seq': route(chatRead),

  'POST /api/session': route(obj({ ok: yes, ...session })),
  'POST /api/session/logout': route(obj({ ok: yes })),
  'POST /api/tasks/:id': editedCard,
  'POST /api/tasks/:id/reset-attempts': editedCard,
  'POST /api/tasks/:id/spec/unblock': editedCard,
  'POST /api/tasks/:id/delegate': route(obj({ run: obj({ id: filled, card_id: text, provider: text }), client_request_id: opt(text) }), (r, id) => r.run.card_id === id),
  // a run that ended by itself just before says so here, and is not cancelled
  'POST /api/delegates/:id/cancel': route(obj({ run: obj({ id: text, status: text }) }), (r, id) => r.run.id === id && ENDED.includes(r.run.status)),
  'POST /api/nodes/:id': route(obj({ ok: yes })),
  'POST /api/decisions': route(obj({ card: text, choice: text })),
  'POST /api/asks/:card/answer': route(answerReply, (r, id) => r.task.id === id),
  'POST /api/projects': route(obj({ project: obj({ id: filled, title: text, why: text, repo: opt(text) }) })),
  'POST /api/projects/:id/approve': decidedProject('official'),
  'POST /api/projects/:id/archive': decidedProject('archived'),
  // what the page gives the person to copy and run must be for this very token, and this very sync
  'POST /api/team/tokens': route(obj({ record: obj({ agent_name: text, project_scope: text }), token: filled, connect_prompt: text }), (r) => r.connect_prompt.includes(r.token)),
  'POST /api/team/tokens/:id/revoke': route(obj({ id: text, revoked_at: orNull(text), disconnected: count }), (r, id) => r.id === id && !!r.revoked_at),
  'POST /api/slack/syncs': route(obj({ sync: slackSync, accept_command: text }), (r) => r.accept_command === `/dask sync accept ${r.sync.id}`),
  'POST /api/slack/syncs/:id/stop': route(obj({ sync: obj({ id: text, state: text }) }), (r, id) => r.sync.id === id && r.sync.state === 'paused'),
  'POST /api/captain/chat': route(chatMessage),
};
/** What the event stream (GET /api/events) says: the server's boot id and board version, or the card whose live window moved. */
export const EVENTS = { hello: obj({ boot: text, version: count }), change: obj({ boot: text, version: count }), live: obj({ card: text }) };

/** The routes as patterns; a part of a path is anything but `/`, `?` and `&`. */
const PATTERNS = Object.entries(ROUTES).map(([name, fits]) => ({ re: new RegExp(`^${name.replace('?', '\\?').replace(/:\w+/g, '([^/?&]+)')}$`), fits }));
/** Whether `answer` is one the board gives to `request` ("GET /api/board"): its shape, and about what the path names. `at` tells
 *  where it is not. A request that is not in ROUTES is a mistake in the page, and throws.
 *  @template {string} R
 *  @param {R} request @param {unknown} answer @param {Place} [at] @returns {answer is Reply<R>} */
export function answers(request, answer, at) {
  for (const { re, fits } of PATTERNS) {
    const m = re.exec(request);
    if (m) return fits(answer, m.slice(1).map(decodeURIComponent), at);
  }
  throw new Error(`no answer is written down for ${request}`);
}
