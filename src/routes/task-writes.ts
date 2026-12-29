import { recordOutcome, resetAttempts, jobEndRel, runOutcome } from '../lib/outcome.ts';
import { recordJobOutcome } from '../lib/job-outcome.ts';
import { taskEvidence } from '../lib/transitions.ts';
import http from 'node:http';
import path from 'node:path';
import { loadConfig } from '../lib/config.ts';
import { parseHeartbeat } from '../lib/fleet.ts';
import { remoteShown } from '../lib/backup.ts';
import { runOf } from '../lib/run-fence.ts';
import { cardCriterionWarning, milestoneCriteriaCheck } from '../lib/milestones.ts';
import { addGoal, addMilestone } from '../lib/node-add.ts';
import { createTaskOrIdea, type CreateOpts, readTask, updateNode, updateTask, withRepoLock } from '../lib/write.ts';
import { alarmWrite } from '../lib/alarm-routes.ts';
import { type Task, isTaskId, cardOwner } from '../lib/schema.ts';
import { writeView } from '../lib/views.ts';
import { postMessage } from '../lib/messages.ts'; // card messages (informational; no gate reads them)
import { addLesson, promoteLessonToGuardrail, updateLesson } from '../lib/lessons.ts';
import { addIdea, promoteIdea, updateIdea } from '../lib/ideas.ts';
import { bearerOf, checkToken } from '../lib/auth.ts';
import { acquireLease, assertLeaseHeld, releaseLease, renewLease } from '../lib/leases-store.ts';
import { resolveRunnerConfig } from '../lib/runner-config.ts';
import { isHumanActor, isOwner } from '../lib/team.ts';
import { checkTeamToken } from '../lib/team-tokens.ts';
import { readEvidence } from '../lib/evidence.ts';
import { assertSpecSize, parseSpecPut, writeSpec } from '../lib/specs.ts';
import { appendReviewRun, parseReviewRun } from '../lib/review-runs.ts';
import { blockSpec, reviewSpec, unblockSpec } from '../lib/spec-state.ts';
import { createAsk } from '../lib/asks.ts';
import { askText, conflictsSection, pickAsk, validateAsk } from '../../public/user-ask.js';
import { reportItem, seedItems } from '../lib/items.ts';
import { assertTouchesFree, boardCollisions, findTouchesOverlaps, repoKey } from '../lib/claim-guard.ts';
import { buildStage, handsOffMove, handsOffNote, handsOffOn, personOnly } from '../lib/hands-off.ts';
import {
  type Body, parseCardAction, parseChat, parseLease, parseLeaseCheck, parseNodePatch, parseOutcomeOrFail,
  parseResetAttempts, parseTaskPatch, versionOf,
} from '../lib/bodies.ts';
import * as boardFiles from '../lib/board-files.ts';
import {
  ROOT, cfg, TEAM_MODE, tokenOwnerMember, board, specIndexGuard, clients, liveWindows, sseEntryByRes,
  disconnectTokenListeners, teamListenerAlive, reloadAfterWrite, publicTask,
} from './runtime.ts';
import { send, safeDecode } from './http.ts';
import { fleet, lease, chat, releasePr, backup, backupNow, alarmCtx, slackBridge } from './services.ts';
import { humanDecisions } from './human-decisions.ts';
import {
  setWarningHeader, writeOpts, bool, whoOf, assertCardLeaseAllowsWrite, requireBoardHuman, rawActor, tokenActor,
  tokenStore, AUTH_STATUS, AUTH_ERROR, remoteReq, tokenMachine, noteTokenUse, taskOrThrow, unparkWrite, askRuleWrite,
  receiptFirst, needsReceipt,
} from './access.ts';

export async function taskWrites(req: http.IncomingMessage, res: http.ServerResponse, url: URL, actor: string, body: Body, sp: RegExpExecArray | null, rr: RegExpExecArray | null) {
  const p = url.pathname;
  // PUT /api/tasks/:id/spec {text, expected_spec_version, note?}: shape 400 → task 404 → size 413 → version 409 →
  // contract 422 → a new version.
  if (sp) {
    const id = safeDecode(sp[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!rawActor(req)) return send(res, 400, { error: 'a spec write must name its writer (X-Dasks-Actor)' });
    const put = parseSpecPut(body);
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    assertSpecSize(put.text);
    specIndexGuard(res)();
    const out = writeSpec(ROOT, id, put, actor);
    reloadAfterWrite(); // the task's spec fields may have changed in the same commit
    return send(res, 200, out);
  }
  const leaseOp = req.method === 'POST' ? /^\/api\/leases\/(acquire|renew|release)$/.exec(p) : null;
  if (leaseOp) {
    let leaseActor = '';
    let isHuman = false;
    let isOwnerHuman = false;
    if (isHumanActor(actor)) {
      leaseActor = actor;
      isHuman = true;
      isOwnerHuman = isOwner(actor, cfg.team);
    } else {
      const proved = tokenActor.get(req);
      if (proved !== undefined) {
        leaseActor = proved;
      } else {
        const raw = req.headers['x-dasks-actor'];
        const header = typeof raw === 'string' && raw.trim() ? raw.trim() : Array.isArray(raw) ? raw.join(', ') : undefined;
        const bearer = bearerOf(req);
        const tr = TEAM_MODE ? checkTeamToken(ROOT, bearer, { requestedActor: header, requiredScope: 'write' }) : null;
        if (tr?.ok) {
          leaseActor = tr.actor;
        } else {
          const r = checkToken(bearer, header, tokenStore);
          if (!r.ok) return send(res, AUTH_STATUS[r.reason], { error: AUTH_ERROR[r.reason], rule: 'auth', reason: r.reason });
          if (remoteReq.has(req) && !r.machine) return send(res, 403, { error: AUTH_ERROR['not-machine'], rule: 'auth', reason: 'not-machine' });
          noteTokenUse(r.id);
          leaseActor = r.actor;
        }
      }
    }
    const holder = body.holder !== undefined && body.holder !== null && body.holder !== '' ? body.holder : leaseActor;
    if ((!isHuman || (TEAM_MODE && !isOwnerHuman)) && holder !== leaseActor) return send(res, 403, { error: 'holder must match authenticated actor' });
    const op = leaseOp[1];
    if (op === 'acquire') return send(res, 200, acquireLease(ROOT, { kind: body.kind, key: body.key, holder, ttl_s: body.ttl_s, meta: body.meta }));
    if (op === 'renew') return send(res, 200, renewLease(ROOT, { kind: body.kind, key: body.key, holder, lease_id: body.lease_id, ttl_s: body.ttl_s }));
    const force = body.force === true;
    if (force && (!isHuman || (TEAM_MODE && !isOwnerHuman))) return send(res, 403, { error: TEAM_MODE ? 'force release requires an Owner of Dasks' : 'force release requires human session' });
    return send(res, 200, releaseLease(ROOT, { kind: body.kind, key: body.key, holder, lease_id: body.lease_id, force }));
  }
  // POST /api/tasks/:id/review-runs: id/actor 400 → shape 400/413 → task 404 → pass rules 409 (under the lock) → one
  // commit appending the row. No claim check: the reviewing session may not be the claimant.
  if (rr) {
    const id = safeDecode(rr[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!rawActor(req)) return send(res, 400, { error: 'a review run must name its writer (X-Dasks-Actor)' });
    const provenMode = resolveRunnerConfig(ROOT).proven_review_mode;
    const row = parseReviewRun(body, { provenMode });
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    return send(res, 201, { card: id, row: appendReviewRun(ROOT, id, row, actor, new Date(), { families: cfg.families, claimedBy: board.tasks.find((t) => t.id === id)?.claimed_by, machine: tokenMachine.get(req) ?? '' }) });
  }
  // POST /api/tasks/:id/live: the runner's live window update (agent token, like every agent write); SSE `live` tells
  // open pages to read it. Nothing is written to data/.
  const lw = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/live$/.exec(p) : null;
  if (lw) {
    const id = safeDecode(lw[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!rawActor(req)) return send(res, 400, { error: 'a live update must name its writer (X-Dasks-Actor)' });
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    const w = liveWindows.update(id, body, actor);
    if (!w.stale) {
      const now = Date.now();
      const cardGoal = id.split('.')[0];
      const msg = `event: live\ndata: ${JSON.stringify({ card: id })}\n\n`;
      for (const c of [...clients]) {
        const entry = sseEntryByRes.get(c);
        if (entry?.expiresMs && now >= entry.expiresMs) { entry.expire(); continue; }
        if (entry?.tokenId) {
          const live = teamListenerAlive(entry.tokenId, now);
          if (live === 'revoked') { disconnectTokenListeners(entry.tokenId); continue; }
          if (live === 'expired') { entry.expire(); continue; }
          if (entry.cardScope && entry.cardScope !== id) continue;
          if (entry.projectScope && entry.projectScope !== cardGoal) continue;
        }
        try { c.write(msg); } catch { clients.delete(c); }
      }
    }
    return send(res, 200, w);
  }
  // Check items: POST …/items/seed {expected_version?} and POST …/items/<n> {state, result?,
  // evidence?, host?, expected_version?}. Shape 400 → task 404 → store 500 → item 404 → version 409. Never touches the task.
  const iw = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/items\/([^/]+)$/.exec(p) : null;
  if (iw) {
    const id = safeDecode(iw[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    const which = safeDecode(iw[2]);
    return send(res, 200, which === 'seed' ? seedItems(ROOT, id, body, actor) : reportItem(ROOT, id, which, body, actor));
  }
  // PUT (or POST, for clients that only POST) /api/views/<app>: the whole view {title?, tagline?, structure?, widgets},
  // optional expected_version. POST /api/views/<app>/structure {structure, expected_version?} changes only the structure.
  const v = /^\/api\/views\/([^/]+?)(\/structure)?$/.exec(p);
  if (v) {
    const app = safeDecode(v[1]);
    const { expected_version, ...view } = body;
    const ev = versionOf(expected_version);
    if (v[2] && Object.keys(view).some((k) => k !== 'structure')) return send(res, 400, { error: 'structure takes {structure, expected_version?}' });
    const out = writeView(ROOT, app, view, actor, { expectedVersion: ev, structureOnly: !!v[2] });
    reloadAfterWrite();
    return send(res, 200, { ...out, url: `/p/${app}` });
  }
  if (req.method === 'PUT') return send(res, 405, { error: 'PUT is only for /api/views/<app> and /api/tasks/<id>/spec' });
  // Ideas: POST /api/ideas/<app> adds one; POST /api/ideas/<app>/<id> edits it; POST …/<id>/promote makes it a task.
  const ia = /^\/api\/ideas\/([^/]+)(?:\/([^/]+)(\/promote)?)?$/.exec(p);
  if (ia) {
    const app = safeDecode(ia[1]);
    const { expected_version, ...fields } = body;
    const ev = versionOf(expected_version);
    if (!ia[2]) {
      if (ev !== undefined) return send(res, 400, { error: 'adding an idea takes no expected_version' });
      const idea = addIdea(ROOT, app, fields, actor);
      reloadAfterWrite();
      return send(res, 201, idea);
    }
    const id = safeDecode(ia[2]);
    const out = ia[3] ? promoteIdea(ROOT, app, id, fields, actor, { expectedVersion: ev }) : updateIdea(ROOT, app, id, fields, actor, { expectedVersion: ev });
    reloadAfterWrite();
    return send(res, ia[3] ? 201 : 200, ia[3] ? { ...out, task: publicTask((out as any).task) } : out);
  }
  // Lessons: POST /api/lessons/<app> adds one; POST /api/lessons/<app>/<id> edits it;
  // POST /api/lessons/<app>/<id>/promote-guardrail creates a deterministic lint/CI guardrail card.
  const la = /^\/api\/lessons\/([^/]+)(?:\/([^/]+)(\/promote-guardrail)?)?$/.exec(p);
  if (la) {
    const app = safeDecode(la[1]);
    const { expected_version, ...fields } = body;
    const ev = versionOf(expected_version);
    if (!la[2]) {
      if (ev !== undefined) return send(res, 400, { error: 'adding a lesson takes no expected_version' });
      const lesson = addLesson(ROOT, app, fields, actor);
      reloadAfterWrite();
      return send(res, 201, lesson);
    }
    if (la[3]) {
      const task = promoteLessonToGuardrail(ROOT, app, safeDecode(la[2]), actor, { owner: body.owner ? String(body.owner) : undefined });
      reloadAfterWrite();
      return send(res, 201, { task: publicTask(task) });
    }
    const out = updateLesson(ROOT, app, safeDecode(la[2]), fields, actor, { expectedVersion: ev });
    reloadAfterWrite();
    return send(res, 200, out);
  }
  if (p === '/api/backup/now') {
    if (!cfg.backup.remote) return send(res, 409, { error: 'backup.remote is not set in config.json (docs/upgrade.md)' });
    const st = await backup.tick(true);
    return send(res, st.failures ? 502 : 200, { remote: remoteShown(cfg.backup.remote), every_min: cfg.backup.every_min, ...st, ...backupNow() });
  }
  if (p === '/api/fleet/heartbeat') {
    const h = parseHeartbeat(body);
    const m = tokenMachine.get(req);
    if (m && m !== h.machine) return send(res, 403, { error: `this token belongs to machine ${m}, not ${h.machine}` });
    if (!/^runner@/.test(actor) || actor !== `runner@${h.machine}`) return send(res, 400, { error: `a heartbeat comes from runner@${h.machine}` });
    return send(res, 200, fleet.beat(h, actor));
  }
  // Does the caller hold the live lease under this id? `dask captain-merge` asks before it checks and again right
  // before it merges.
  if (p === '/api/captain/lease/check') {
    const { lease_id } = parseLeaseCheck(body);
    const l = lease.current();
    if (!lease.holds(actor, lease_id)) return send(res, 409, { error: `${actor} does not hold the live captain lease under that id${l ? ` (held by ${l.holder})` : ' (none now)'}`, rule: 'captain-lease', holder: l?.holder ?? '' });
    return send(res, 200, { ok: true, holder: l!.holder, expires_at: l!.expires_at });
  }
  if (p === '/api/captain/lease' || p === '/api/captain/lease/release') {
    if (isHumanActor(actor) || !rawActor(req)) return send(res, 400, { error: 'the captain lease is taken by an agent (X-Dasks-Actor)' });
    const { holder, ttl_sec, lease_id } = parseLease(body);
    if (p.endsWith('/release')) { lease.release(String(lease_id ?? '')); return send(res, 200, { ok: true }); }
    if (holder !== undefined && holder !== actor) return send(res, 403, { error: `holder must be the caller (${actor})` });
    const ttl = ttl_sec === undefined ? cfg.captain.lease_sec : Number(ttl_sec);
    if (!Number.isInteger(ttl) || ttl < 10 || ttl > 3600) return send(res, 400, { error: 'ttl_sec must be 10-3600' });
    return send(res, 200, { ...lease.take(actor, ttl, lease_id), now: new Date().toISOString() }); // now: the board's clock, for the time left
  }
  if (p === '/api/captain/chat') {
    const msg = parseChat(body, isHumanActor(actor));
    // An agent writes only as the lease holder and with the live lease id: the holder's name alone is not enough,
    // since every session on that machine may use it.
    if (!isHumanActor(actor) && !lease.holds(actor, msg.lease_id)) {
      const l = lease.current();
      return send(res, 403, { error: `only the captain (the lease holder${l ? `: ${l.holder}` : ', none now'}, with its lease_id) and the logged-in human write here`, rule: 'captain-lease' });
    }
    return send(res, 201, chat.post(actor, msg.text));
  }
  if (p === '/api/tasks') {
    const { opts, rest } = writeOpts(body);
    // force: true skips the near-duplicate check (never the limit); it is not stored on the task.
    const { force, ...fields } = rest;
    if (force !== undefined && typeof force !== 'boolean') return send(res, 400, { error: 'force must be true or false' });
    const copts: CreateOpts = { context: opts.context, exempt: opts.exempt, warnings: opts.warnings, intake: cfg.intake, force: force === true };
    const made = createTaskOrIdea(ROOT, fields, actor, new Date(), copts);
    // Over the goal's todo limit: no task, the create is an idea of the goal (202).
    if ('intake' in made) {
      res.setHeader('X-Dasks-Intake', `idea:${made.idea.id}`);
      reloadAfterWrite();
      return send(res, 202, made);
    }
    const t = made;
    const cw = copts.replayed ? null : cardCriterionWarning(t, board.goals);
    if (cw) opts.warnings!.push(cw);
    // A retry of a recent identical create: 200 with the first task.
    if (copts.replayed) res.setHeader('X-Dasks-Replayed', t.id);
    else reloadAfterWrite();
    setWarningHeader(opts.warnings!, res);
    return send(res, copts.replayed ? 200 : 201, opts.warnings!.length ? { ...publicTask(t), warnings: opts.warnings } : publicTask(t));
  }
  // User decisions: POST /api/asks/preview {ask} renders the shape (and the spec's ## Conflicts section), writes nothing;
  // POST /api/asks/<card> {ask} flags one decision (agents only; the card goes to blocked-on-user).
  if (req.method === 'POST' && p === '/api/asks/preview') {
    const errs = validateAsk(body);
    if (errs.length) return send(res, 400, { error: `not the decision shape: ${errs.join('; ')}`, reasons: errs });
    return send(res, 200, { text: askText(pickAsk(body)), section: conflictsSection([pickAsk(body)]) });
  }
  const ak = req.method === 'POST' ? /^\/api\/asks\/([^/]+)$/.exec(p) : null;
  if (ak) {
    const id = safeDecode(ak[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (isHumanActor(actor)) return send(res, 403, { error: 'agents ask the user; the human answers in the queue (/asks)' });
    const who = rawActor(req);
    if (!who) return send(res, 400, { error: 'a decision request must name its writer (X-Dasks-Actor)' });
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    // Hands-off mode: a build-stage card's ask is kept as a card note unless it is a taste pick or a person-only matter.
    const asked = validateAsk(body).length ? null : pickAsk(body);
    if (asked && handsOffOn(ROOT) && asked.kind !== 'taste' && !personOnly(JSON.stringify(asked)) && buildStage(readTask(ROOT, id))) {
      let note = '';
      const task = withRepoLock(ROOT, () => {
        const cur = readTask(ROOT, id);
        note = handsOffNote(cur, asked.wants);
        // A routed ask never clears a question the card already carries (it may be a person-only one).
        const move: Record<string, string> = handsOffMove(cur, cardOwner(cur));
        if ((cur.needs_user ?? '').trim()) delete move.needs_user;
        return updateTask(ROOT, id, move, who, { appendNote: note, warnings: [] });
      });
      reloadAfterWrite();
      return send(res, 200, { routed: 'note', note, task: publicTask(task) });
    }
    const out = createAsk(ROOT, id, body, who);
    reloadAfterWrite();
    return send(res, 201, { ask: out.ask, text: out.text, section: conflictsSection([out.ask]), task: publicTask(out.task) });
  }
  const aw = alarmWrite('POST', p, body, actor, alarmCtx, runOf(req));
  if (aw) return send(res, aw.status, aw.body);
  const mp = /^\/api\/tasks\/([^/]+)\/messages$/.exec(p);
  if (mp) {
    const id = safeDecode(mp[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    const who = isHumanActor(actor) ? actor : rawActor(req);
    const out = postMessage(ROOT, id, body, who);
    if (TEAM_MODE && !out.duplicate) {
      const card = board.tasks.find((x) => x.id === id);
      if (card) slackBridge.enqueueCardReply(id, card.goal, who, String(body.text || ''));
    }
    return send(res, out.duplicate ? 200 : 201, { ...out.message, duplicate: out.duplicate });
  }
  const resetRoute = /^\/api\/tasks\/([^/]+)\/reset-attempts$/.exec(p);
  if (resetRoute) {
    const { opts, rest } = writeOpts(body, req);
    const { reason } = parseResetAttempts(rest);
    const rid = safeDecode(resetRoute[1]);
    const t = withRepoLock(ROOT, () => resetAttempts(ROOT, rid, reason, actor, { ...opts, ...(isHumanActor(actor) && !TEAM_MODE ? { statusGate: (cur: Task) => receiptFirst(cur) } : {}) }));
    reloadAfterWrite();
    return send(res, 200, publicTask(t));
  }
  const jobRoute = /^\/api\/jobs\/([^/]+)\/outcome$/.exec(p);
  if (jobRoute) {
    const out = recordJobOutcome(ROOT, safeDecode(jobRoute[1]), body, actor);
    reloadAfterWrite();
    return send(res, 200, out);
  }
  const outcomeRoute = /^\/api\/tasks\/([^/]+)\/(outcome|outcome-or-fail)$/.exec(p);
  if (outcomeRoute) {
    const id = safeDecode(outcomeRoute[1]);
    assertCardLeaseAllowsWrite(req, id, actor, body);
    const missing = outcomeRoute[2] === 'outcome-or-fail';
    const input = missing ? parseOutcomeOrFail(body) : body;
    const { opts } = writeOpts(body, req);
    const t = recordOutcome(ROOT, id, input, actor, opts, missing);
    reloadAfterWrite();
    setWarningHeader(opts.warnings!, res);
    return send(res, 200, opts.warnings!.length ? { ...publicTask(t), warnings: opts.warnings } : publicTask(t));
  }
  // Spec review, block and unblock: a named writer, exact bodies, the updated task back.
  const ss = /^\/api\/tasks\/([^/]+)\/spec\/(review|block|unblock)$/.exec(p);
  if (ss) {
    const id = safeDecode(ss[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!rawActor(req)) return send(res, 400, { error: `a spec ${ss[2]} must name its writer (X-Dasks-Actor)` });
    const gate = specIndexGuard(res);
    const t = ss[2] === 'review' ? reviewSpec(ROOT, id, body, actor, cfg.families, new Date(), gate) : ss[2] === 'block' ? blockSpec(ROOT, id, body, actor, new Date(), gate) : unblockSpec(ROOT, id, body, actor, new Date(), gate);
    reloadAfterWrite();
    return send(res, 200, publicTask(t));
  }
  const c = /^\/api\/tasks\/([^/]+)\/(claim|release|finish)$/.exec(p);
  if (c) {
    const id = safeDecode(c[1]); taskOrThrow(id);
    const { opts, rest } = writeOpts(body, req);
    const op = c[2] as 'claim' | 'release' | 'finish';
    const { who, force, note, result, pr, pr_summary, status, summary, run_id, exclusive_touches } = parseCardAction(op, rest);
    const leaseId = typeof body.lease_id === 'string' && body.lease_id.trim() ? body.lease_id.trim() : '';
    let fields: Record<string, unknown> = {};
    if (op === 'finish') {
      // No status given: a PR goes to review; a result with a log or RESULT.md path is done; anything else needs a reviewer.
      // (gates: warn keeps done as the default, so a finish without a PR is not pushed into review and its context rule.)
      const st = status ?? (pr ? 'review' : taskEvidence({ pr: '', result: result! }) || loadConfig(ROOT).gates !== 'enforce' ? 'done' : 'review');
      fields = { result, status: st };
      if (pr !== undefined) fields.pr = pr;
      if (pr_summary !== undefined) fields.pr_summary = pr_summary;
      opts.action = 'finish';
      opts.holderOnly = { force: bool(force) };
    } else {
      opts.claim = { op, who: whoOf(who, actor, req), force: bool(force), ...(run_id ? { runId: run_id.trim() } : {}) };
      opts.action = c[2];
      // A doing card with a PR link: read whether the PR is open and ready (not a draft) before the lock; updateTask
      // sends it to review only while the card still links that PR. Any doubt leaves it going to todo.
      if (op === 'release') {
        opts.claim.prReady = await releasePr(board.tasks.find((t) => t.id === id));
        if (isHumanActor(actor)) requireBoardHuman(req); // again: the session may have ended during the PR read
      }
    }
    // The handoff summary (≤5 lines) rides along with a finish or a release: the next agent reads it first.
    if (summary !== undefined) fields.summary = summary;
    opts.decisionSnapshot = () => humanDecisions(id);
    opts.appendNote = note;
    if (isHumanActor(actor) && !TEAM_MODE) opts.statusGate = needsReceipt;
    opts.specGate = specIndexGuard(res); // updateTask calls it under the lock, after the task is read (claims only)
    let beside: { id: string; touches: string[] }[] | undefined;   // claimed doing cards in the same repo (code map warnings)
    let overlaps: { id: string; claimed_by: string; display_actor: string; touches: string[] }[] = [];
    const t = withRepoLock(ROOT, () => {
      // Active card lease fencing applies to claim, release, and finish (even with force=true for non-human agents).
      assertCardLeaseAllowsWrite(req, id, actor, body);
      if (c[2] === 'finish') {
        if (leaseId) assertLeaseHeld(ROOT, 'card', id, actor, leaseId);
        opts.appendNote = unparkWrite(id, fields, actor, note, `${result ?? ''} ${note ?? ''}`, opts);
      }
      if (exclusive_touches === true) {
        const key = repoKey(readTask(ROOT, id).goal, cfg.projects, board.goals);
        const peers = board.tasks.filter((t) => t.id !== id && repoKey(t.goal, cfg.projects, board.goals) === key).map((t) => readTask(ROOT, t.id));
        beside = assertTouchesFree(ROOT, readTask(ROOT, id), peers, cfg.projects);
      } else if (TEAM_MODE && op === 'claim') {
        const curCard = readTask(ROOT, id);
        const key = repoKey(curCard.goal, cfg.projects, board.goals);
        const peers = board.tasks.filter((t) => t.id !== id && repoKey(t.goal, cfg.projects, board.goals) === key).map((t) => readTask(ROOT, t.id));
        overlaps = findTouchesOverlaps(ROOT, curCard, peers, cfg.projects, board.goals);
        for (const hit of overlaps) {
          opts.warnings!.push(`touches overlap with ${hit.id} (${hit.display_actor})`);
        }
      }
      return updateTask(ROOT, id, fields, actor, opts);
    });
    reloadAfterWrite();
    if (TEAM_MODE && overlaps.length) {
      const cols = boardCollisions(ROOT, board.tasks, cfg.projects, board.goals).filter((x) => x.a.id === id || x.b.id === id);
      for (const col of cols) slackBridge.enqueueCollisionAlert(col);
    }
    if (TEAM_MODE && op === 'finish' && (t.status === 'review' || t.status === 'blocked-on-user')) {
      slackBridge.enqueueCardAttention(t, readEvidence(ROOT, t.id));
    }
    setWarningHeader(opts.warnings!, res);
    return send(res, 200, { ...publicTask(t), warnings: opts.warnings, ...(beside ? { beside } : {}), ...(overlaps.length ? { overlaps } : {}) });
  }
  if (/^\/api\/tasks\/[^/]+\/spec$/.test(p)) return send(res, 405, { error: `${req.method} is not allowed on a spec: GET reads it, PUT stores a new version` });
  const m = /^\/api\/tasks\/([^/]+)$/.exec(p);
  if (m) {
    const id = safeDecode(m[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    assertCardLeaseAllowsWrite(req, id, actor, body);
    const { opts, rest } = writeOpts(body, req);
    const { if_status, body: newBody, note, append_block, housekeeping, reopen, job_end, push, sweep, fields } = parseTaskPatch(rest);
    // status → doing takes the card like a claim: updateTask runs the same spec-index guard under the lock.
    opts.specGate = specIndexGuard(res);
    opts.decisionSnapshot = () => humanDecisions(id);
    // job_end (a runner's finish): the run's outcome is the one status change of a job end. If it is already
    // recorded the close keeps the status; otherwise this write moves the card and leaves a marker so a late outcome
    // for the same run does not move it again.
    let statusKept = false; // a job_end close whose status is kept: hands-off must not move the card either
    let prevDonePr = '';
    const t = withRepoLock(ROOT, () => {
      if (TEAM_MODE && bool(reopen)) {
        try {
          const before = readTask(ROOT, id);
          if (before.status === 'done' && before.pr) prevDonePr = before.pr;
        } catch { /* handled by updateTask */ }
      }
      if (job_end !== undefined) {
        const cur = readTask(ROOT, id);
        if (cur.run_id === job_end.trim()) {
          const marker = jobEndRel(id, cur.run_id!, Number(cur.attempt));
          if (runOutcome(ROOT, cur) || boardFiles.existsSync(path.join(ROOT, marker))) {
            // The run's job end already moved the card (its outcome, or an earlier close): a replayed close keeps the status.
            delete fields.status; opts.context = undefined; statusKept = true;
            opts.warnings!.push('status kept: this run\'s outcome or an earlier close already moved the card');
          } else if (fields.status !== undefined && fields.status !== cur.status) {
            opts.extraFiles = [{ rel: marker, content: JSON.stringify({ id, run_id: cur.run_id, attempt: Number(cur.attempt), from: cur.status, to: fields.status, actor }) + '\n' }];
          }
        } else {
          // An older run's close (or one for a card with no run): it must not move the current run's card. The note,
          // result and PR still land; the status and its context block do not.
          delete fields.status; opts.context = undefined; statusKept = true;
          opts.warnings!.push('status kept: job_end is for an older run');
        }
      }
      const appendNote = unparkWrite(id, fields, actor, note, `${String(fields.needs_user ?? '')} ${note ?? ''}`, opts, sweep, statusKept);
      askRuleWrite(id, fields, actor, opts);
      return updateTask(ROOT, id, fields, actor, { ...opts, ifStatus: if_status, body: newBody, appendNote, appendBlock: append_block, housekeeping: bool(housekeeping), reopen: bool(reopen), push, ...(isHumanActor(actor) && !TEAM_MODE ? { statusGate: needsReceipt } : {}) });
    });
    reloadAfterWrite();
    if (TEAM_MODE && prevDonePr && /\brevert(ed|ing|s)?\b/i.test(String(note || ''))) {
      slackBridge.enqueueRevertGuardrail(t.goal, prevDonePr, `${t.id}: ${String(note).slice(0, 160)}`);
    }
    setWarningHeader(opts.warnings!, res);
    return send(res, 200, opts.warnings!.length ? { ...publicTask(t), warnings: opts.warnings } : publicTask(t));
  }
  // A new project (goal) with its first milestone, and a new milestone of a goal (docs/api.md).
  if (p === '/api/nodes') {
    const r = addGoal(ROOT, body, actor, cfg.milestones.criteria, tokenOwnerMember.get(req));
    reloadAfterWrite();
    return send(res, 201, { ok: true, ...r });
  }
  const nm = /^\/api\/nodes\/([^/]+)\/milestones$/.exec(p);
  if (nm) {
    const r = addMilestone(ROOT, safeDecode(nm[1]), body, actor, cfg.milestones.criteria);
    reloadAfterWrite();
    return send(res, 201, { ok: true, ...r });
  }
  const n = /^\/api\/nodes\/([^/]+)$/.exec(p);
  if (n) {
    const id = safeDecode(n[1]);
    const { expected_title, if_missing, expected, patch } = parseNodePatch(body);
    let criteria_warnings: string[] = [];
    updateNode(ROOT, id, patch, actor, { expectedTitle: expected_title, ifMissing: bool(if_missing), expected,
      onMilestone: (before, after, sent) => { criteria_warnings = milestoneCriteriaCheck(cfg.milestones.criteria, id, before, after, sent); } });
    reloadAfterWrite();
    return send(res, 200, criteria_warnings.length ? { ok: true, criteria_warnings } : { ok: true });
  }
  return send(res, 404, { error: 'not found' });
}
