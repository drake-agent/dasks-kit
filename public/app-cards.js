// Rules over cards, the same on every screen: whose turn, what is running or stale, what is archived, sort orders.
import { ago } from './app-html.js';
import { t } from './app-lang.js';
import { AUTH } from './app-session.js';
import { S } from './app-state.js';
import { firstLine } from './app-text.js';

/** What a your-turn card asks, the same rule on every screen. */
export function turnAsk(x) {
  const row = (k) => { const c = ctxOf(x); const r = c && c.rows.find(([key]) => key === k); return r ? String(r[1]).trim() : ''; };
  if (x.status === 'review') return row('Do') || String(x.pr_summary ?? '').trim() || firstLine(x.result).trim();
  return String(x.needs_user ?? '').trim() || row('Do');
}

/** Your turn = blocked-on-user, plus review cards with a non-draft open PR explicitly waiting on the user's OK.
 *  Agent-only review (no user ask / no open PR / draft PR) must not count. */
const waitsOnUser = (x) => typeof x.needs_user === 'string' && x.needs_user.trim().length > 0;
export const hasOpenUserPr = (x) => {
  const pr = typeof x.pr === 'string' ? x.pr.trim() : '';
  if (!/^https?:\/\//i.test(pr)) return false;
  const blob = `${pr} ${x.pr_summary || ''}`;
  if (/\b\[draft\]|\bdraft\s+pr\b/i.test(blob)) return false;
  return true;
};
export const isTurn = (x) => (x.status === 'blocked-on-user'
  || (x.status === 'review' && hasOpenUserPr(x) && waitsOnUser(x)))
  && !(S.data?.team_mode && AUTH.in && AUTH.member && AUTH.member !== 'user' && x.owner && x.owner !== AUTH.member && x.next_owner !== AUTH.member);
/** What the user does with a turn: decide (an open ask, or a choice), approve (a PR or a yes), run (do it yourself).
 *  The words are matched in the card's own text, which may be Korean or English. */
const askKind = (s) => (/승인|허락|허용|확인\s*받|\bapprov|\bOK\b|\ballow\b/i.test(s) ? 'approve'
  : /`[^`]+`|실행하|실행해|터미널|명령|보내|보낸다|요청하|복사해|붙여|설치하세요|\brun\b|\bssh\b|\bbash\b/i.test(s) ? 'run' : 'decide');
export const turnKind = (x) => (x.user_ask ? 'decide' : x.status === 'review' ? 'approve' : askKind(String(x.needs_user ?? '')));
const TURN_KINDS = ['decide', 'approve', 'run'];
/** "Decide 2 · Approve 6 · Do it yourself 17" for a set of your-turn cards (kinds with none left out). */
export const turnParts = (cards) => TURN_KINDS.map((k) => [k, cards.filter((x) => turnKind(x) === k).length]).filter(([, n]) => n).map(([k, n]) => `${t(`turn.${k}`)} ${n}`);
/** Your-turn order: p0 first, then the oldest (longest untouched) first. */
const waitFrom = (x) => { const v = Date.parse(x.updated); return Number.isNaN(v) ? Infinity : v; }; // no date: last in its group
export function byTurn(a, b) {
  return (a.priority === 'p0' ? 0 : 1) - (b.priority === 'p0' ? 0 : 1)
    || waitFrom(a) - waitFrom(b) || a.id.localeCompare(b.id);
}
export const TURN_TOP = 5;
export const turnOf = (tasks) => tasks.filter(isTurn).sort(byTurn);

/** A doing card with no start, claim or heartbeat for this long is shown as "stalled?". */
const STALE_MS = 24 * 3600_000;
/** doingAt: the newest of start, claim and claim heartbeat (else the last update). isRunnerCard: the card runner
 *  (`runner@<machine>`) holds the claim; the board gives its cards back when its heartbeat stops. */
export const isStale = (x) => x.status === 'doing' && !isRunnerCard(x) && Date.now() - Date.parse(doingAt(x)) > STALE_MS, doingAt = (x) => [x.started_at, x.claimed_at, x.claim_seen].filter((at) => Number.isFinite(Date.parse(at))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || x.updated, isRunnerCard = (x) => /^runner@/.test(x.claimed_by || '');
/** How long a doing card has been doing: from started_at (else its claim, else its last update). */
export const doingFor = (x) => ago(x.started_at || x.claimed_at || x.updated);
export const runningOrder = (a, b) => (isStale(a) ? 1 : 0) - (isStale(b) ? 1 : 0)
  || (Date.parse(doingAt(a)) || 0) - (Date.parse(doingAt(b)) || 0);

// ---------- Context block: the "## Context" section of the task body, "Label: text" lines in any language ----------
export function ctxOf(x) {
  const m = /(^|\n)## Context[ \t]*\n([\s\S]*?)(?=\n## |$)/.exec(x.body || '');
  if (!m) return null;
  const out = { rows: [] };
  for (const line of m[2].split('\n')) {
    const k = /^([^:]{1,10}):\s*(.*)$/.exec(line.trim());
    if (!k) { if (line.trim() && out.rows.length) out.rows[out.rows.length - 1][1] += ' ' + line.trim(); continue; }
    out.rows.push([k[1], k[2]]);
  }
  return out;
}

// ---------- Today ----------
// Today lists your turn in the same order as Home (turnOf: p0, then the longest wait).
export function needsYou() { return turnOf(S.data.tasks); }
export function byPrio(a, b) { return a.priority.localeCompare(b.priority) || b.updated.localeCompare(a.updated); }

/** Running cards older than this are flagged as possibly stalled. */
export const STUCK_MS = () => 6 * 3600_000;
export const PRIO_RANK = { p0: 0, p1: 1, p2: 2, p3: 3 };

// ---------- Archive (old done, cancelled) ----------
const ARCHIVE_MS = 7 * 86400000;
/** Archived = cancelled, or done more than 7 days ago (by its last update). Hidden unless the toggle is on. */
export function isArchived(x) {
  if (x.status === 'cancelled') return true;
  return x.status === 'done' && Date.now() - Date.parse(x.updated) > ARCHIVE_MS;
}
export function visibleTasks(tasks) { return S.archive ? tasks : tasks.filter((x) => !isArchived(x)); }
export function pageTasks(app) { return visibleTasks(S.data.tasks.filter((x) => x.goal === app)); }

export const ST_ORDER = { 'blocked-on-user': 0, review: 1, doing: 2, todo: 3, done: 4, cancelled: 5 };
export const appTasks = (app) => S.data.tasks.filter((x) => x.status !== 'cancelled' && x.goal === app);
// Your turn per project (goal tiles, project pages): the same rule as everywhere else (isTurn), not every review card.
export const needsOf = (tasks) => turnOf(tasks);
export const runningOf = (tasks) => tasks.filter((x) => x.status === 'doing').sort((a, b) => (a.started_at || a.updated).localeCompare(b.started_at || b.updated));
export const matches = (x, words) => words.some((w) => `${x.id} ${x.title} ${x.title_ko || ''} ${x.title_en || ''}`.toLowerCase().includes(String(w).toLowerCase()));
export const byOpen = (a, b) => ST_ORDER[a.status] - ST_ORDER[b.status] || byPrio(a, b);
export const msState = (m, r) => (r.pct >= 100 || m.status === 'done' ? 'done' : m.status === 'blocked' || r.late ? 'blocked' : m.status === 'active' ? 'active' : 'planned');
