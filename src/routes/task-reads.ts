import { taskOutcomes, handoffOf } from '../lib/outcome.ts';
import { jobOutcomes } from '../lib/job-outcome.ts';
import http from 'node:http';
import { digestText } from '../lib/digest.ts';
import { closeIds } from '../lib/task-reads.ts';
import { type Activity, readActivity } from '../lib/collab.ts';
import { buildHandoffDelta, buildWorkSummary, dependencies, HIDDEN_ROW, readAnchor, readCardFacts } from '../lib/card-handoff.ts';
import { cardAlarms } from '../lib/alarms.ts'; // card alarms (docs/cards.md "Alarms")
import { goalOf, isClosedStatus, isTaskId, type Task } from '../lib/schema.ts';
import { assertProject, readView, readViewActivity, viewSummaries } from '../lib/views.ts';
import { filterMessages, parseFilter, parseTimeout, participants, readMessages, touch, waitMessages } from '../lib/messages.ts'; // card messages (informational; no gate reads them)
import { DEFAULT_RELEVANT, LESSON_STATUSES, lessonFiles, MAX_TASK_FILES, lessonSummaries, readLessons, relevantLessons } from '../lib/lessons.ts';
import { ideaSummaries, IDEA_STATUSES, readIdeaActivity, readIdeas } from '../lib/ideas.ts';
import { parseVersionParam, readSpec } from '../lib/specs.ts';
import { readReviewRuns } from '../lib/review-runs.ts';
import { itemsProgress, itemsView } from '../lib/items.ts';
import {
  ROOT, tokenIdOf, tokenExpiresMs, headOf, board, version, BOOT, clients, liveWindows, MAX_LISTENERS, MAX_TOKEN_LISTENERS,
  MAX_LISTENERS_PER_TOKEN, MAX_TIMEOUT_MS, type SseEntry, type WaitHandle, type MsgWaitEntry, waitHandles, sseEntryByRes,
  tokenSseMap, tokenWaitMap, tokenMsgWaitMap, tokenLastHeard, tokenOpenCount, totalTokenListeners, markTokenHeard,
  waitTasksPayload, teamListenerAlive, lessonsForTask, liveAsk, publicTask, asksDoc, asksMarkdown,
} from './runtime.ts';
import { send, SECURITY_HEADERS, safeDecode } from './http.ts';
import { humanDecisions } from './human-decisions.ts';
import { rawActor, AUTH_ERROR, tokenProjectScope, tokenCardScope } from './access.ts';

/** May this token read that card? Asked before the board is: a scoped token must not learn even whether a card outside its
 *  scope exists. */
function mayRead(req: http.IncomingMessage, id: string): boolean {
  const project = tokenProjectScope.get(req), only = tokenCardScope.get(req);
  return (!project || goalOf(id) === project) && (!only || id === only);
}
/** The card's activity log as this caller may see it. An `unblocked` row says that every dependency is done and which one
 *  was last, so it is hidden when any of them is outside the token's scope. */
function visibleActivity(req: http.IncomingMessage, t: Task): Activity[] {
  const blind = dependencies(t).some((id) => !mayRead(req, id));
  const hidden = (a: Activity) => a.action === 'unblocked' && (blind || (String(a.note ?? '').match(/[a-z0-9]+\.t-[a-z0-9-]+/g) ?? []).some((id) => !mayRead(req, id)));
  return readActivity(ROOT, t.id).map((a) => (hidden(a) ? HIDDEN_ROW : a));
}
/** What the next one on the card needs (src/lib/card-handoff.ts): the summary against its evidence, and the delta since
 *  the last agent. `t` carries the spec fields as committed. Messages are read here and passed in as information only. */
function cardHandoff(req: http.IncomingMessage, t: Task, activity: Activity[], lastOutcome: ReturnType<typeof taskOutcomes>[number] | null) {
  const { evidence, reviewRuns, pr_head } = readCardFacts(ROOT, t.id);
  const base = { task: t, anchor: readAnchor(ROOT, t), activity, evidence, reviewRuns, pr_head, decisions: humanDecisions(t.id) };
  return {
    work_summary: buildWorkSummary(base),
    handoff_delta: buildHandoffDelta({ ...base, messages: readMessages(ROOT, t.id), ask: liveAsk(t), lastOutcome,
      items: (() => { try { return itemsView(ROOT, t.id).items; } catch { return []; } })(), // an unreadable store: the items route says so
      card: (id) => {
        if (!mayRead(req, id)) return { restricted: true };
        const d = board.tasks.find((x) => x.id === id);
        return d ? { closed: isClosedStatus(d.status), cancelled: d.status === 'cancelled', status: d.status, title: d.title } : null;
      } }),
  };
}

let digestCache: { key: string; text: string } | null = null;
export async function taskReads(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const p = url.pathname;
  const mr = /^\/api\/tasks\/([^/]+)\/(messages|messages\/wait|participants)$/.exec(p);
  if (mr) {
    const id = safeDecode(mr[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    const t = board.tasks.find((t) => t.id === id);
    if (!t) return send(res, 404, { error: 'not found' });
    const who = rawActor(req);
    if (mr[2] === 'participants') {
      return send(res, 200, { card: id, note: 'names are labels, not identities', participants: participants(id, t, readMessages(ROOT, id)) });
    }
    const f = parseFilter(url.searchParams);
    if (mr[2] === 'messages') {
      if (who) touch(id, who);
      const all = readMessages(ROOT, id);
      return send(res, 200, { card: id, last_seq: all.length ? all[all.length - 1].seq : 0, messages: filterMessages(all, f) });
    }
    const timeout = parseTimeout(url.searchParams.get('timeout'));
    const tokId = tokenIdOf.get(req) ?? null;
    const tokExp = tokenExpiresMs.get(req) ?? null;
    if (tokExp && Date.now() >= tokExp) {
      return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: 'expired' });
    }
    if (tokId && tokenOpenCount(tokId) >= MAX_LISTENERS_PER_TOKEN) {
      return send(res, 429, { error: 'too many live connections for this token', max_per_token: MAX_LISTENERS_PER_TOKEN });
    }
    let cutReason: 'revoked' | 'expired' | null = null;
    let abortWait: (() => void) | null = null;
    let msgEntry: MsgWaitEntry | null = null;
    let expireTimer: NodeJS.Timeout | null = null;
    const cleanupMsgWait = () => {
      if (expireTimer) { clearTimeout(expireTimer); expireTimer = null; }
      if (tokId && msgEntry) {
        const s = tokenMsgWaitMap.get(tokId);
        if (s) { s.delete(msgEntry); if (!s.size) tokenMsgWaitMap.delete(tokId); }
        msgEntry = null;
      }
    };
    if (tokId) {
      markTokenHeard(tokId);
      msgEntry = {
        tokenId: tokId,
        revoke: () => {
          if (cutReason) return;
          cutReason = 'revoked';
          cleanupMsgWait();
          abortWait?.();
        },
        expire: () => {
          if (cutReason) return;
          cutReason = 'expired';
          cleanupMsgWait();
          abortWait?.();
        },
      };
      let s = tokenMsgWaitMap.get(tokId);
      if (!s) { s = new Set(); tokenMsgWaitMap.set(tokId, s); }
      s.add(msgEntry);
      if (tokExp) {
        const armExpire = () => {
          if (!msgEntry || cutReason) return;
          const rem = tokExp - Date.now();
          if (rem <= 0) { msgEntry.expire(); return; }
          expireTimer = setTimeout(() => {
            if (Date.now() >= tokExp) msgEntry?.expire();
            else armExpire();
          }, Math.min(rem, MAX_TIMEOUT_MS));
          expireTimer.unref?.();
        };
        armExpire();
      }
    }
    const got = await waitMessages(ROOT, id, f, timeout, who, (fn) => {
      abortWait = fn;
      res.on('close', fn);
    });
    cleanupMsgWait();
    if (res.destroyed) return;
    if (!cutReason && tokId) {
      const live = teamListenerAlive(tokId, Date.now());
      if (live !== 'ok') cutReason = live;
    }
    if (cutReason) {
      return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: cutReason, ...(cutReason === 'revoked' ? { revoked: true } : { expired: true }) });
    }
    if (tokId) markTokenHeard(tokId);
    const all = readMessages(ROOT, id);
    return send(res, 200, { card: id, last_seq: all.length ? all[all.length - 1].seq : 0, timed_out: got.length === 0, task_correlated: false, messages: got });
  }
  // Card spec store: the current spec or ?version=N.
  const sg = /^\/api\/tasks\/([^/]+)\/spec$/.exec(p);
  if (sg) {
    const id = safeDecode(sg[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    const version = parseVersionParam(url.searchParams.get('version'));
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    return send(res, 200, readSpec(ROOT, id, version));
  }
  // A card's live window (memory only, src/lib/live-window.ts): the running agent's latest steps and worktree diff.
  const lg = /^\/api\/tasks\/([^/]+)\/live$/.exec(p);
  if (lg) {
    const id = safeDecode(lg[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    return send(res, 200, liveWindows.get(id));
  }
  // Review run records: every stored pass in append order, answers included.
  const rg = /^\/api\/tasks\/([^/]+)\/review-runs$/.exec(p);
  if (rg) {
    const id = safeDecode(rg[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    return send(res, 200, { card: id, passes: readReviewRuns(ROOT, id) });
  }
  const m = /^\/api\/tasks\/([^/]+)$/.exec(p);
  if (m) {
    const id = safeDecode(m[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id', expected: '<goal>.t-<slug>, e.g. demo.t-hello', hint: 'list ids with GET /api/tasks?fields=id' });
    const t = board.tasks.find((t) => t.id === id);
    if (!t) return send(res, 404, { error: 'not found', close: closeIds(id, board.tasks.map((x) => x.id)), hint: 'list ids with GET /api/tasks?fields=id' });
    const handoff = handoffOf(t.body);
    // ?log=N: only the newest N activity entries (agents read the summary plus these; MCP get_task asks for 8).
    const logQ = url.searchParams.get('log');
    if (logQ !== null && !/^\d{1,2}$/.test(logQ)) return send(res, 400, { error: 'log must be 0..50' });
    const log = visibleActivity(req, t), all = log.filter((a) => a !== HIDDEN_ROW);
    const n = logQ === null ? 50 : Math.min(Number(logQ), 50);
    const activity = n ? all.slice(-n) : [];
    const items_progress = itemsProgress(ROOT, id); // only when the card has items
    const card = publicTask(t), outcomes = taskOutcomes(ROOT, id);
    return send(res, 200, { ...card, ...cardHandoff(req, { ...t, spec_state: card.spec_state, blocked_by: card.blocked_by, block_note: card.block_note }, log, outcomes.at(-1) ?? null),
      activity, activity_total: all.length, activity_omitted: all.length - activity.length, outcomes, routes: outcomes.flatMap((o) => o.route ? [o.route] : []), handoff, lessons: lessonsForTask(t.goal, handoff), ...(items_progress ? { items_progress } : {}), alarms: (() => { try { return cardAlarms(ROOT, id); } catch { return []; } })() });
  }
  const jo = /^\/api\/jobs\/([^/]+)\/outcomes$/.exec(p);
  if (jo) return send(res, 200, jobOutcomes(ROOT, safeDecode(jo[1])));
  if (p === '/api/asks') return send(res, 200, asksDoc());
  if (p === '/asks.md') return send(res, 200, asksMarkdown(asksDoc()), 'text/markdown; charset=utf-8');
  if (p === '/api/views') return send(res, 200, viewSummaries(ROOT, board));
  const v = /^\/api\/views\/([^/]+)$/.exec(p);
  if (v) {
    const app = safeDecode(v[1]);
    assertProject(board, app);
    return send(res, 200, { ...readView(ROOT, app), url: `/p/${app}`, activity: readViewActivity(ROOT, app, 10) });
  }
  if (p === '/api/ideas') return send(res, 200, ideaSummaries(ROOT, board));
  const iv = /^\/api\/ideas\/([^/]+)$/.exec(p);
  if (iv) {
    const app = safeDecode(iv[1]);
    assertProject(board, app);
    const st = url.searchParams.get('status');
    const want = st ? st.split(',').map((s) => s.trim()).filter(Boolean) : null;
    if (want && !want.every((s) => (IDEA_STATUSES as readonly string[]).includes(s))) return send(res, 400, { error: `status must be ${IDEA_STATUSES.join('|')}` });
    const f = readIdeas(ROOT, app);
    return send(res, 200, { ...f, ideas: want ? f.ideas.filter((i) => want.includes(i.status)) : f.ideas, url: `/p/${app}`, activity: readIdeaActivity(ROOT, app, 10) });
  }
  if (p === '/api/lessons') return send(res, 200, lessonSummaries(ROOT, board));
  const lv = /^\/api\/lessons\/([^/]+)$/.exec(p);
  if (lv) {
    const app = safeDecode(lv[1]);
    assertProject(board, app);
    const st = url.searchParams.get('status');
    const want = st ? st.split(',').map((s) => s.trim()).filter(Boolean) : null;
    if (want && !want.every((s) => (LESSON_STATUSES as readonly string[]).includes(s))) return send(res, 400, { error: `status must be ${LESSON_STATUSES.join('|')}` });
    const f = readLessons(ROOT, app);
    // ?files=a,b and/or ?limit=N: the relevant live lessons (closest files first), as a task read gets them.
    const files = url.searchParams.get('files');
    const lim = url.searchParams.get('limit');
    if (files !== null || lim !== null) {
      const n = lim === null ? DEFAULT_RELEVANT : Number(lim);
      if (!Number.isInteger(n) || n < 1 || n > 50) return send(res, 400, { error: 'limit must be 1..50' });
      // status filters before ranking, so `limit` counts only lessons of the asked status
      return send(res, 200, { ...f, lessons: relevantLessons(want ? { ...f, lessons: f.lessons.filter((l) => want.includes(l.status)) } : f, lessonFiles(files ?? '', MAX_TASK_FILES), n) });
    }
    return send(res, 200, { ...f, lessons: want ? f.lessons.filter((l) => want.includes(l.status)) : f.lessons });
  }
  if (p === '/api/links') return send(res, 200, board.links);
  if (p === '/api/digest') {
    let since = url.searchParams.get('since') || new Date(Date.now() - 24 * 3600_000).toISOString();
    if (Number.isNaN(Date.parse(since))) return send(res, 400, { error: 'since must be an ISO date/time' });
    // Walking git history runs on the request thread: at most the last 7 days.
    const floor = Date.now() - 7 * 24 * 3600_000;
    if (Date.parse(since) < floor) { since = new Date(floor).toISOString(); res.setHeader('X-Dasks-Warning', encodeURIComponent('since clamped to the last 7 days')); }
    // Same HEAD and window (to the minute) = same text: cache it, so repeated calls do not walk history again.
    const dkey = `${headOf()}|${Date.parse(since)}|${Math.floor(Date.now() / 60_000)}`;
    if (digestCache?.key !== dkey) digestCache = { key: dkey, text: digestText(ROOT, since) };
    return send(res, 200, digestCache.text, 'text/plain; charset=utf-8');
  }
  if (p === '/api/wait') {
    if (req.method === 'HEAD') return send(res, 200, {});
    const tokId = tokenIdOf.get(req) ?? null;
    const tokExp = tokenExpiresMs.get(req) ?? null;
    if (tokExp && Date.now() >= tokExp) {
      return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: 'expired' });
    }
    const rawCard = (url.searchParams.get('card') ?? '').trim();
    const rawProj = (url.searchParams.get('project') ?? '').trim();
    if (rawCard && !isTaskId(rawCard)) return send(res, 400, { error: 'bad card id' });
    if (rawProj && !/^[a-z][a-z0-9]{0,23}$/.test(rawProj)) return send(res, 400, { error: 'bad project id' });
    if (rawCard && rawProj && rawCard.split('.')[0] !== rawProj) return send(res, 400, { error: 'card does not belong to project' });
    const scopedCard = tokenCardScope.get(req) || '';
    const scopedProj = tokenProjectScope.get(req) || '';
    if (scopedProj && rawCard && rawCard.split('.')[0] !== scopedProj) {
      return send(res, 403, { error: AUTH_ERROR['mismatch'], rule: 'auth', reason: 'scope-denied' });
    }
    const effCard = scopedCard || rawCard;
    const effProject = scopedProj || rawProj;
    const sinceRaw = url.searchParams.get('since');
    if (sinceRaw !== null && !/^\d{1,9}$/.test(sinceRaw)) return send(res, 400, { error: 'since must be a non-negative integer' });
    const since = sinceRaw !== null ? Number(sinceRaw) : version;
    const toRaw = url.searchParams.get('timeout');
    if (toRaw !== null && !/^\d{1,3}$/.test(toRaw)) return send(res, 400, { error: 'timeout must be an integer in seconds (1..120)' });
    const timeoutSec = Math.min(120, Math.max(1, toRaw !== null ? Number(toRaw) : 60));
    if (tokId) markTokenHeard(tokId);
    if (since < version) {
      return send(res, 200, { ok: true, version, boot: BOOT, changed: true, tasks: waitTasksPayload(effProject, effCard) });
    }
    if (tokId && tokenOpenCount(tokId) >= MAX_LISTENERS_PER_TOKEN) {
      return send(res, 429, { error: 'too many live connections for this token', max_per_token: MAX_LISTENERS_PER_TOKEN });
    }
    if (tokId && totalTokenListeners() >= MAX_TOKEN_LISTENERS) {
      return send(res, 503, { error: 'too many agent listeners' });
    }
    if (clients.size + waitHandles.size >= MAX_LISTENERS) return send(res, 503, { error: 'too many listeners' });
    const cleanup = (h: WaitHandle, keepHeard: boolean) => {
      if (h.done) return false;
      h.done = true;
      clearTimeout(h.timer);
      if (h.expireTimer) clearTimeout(h.expireTimer);
      waitHandles.delete(h);
      if (h.tokenId) {
        const s = tokenWaitMap.get(h.tokenId);
        if (s) { s.delete(h); if (!s.size) tokenWaitMap.delete(h.tokenId); }
        if (keepHeard) markTokenHeard(h.tokenId);
      }
      return true;
    };
    const handleObj: WaitHandle = {
      res,
      tokenId: tokId,
      expiresMs: tokExp,
      project: effProject,
      card: effCard,
      done: false,
      expireTimer: null,
      timer: setTimeout(() => {
        const now = Date.now();
        if (handleObj.expiresMs && now >= handleObj.expiresMs) { handleObj.expire(); return; }
        const live = teamListenerAlive(handleObj.tokenId, now);
        if (live === 'revoked') { handleObj.revoke(); return; }
        if (live === 'expired') { handleObj.expire(); return; }
        if (!cleanup(handleObj, true)) return;
        send(res, 200, { ok: true, version, boot: BOOT, changed: false, timeout: true });
      }, timeoutSec * 1000),
      wake: () => {
        if (handleObj.expiresMs && Date.now() >= handleObj.expiresMs) { handleObj.expire(); return; }
        if (!cleanup(handleObj, true)) return;
        send(res, 200, { ok: true, version, boot: BOOT, changed: true, tasks: waitTasksPayload(effProject, effCard) });
      },
      revoke: () => {
        if (!cleanup(handleObj, false)) return;
        send(res, 401, { error: 'token revoked', rule: 'auth', reason: 'revoked', revoked: true });
      },
      expire: () => {
        if (!cleanup(handleObj, false)) return;
        if (handleObj.tokenId) tokenLastHeard.delete(handleObj.tokenId);
        send(res, 401, { error: 'token expired', rule: 'auth', reason: 'expired', expired: true });
      },
    };
    handleObj.timer.unref?.();
    if (tokExp) {
      const rem = tokExp - Date.now();
      if (rem <= timeoutSec * 1000) {
        handleObj.expireTimer = setTimeout(() => handleObj.expire(), Math.max(0, rem));
        handleObj.expireTimer.unref?.();
      }
    }
    waitHandles.add(handleObj);
    if (tokId) {
      let s = tokenWaitMap.get(tokId);
      if (!s) { s = new Set(); tokenWaitMap.set(tokId, s); }
      s.add(handleObj);
    }
    req.on('close', () => { cleanup(handleObj, false); });
    return;
  }
  if (p === '/api/events') {
    const tokId = tokenIdOf.get(req) ?? null;
    const tokExp = tokenExpiresMs.get(req) ?? null;
    if (tokExp && Date.now() >= tokExp) {
      return send(res, 401, { error: AUTH_ERROR['revoked'], rule: 'auth', reason: 'expired' });
    }
    if (tokId && tokenOpenCount(tokId) >= MAX_LISTENERS_PER_TOKEN) {
      return send(res, 429, { error: 'too many live connections for this token', max_per_token: MAX_LISTENERS_PER_TOKEN });
    }
    if (tokId && totalTokenListeners() >= MAX_TOKEN_LISTENERS) {
      return send(res, 503, { error: 'too many agent listeners' });
    }
    if (clients.size + waitHandles.size >= MAX_LISTENERS) return send(res, 503, { error: 'too many listeners' });
    let wasCut = false;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', ...SECURITY_HEADERS });
    res.write(`retry: 3000\nevent: hello\ndata: ${JSON.stringify({ version, boot: BOOT })}\n\n`);
    clients.add(res);
    let sseEntry: SseEntry | null = null;
    if (tokId) {
      markTokenHeard(tokId);
      const removeSse = () => {
        clients.delete(res);
        if (sseEntry?.expireTimer) { clearTimeout(sseEntry.expireTimer); sseEntry.expireTimer = null; }
        const s = tokenSseMap.get(tokId);
        if (s && sseEntry) { s.delete(sseEntry); if (!s.size) tokenSseMap.delete(tokId); }
      };
      sseEntry = {
        res,
        tokenId: tokId,
        cardScope: tokenCardScope.get(req) ?? '',
        projectScope: tokenProjectScope.get(req) ?? '',
        expiresMs: tokExp,
        expireTimer: null,
        markCut: () => { wasCut = true; },
        expire: () => {
          if (wasCut) return;
          wasCut = true;
          removeSse();
          tokenLastHeard.delete(tokId);
          try { res.write(`event: expired\ndata: ${JSON.stringify({ expired: true })}\n\n`); } catch { /* ignore */ }
          try { res.end(); } catch { /* ignore */ }
        },
      };
      if (tokExp) {
        const armExpire = () => {
          if (!sseEntry || wasCut) return;
          const rem = tokExp - Date.now();
          if (rem <= 0) { sseEntry.expire(); return; }
          sseEntry.expireTimer = setTimeout(() => {
            if (Date.now() >= tokExp) sseEntry?.expire();
            else armExpire();
          }, Math.min(rem, MAX_TIMEOUT_MS));
          sseEntry.expireTimer.unref?.();
        };
        armExpire();
      }
      sseEntryByRes.set(res, sseEntry);
      let s = tokenSseMap.get(tokId);
      if (!s) { s = new Set(); tokenSseMap.set(tokId, s); }
      s.add(sseEntry);
    }
    req.on('close', () => {
      clients.delete(res);
      if (tokId && sseEntry) {
        if (sseEntry.expireTimer) { clearTimeout(sseEntry.expireTimer); sseEntry.expireTimer = null; }
        const s = tokenSseMap.get(tokId);
        if (s) { s.delete(sseEntry); if (!s.size) tokenSseMap.delete(tokId); }
        if (!wasCut) markTokenHeard(tokId);
      }
    });
    return;
  }
  return send(res, 404, { error: 'not found' });
}
