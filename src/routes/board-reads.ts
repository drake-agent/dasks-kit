// Reads over the whole board: the board itself, the card list, the queues and reports made from it, and the agent start.
import { claimHeldByAlarm } from '../lib/alarm-store.ts';
import { check } from '../lib/check.ts';
import { boardCollisions } from '../lib/claim-guard.ts';
import { readActivity } from '../lib/collab.ts';
import { commitAfterSend } from '../lib/commit-after-send.ts';
import { digestText } from '../lib/digest.ts';
import { handsOffOn } from '../lib/hands-off.ts';
import { laneList, lanesKey } from '../lib/lanes.ts';
import { holderSeenAt } from '../lib/lease.ts';
import { lessonSummaries } from '../lib/lessons.ts';
import { readMessages, ROLES } from '../lib/messages.ts';
import { milestonesView } from '../lib/milestones.ts';
import { statusRoute } from '../lib/project-status.ts';
import { listProjects } from '../lib/projects.ts';
import { readyQueue } from '../lib/ready.ts';
import { localDate, rollup } from '../lib/rollup.ts';
import { type Task } from '../lib/schema.ts';
import { cardsWithMessages, moveCursor, readCursor, startText } from '../lib/start.ts';
import { stuckReport } from '../lib/stuck.ts';
import { intakeReport } from '../lib/task-fields.ts';
import { etagMatches, filterTaskList, pageTasks, parseTaskQuery, projectTask } from '../lib/task-reads.ts';
import { versionRows, versionTargets } from '../lib/version-mode.ts';
import { HttpError } from '../lib/write-commit.ts';
import { rawActor, startCursorCaller, tokenActor, tokenProjectScope } from './access.ts';
import { lastDoneCached, publicTask, readKey, servedCard, servedCards, stallKey, warmCards } from './card-view.ts';
import { BOARD_REPLY_MS, cachedReply, SECURITY_HEADERS, send, sendReply } from './http.ts';
import { messageOf } from '../lib/unknown.ts';
import { isUnread, replaced } from './open-asks.ts';
import { pageReply } from './page-reply.ts';
import { flagParam, knownGoals, listParam, type ReadRequest, specFactsOf } from './read-request.ts';
import { board, BOOT, cfg, headOf, ROOT, specIndex, TEAM_MODE, version } from './runtime.ts';

/** When the card last moved to done, as an ISO time; null when it never did. */
function doneAt(t: Task): string | null {
  const ms = lastDoneCached(t.id);
  return ms === null ? null : new Date(ms).toISOString();
}
const stuckNow = (now: Date) => stuckReport(board, now, cfg.stuck, replaced);

// ---------- GET /api/board ----------
/** The part of the reply that changes only with the data (or the date, for "late"), and with the config that decides which
 *  lanes are valid (and the hands-off switch, which hides review decisions): worked out once per key. */
function boardBody() {
  const issues = check(board), cards = servedCards(), recent = Date.now() - 7 * 86_400_000, roll = rollup(board);
  return {
    northstar: board.northstar, goals: board.goals,
    // done_at: the move to done (activity), for "done in 24h"; `updated` moves with any note. Only recent cards are read.
    tasks: board.tasks.map((t) => {
      const card = servedCard(t, cards), done = t.status === 'done' && Date.parse(t.updated) > recent ? doneAt(t) : null;
      return done === null ? card : { ...card, done_at: done };
    }),
    links: board.links, rollup: roll, milestones: milestonesView(board, roll, cfg.milestones.criteria).goals,
    check: { errors: issues.errors.length, warnings: issues.warnings.length, issues: [...issues.errors, ...issues.warnings].slice(0, 20) },
    lanes: laneList(),
  };
}
let boardCache: { key: string; version: number; body: ReturnType<typeof boardBody> } | null = null;
const boardKey = () => `${readKey()}|${localDate(new Date())}|${lanesKey()}`;

function boardReply(): string {
  const key = boardKey(), handsOff = handsOffOn(ROOT);
  if (boardCache?.key !== key) boardCache = { key, version, body: boardBody() };
  const now = new Date();
  const team = TEAM_MODE ? {
    team_mode: true,
    owners: cfg.team.owners,
    members: Object.keys(cfg.team.members), // handles only: never a login, name or chat id
    collisions: boardCollisions(ROOT, board.tasks, cfg.projects, board.goals),
  } : {};
  return JSON.stringify(pageReply('GET /api/board', {
    version: boardCache.version, now: now.toISOString(), ...boardCache.body, projects: TEAM_MODE ? listProjects(ROOT, cfg.team) : cfg.projects,
    ...team, hands_off: handsOff, stuck: stuckNow(now),
  }));
}
/** Every open page refetches the board on each change event: the whole reply (and its gzip) is built once per key and
 *  reused for BOARD_REPLY_MS, so a burst of reloads does not stringify and compress it again per tab on the main thread.
 *  `now` and `stuck` may be that old. */
export const getBoard = ({ req, res }: ReadRequest) => sendReply(req, res, () => cachedReply('board', boardKey, BOARD_REPLY_MS, boardReply));

// ---------- GET /api/tasks ----------
/** No query = every task in full; ?status=open|all, fields=, limit/cursor are opt-in (docs/api.md). The tag names the data
 *  exactly: publicTask reads only the board, the spec index and the open asks, and every change to those bumps `version`
 *  (BOOT: version restarts at 1 with the process). */
export function getTasks({ req, res, url }: ReadRequest) {
  const q = url.searchParams, opts = parseTaskQuery(q);
  if ('error' in opts) return send(res, 400, { error: opts.error });
  knownGoals(q);
  const stalls = stallKey();
  const etag = `W/"${BOOT}-${version}${stalls ? `-${stalls}` : ''}"`;
  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, { ETag: etag, Vary: 'Accept-Encoding', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    return res.end();
  }
  res.setHeader('ETag', etag);
  // A whole list (no limit) is built and gzipped once per read key and query, in the reply cache /api/board uses. Only
  // the unfiltered list builds every served card; a filtered one uses that build when it is current, else only its own.
  if (opts.limit === null) {
    const all = !['lane', 'goal', 'milestone', 'kind', 'owner'].some((k) => q.get(k)) && (listParam(q, 'status')?.includes('all') ?? true);
    return sendReply(req, res, () => cachedReply(`tasks?${q.toString()}`, () => `${readKey()}|${q.toString()}`, Infinity, () => {
      const cards = all ? servedCards() : warmCards();
      return JSON.stringify(filterTaskList(board.tasks, q).map((t) => projectTask(cards?.get(t) ?? publicTask(t), opts.fields)));
    }));
  }
  const { page, next } = pageTasks(filterTaskList(board.tasks, q), opts.limit, opts.cursor);
  if (next) res.setHeader('X-Next-Cursor', next);
  const cards = warmCards(); // the shared build only while it is current: a page alone never pays for every card
  return send(res, 200, page.map((t) => projectTask(cards?.get(t) ?? publicTask(t), opts.fields)));
}

// ---------- queues and reports ----------
/** GET /api/claims/dead?hours=<h>: claimed doing/review cards whose holder shows no sign of life (holderSeenAt, the
 *  lease's rule) for more than h hours, by id. */
export function getDeadClaims({ res, url }: ReadRequest) {
  const all = url.searchParams.getAll('hours'), h = all[0] ?? '';
  if (all.length !== 1 || !/^\d+(\.\d+)?$/.test(h) || /\s/.test(h) || !(Number.isFinite(Number(h)) && Number(h) > 0)) return send(res, 400, { error: 'hours must be a number > 0' });
  const now = Date.now(), limit = Number(h) * 3600_000;
  const out = [];
  for (const t of board.tasks) {
    if ((t.status !== 'doing' && t.status !== 'review') || !t.claimed_by) continue;
    if (claimHeldByAlarm(ROOT, t, now)) continue; // waiting on its own card alarm, on purpose
    const seen = holderSeenAt(t, readActivity(ROOT, t.id));
    if (!(now - seen > limit)) continue;
    out.push({ id: t.id, status: t.status, claimed_by: t.claimed_by, claimed_at: t.claimed_at ?? '', last_seen: seen ? new Date(seen).toISOString() : '',
      idle_hours: seen ? Math.floor((now - seen) / 3600_000) : null, version: Number(t.version || 0) });
  }
  return send(res, 200, out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
}

export const getStuck = ({ res }: ReadRequest) => send(res, 200, stuckNow(new Date()));
export const getVersions = ({ res }: ReadRequest) => send(res, 200, versionRows(board));
export const getLinks = ({ res }: ReadRequest) => send(res, 200, board.links);
export const getCollisions = ({ res }: ReadRequest) => send(res, 200, { collisions: boardCollisions(ROOT, board.tasks, cfg.projects, board.goals) });

/** GET /api/status and /api/status/<project>. */
export function getStatus({ res, url }: ReadRequest) {
  const now = new Date();
  // Only cards updated in the window can have closed in it, so the activity log is read for few cards (doneAt).
  const r = statusRoute(url.pathname, url.searchParams, { board, stuck: stuckNow(now), now, doneAt });
  if (r.status === 200 && !r.type && r.body && typeof r.body === 'object') Object.assign(r.body, { hands_off: handsOffOn(ROOT) });
  return send(res, r.status, r.body, r.type);
}

/** GET /api/ready. Every item carries spec_state and spec_by. Only ready specs by default; ?all=1 (or
 *  ?require_spec_ready=0) is the full queue. all=1 wins over require_spec_ready. */
export function getReady({ req, res, url }: ReadRequest) {
  const q = url.searchParams, limit = Number(q.get('limit') || 0);
  const all = flagParam(q, 'all'), strict = flagParam(q, 'require_spec_ready');
  const scope = tokenProjectScope.get(req);
  const out = readyQueue(board, {
    missing_hours: cfg.stuck.missing_hours, goal: scope ? [scope] : listParam(q, 'goal'), limit: limit > 0 ? limit : undefined,
    spec: specFactsOf, requireSpecReady: !(all === true || strict === false), versionTargets: versionTargets(board.goals),
  });
  return send(res, 200, scope ? maskOutside(out, `${scope}.`) : out);
}
/** The queue as a token of one project may see it: the ids of other projects' cards are left out. */
function maskOutside(out: ReturnType<typeof readyQueue>, own: string): ReturnType<typeof readyQueue> {
  const mask = (ids: string[]) => ids.map((id) => (id.startsWith(own) ? id : '(external)'));
  return {
    ...out,
    cycles: out.cycles.filter((cycle) => cycle.split(' -> ').every((id) => id.startsWith(own))),
    blocked: out.blocked.map((b) => ({ ...b, waiting_on: mask(b.waiting_on), missing: mask(b.missing), cancelled: mask(b.cancelled) })),
    ready: out.ready.map((r) => ({ ...r, depends_on: mask(r.depends_on), ...(r.missing_ignored ? { missing_ignored: mask(r.missing_ignored) } : {}) })),
  };
}

/** GET /api/intake: todo counts by goal, creator, id family, spec state; ?goal=a,b. */
export function getIntake({ res, url }: ReadRequest) {
  const goals = listParam(url.searchParams, 'goal');
  return send(res, 200, intakeReport(goals ? { tasks: board.tasks.filter((t) => goals.includes(t.goal)) } : board, specIndex.facts, new Date()));
}

let digestCache: { key: string; text: string } | null = null;
export function getDigest({ res, url }: ReadRequest) {
  let since = url.searchParams.get('since') || new Date(Date.now() - 24 * 3600_000).toISOString();
  if (Number.isNaN(Date.parse(since))) return send(res, 400, { error: 'since must be an ISO date/time' });
  // Walking git history runs on the request thread: at most the last 7 days.
  const floor = Date.now() - 7 * 24 * 3600_000;
  if (Date.parse(since) < floor) { since = new Date(floor).toISOString(); res.setHeader('X-Dasks-Warning', encodeURIComponent('since clamped to the last 7 days')); }
  // Same HEAD and window (to the minute) = same text: cache it, so repeated calls do not walk history again.
  const key = `${headOf()}|${Date.parse(since)}|${Math.floor(Date.now() / 60_000)}`;
  if (digestCache?.key !== key) digestCache = { key, text: digestText(ROOT, since) };
  return send(res, 200, digestCache.text, 'text/plain; charset=utf-8');
}

// ---------- GET /api/start ----------
/** ?ready=1..20: how many ready cards the start lists. */
function readyCount(q: URLSearchParams): number | undefined {
  const v = q.get('ready');
  if (v === null) return undefined;
  if (!/^\d{1,2}$/.test(v) || Number(v) < 1 || Number(v) > 20) throw new HttpError(400, 'ready must be 1..20');
  return Number(v);
}
/** ?roles=a,b: the message roles the caller answers to; undefined when absent (its default roles). */
function rolesParam(q: URLSearchParams): string[] | undefined {
  if (q.get('roles') === null) return undefined;
  const roles = listParam(q, 'roles') ?? [];
  if (!roles.every((r) => (ROLES as readonly string[]).includes(r))) throw new HttpError(400, `roles must be from ${ROLES.join('|')}`);
  return roles;
}
/** The unread candidates: the messages of every card this caller may see. A card whose messages cannot be read is left out, so its
 *  cursor stays: they are unread next time. */
function messagesInScope(scope: string | undefined) {
  const known = new Set(board.tasks.filter((t) => !scope || t.goal === scope).map((t) => t.id));
  return new Map(cardsWithMessages(ROOT).filter((c) => known.has(c)).flatMap((c) => {
    try { return [[c, readMessages(ROOT, c)] as const]; } catch (e) { if (!isUnread(e)) throw e; console.error(`start: ${messageOf(e)}`); return []; }
  }));
}
/** One-call agent start: rules, unread messages, mine, ready, review, as text lines. Moves the caller's message read
 *  cursor (run/start-cursors/, not git data) unless ?peek=1. */
export function getStart({ req, res, url }: ReadRequest) {
  const who = tokenActor.get(req) ?? rawActor(req), q = url.searchParams;
  if (!who) return send(res, 400, { error: 'start needs the caller (X-Dasks-Actor)' });
  const ready = readyCount(q), roles = rolesParam(q);
  const rules = flagParam(q, 'rules'), peek = flagParam(q, 'peek'), strict = flagParam(q, 'spec_ready');
  const scope = tokenProjectScope.get(req), apps = listParam(q, 'app');
  const out = startText({
    board, actor: who, version, app: scope ? [scope] : apps?.length ? apps : null, strictApp: Boolean(scope), repo: q.get('repo') ?? '',
    rules: rules !== false, ready, roles, requireSpecReady: !!strict, missingHours: cfg.stuck.missing_hours,
    messages: messagesInScope(scope), cursor: readCursor(ROOT, who), lessons: lessonSummaries(ROOT, board), families: cfg.families, spec: specFactsOf,
  });
  // The cursor moves only after the reply was sent in full (a failed send leaves the lines unread), never for ?peek=1
  // or HEAD, and under auth enforce only for a caller whose token proves the name.
  commitAfterSend(res,
    () => { send(res, 200, out.text + '\n', 'text/plain; charset=utf-8'); },
    () => { if (!peek && req.method !== 'HEAD' && startCursorCaller(req, who)) moveCursor(ROOT, who, out.read); });
}
