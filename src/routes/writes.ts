import http from 'node:http';
import { runFence } from '../lib/run-fence.ts';
import { randomBytes } from 'node:crypto';
import { readTask, updateTask } from '../lib/write.ts';
import { isClosedStatus, isTaskId } from '../lib/schema.ts';
import { acquireLease, releaseLease } from '../lib/leases-store.ts';
import { sha256 } from '../lib/decisions.ts';
import { displayActor, isHumanActor, isOwner } from '../lib/team.ts';
import { issueTeamToken } from '../lib/team-tokens.ts';
import { buildAgentConnectPrompt, resolveBoardPublicUrl } from '../lib/agent-connect.ts';
import { approvalEntryId, verifyApprovalsLedger } from '../lib/team-approvals.ts';
import { assertOfficialForSharedResource, projectPromoteScope, proposeProject } from '../lib/projects.ts';
import { writeEvidence } from '../lib/evidence.ts';
import {
  ACTIVE_DELEGATE_STATUSES, checkDelegateQuotas, createDelegateRun, dispatchDelegateRun, listDelegateProviders,
  notifyDelegateCancel, readDelegateRun, sweepExpiredDelegateRuns, updateDelegateRun,
} from '../lib/delegate.ts';
import { pauseChannelSync, requestChannelSync } from '../lib/sync-store.ts';
import { SPEC_MAX_BODY } from '../lib/specs.ts';
import { REVIEW_RUN_MAX_BODY } from '../lib/review-runs.ts';
import { versionOf } from '../lib/bodies.ts';
import {
  ROOT, cfg, TEAM_MODE, tailscaleProxyReq, tokenOwnerMember, APPROVALS_LEDGER, approvalsHead, TLS, SCHEME, humanSecrets,
  board, disconnectTokenListeners, revokeTokenAndDisconnect, reloadAfterWrite,
} from './runtime.ts';
import { MAX_BODY, send, readJson, originOk, safeDecode } from './http.ts';
import { approveProjectUnified, archiveProjectUnified, cleanupDelegateRun, slackBridge } from './services.ts';
import { requireBoardHuman, tokenProjectScope, tokenCardScope, extractTokenTarget } from './access.ts';
import { taskWrites } from './task-writes.ts';

export async function writeRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL, actor: string) {
  const p = url.pathname;
  if (!originOk(req)) return send(res, 403, { error: 'cross-origin write refused' });
  // PUT /spec takes a spec up to 256 KB, which JSON escapes can blow up to ~1.5 MiB: its own raw limit, checked first.
  const sp = req.method === 'PUT' ? /^\/api\/tasks\/([^/]+)\/spec$/.exec(p) : null;
  // POST /review-runs takes an answer up to 256 KB: the same 2 MiB raw limit, for this route only.
  const rr = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/review-runs$/.exec(p) : null;
  const body = await readJson(req, sp ? SPEC_MAX_BODY : rr ? REVIEW_RUN_MAX_BODY : MAX_BODY, !!(sp || rr));
  if (isHumanActor(actor)) requireBoardHuman(req); // again: the session may have been logged out mid-body
  // Enforce card/project scope strictly per route (matching the exact field each route writes to).
  const scopedCard = tokenCardScope.get(req);
  const scopedProject = tokenProjectScope.get(req);
  if (scopedCard || scopedProject) {
    const pathTarget = extractTokenTarget(p);
    let targetCard = pathTarget.cardId || '';
    let targetProj = pathTarget.projectId || '';
    if (p === '/api/projects') {
      targetCard = '';
      targetProj = typeof body.id === 'string' ? body.id.trim() : '';
    } else if (p === '/api/tasks') {
      targetCard = '';
      targetProj = typeof body.goal === 'string' ? body.goal.trim() : '';
    } else if (p === '/api/nodes') {
      targetCard = '';
      // addGoal uses `id`, addMilestone uses `goal` (or `id` prefix `<goal>.m1`).
      targetProj = typeof body.goal === 'string' && body.goal.trim()
        ? body.goal.trim()
        : (typeof body.id === 'string' ? body.id.trim().split('.')[0] : '');
    } else if (/^\/api\/leases\/(?:acquire|renew|release)$/.test(p)) {
      targetCard = body.kind === 'card' && typeof body.key === 'string' ? body.key.trim() : '';
      targetProj = targetCard && isTaskId(targetCard) ? targetCard.split('.')[0] : '';
    }
    if (scopedCard && targetCard !== scopedCard) {
      return send(res, 403, { error: `token is scoped strictly to card ${scopedCard}`, rule: 'auth', reason: 'scope-denied' });
    }
    if (scopedProject && (!targetProj || targetProj !== scopedProject)) {
      return send(res, 403, { error: `token is scoped strictly to project ${scopedProject}`, rule: 'auth', reason: 'scope-denied' });
    }
  }
  // Run fencing (lib/run-fence.ts): a card write naming a run other than the card's is refused before any route runs.
  const fenced = runFence(req, p, (id) => board.tasks.find((t) => t.id === id));
  if (fenced) return send(res, 409, fenced);

  // Team self-service tokens: POST /api/team/tokens and POST /api/team/tokens/:id/revoke (human session only).
  if (req.method === 'POST' && p === '/api/team/tokens') {
    if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
    const human = requireBoardHuman(req);
    const rawTtl = body.ttl_sec;
    const ttlSec = rawTtl !== undefined && rawTtl !== null && rawTtl !== '' ? Number(rawTtl) : undefined;
    const issued = issueTeamToken(ROOT, {
      ownerMember: human.member,
      agentName: String(body.agent ?? body.agent_name ?? ''),
      scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
      cardScope: body.card_scope ? String(body.card_scope) : undefined,
      projectScope: body.project_scope ? String(body.project_scope) : undefined,
      ttlSec,
      note: body.note ? String(body.note) : undefined,
    });
    const boardUrl = resolveBoardPublicUrl(
      cfg.team.slack.board_url,
      typeof req.headers.host === 'string' ? req.headers.host : undefined,
      Boolean(TLS || (tailscaleProxyReq.has(req) && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https')),
      Number(process.env.DASKS_PORT) || cfg.server.port,
    );
    const connectPrompt = buildAgentConnectPrompt({
      boardUrl,
      token: issued.token,
      actor: issued.record.actor,
      displayActor: issued.record.display_actor,
      projectScope: issued.record.project_scope || undefined,
      cardScope: issued.record.card_scope || undefined,
      expiresAt: issued.record.expires_at,
    });
    return send(res, 201, { ...issued, board_url: boardUrl, connect_prompt: connectPrompt });
  }
  const trv = req.method === 'POST' ? /^\/api\/team\/tokens\/([0-9a-f]{8})\/revoke$/.exec(p) : null;
  if (trv) {
    if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
    const human = requireBoardHuman(req);
    const { rec, disconnected } = revokeTokenAndDisconnect(trv[1], human.member, isOwner(human.member, cfg.team));
    return send(res, 200, { ...rec, disconnected });
  }

  // Team project proposal & Owner approval (data/goals/<id>.yaml SSOT).
  if (req.method === 'POST' && p === '/api/projects') {
    const proj = proposeProject(ROOT, body as any, actor, cfg.team, new Date(), tokenOwnerMember.get(req));
    reloadAfterWrite();
    if (TEAM_MODE && proj.lifecycle === 'proposed') slackBridge.enqueueProjectProposed(proj);
    return send(res, 201, { ok: true, project: proj });
  }
  const pa = req.method === 'POST' ? /^\/api\/projects\/([^/]+)\/(approve|archive)$/.exec(p) : null;
  if (pa) {
    const projId = safeDecode(pa[1]);
    const human = requireBoardHuman(req);
    const who = TEAM_MODE ? human.member : 'user';
    if (pa[2] === 'approve') {
      const out = approveProjectUnified(projId, who, 'web', human.sidHash, {
        expectedVersion: versionOf(body.expected_version),
        expectedScopeHash: body.expected_scope_hash ? String(body.expected_scope_hash) : undefined,
        slackChannel: body.slack_channel !== undefined ? String(body.slack_channel) : undefined,
        comment: body.comment ? String(body.comment) : undefined,
      });
      return send(res, 200, { ok: true, ...out });
    }
    const out = archiveProjectUnified(projId, who, 'web', human.sidHash, {
      reason: body.reason ? String(body.reason) : undefined,
      expectedVersion: versionOf(body.expected_version),
    });
    return send(res, 200, { ok: true, ...out });
  }

  // Structured verification evidence: POST /api/tasks/:id/evidence.
  const evp = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/evidence$/.exec(p) : null;
  if (evp) {
    const id = safeDecode(evp[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    if (!board.tasks.some((t) => t.id === id)) return send(res, 404, { error: 'not found' });
    const bundle = writeEvidence(ROOT, id, {
      ci_sha: body.ci_sha !== undefined ? String(body.ci_sha) : undefined,
      checks: body.checks,
      artifacts: body.artifacts,
      summary: body.summary !== undefined ? String(body.summary) : undefined,
      expected_version: versionOf(body.expected_version),
      lease_id: body.lease_id !== undefined ? String(body.lease_id) : undefined,
    }, actor);
    reloadAfterWrite();
    const card = readTask(ROOT, id);
    if (TEAM_MODE && (card.status === 'review' || card.status === 'blocked-on-user')) {
      slackBridge.enqueueCardAttention(card, bundle);
    }
    return send(res, 200, { card: id, evidence: bundle });
  }

  // Slack channel sync consent routes (official projects only).
  if (req.method === 'POST' && p === '/api/slack/syncs') {
    const human = requireBoardHuman(req);
    const who = TEAM_MODE ? human.member : 'user';
    const projectId = String(body.project_id ?? '').trim();
    const slackChannel = String(body.slack_channel ?? '').trim();
    assertOfficialForSharedResource(ROOT, projectId, 'Slack channel sync', cfg.team);
    const row = requestChannelSync(ROOT, projectId, slackChannel, who);
    return send(res, 201, { sync: row, accept_command: `/dask sync accept ${row.id}` });
  }
  const ssyn = req.method === 'POST' ? /^\/api\/slack\/syncs\/(syn_[0-9a-f]{8})\/(accept|stop)$/.exec(p) : null;
  if (ssyn) {
    const human = requireBoardHuman(req);
    const who = TEAM_MODE ? human.member : 'user';
    if (ssyn[2] === 'accept') {
      // Channel consent MUST originate from inside the target Slack channel via `/dask sync accept <syn_id>`, never Web.
      return send(res, 403, { error: 'channel consent must be granted inside the target Slack channel via `/dask sync accept <syn_id>`', rule: 'slack_channel_consent_required' });
    }
    const row = pauseChannelSync(ROOT, ssyn[1], body.reason ? String(body.reason) : `stopped by ${who}`);
    return send(res, 200, { sync: row });
  }

  // Phase 2 Cloud Delegate: POST /api/tasks/:id/delegate (human-only, official projects only, single-use card-scoped token + lease fencing).
  const delStart = req.method === 'POST' ? /^\/api\/tasks\/([^/]+)\/delegate$/.exec(p) : null;
  if (delStart) {
    if (!TEAM_MODE || !cfg.team.delegates.enabled) {
      return send(res, 403, { error: 'cloud delegates are disabled on this board (enable team.delegates.enabled)', rule: 'delegates_disabled' });
    }
    const human = requireBoardHuman(req);
    const id = safeDecode(delStart[1]);
    if (!isTaskId(id)) return send(res, 400, { error: 'bad task id' });
    const card = readTask(ROOT, id);
    if (isClosedStatus(card.status)) return send(res, 409, { error: `cannot delegate closed card ${id} (${card.status})` });
    const proj = assertOfficialForSharedResource(ROOT, card.goal, 'cloud delegate', cfg.team);
    // Unconditionally verify a signed Owner approval record in approvals.jsonl matching the project's live scope (including repo).
    const ledgerKey = humanSecrets()?.ledgerKey;
    if (!ledgerKey) return send(res, 503, { error: 'approvals ledger unavailable; cannot verify project approval for cloud delegate' });
    if (!proj.approval_id) {
      return send(res, 409, { error: `project "${proj.id}" lacks a signed approval_id; an Owner of Dasks must approve it before cloud delegation`, rule: 'approval_required' });
    }
    const wantHash = sha256(projectPromoteScope(proj));
    const approved = verifyApprovalsLedger(APPROVALS_LEDGER, ledgerKey, approvalsHead())
      .find((e) => approvalEntryId(e) === proj.approval_id && e.target_type === 'project_promote' && e.target_id === proj.id);
    if (!approved || approved.scope_hash !== wantHash) {
      return send(res, 409, { error: `project "${proj.id}" approval scope no longer matches current project metadata; Owner re-approval required`, rule: 'approval_scope_mismatch' });
    }
    const providerId = String(body.provider ?? '').trim();
    const provider = cfg.team.delegates.providers[providerId];
    if (!provider) {
      return send(res, 400, { error: `unknown delegate provider "${providerId}"`, providers: listDelegateProviders(cfg.team).map((x) => x.id) });
    }
    for (const stale of sweepExpiredDelegateRuns(ROOT)) {
      cleanupDelegateRun(stale, `expired cloud delegate ${stale.id}`);
    }
    checkDelegateQuotas(ROOT, human.member, cfg.team);
    const ttlS = provider.ttl_s ?? 1800;
    const runHex = randomBytes(6).toString('hex');
    const runId = `del_${runHex}`;
    const label = runHex.slice(0, 8);
    const issued = issueTeamToken(ROOT, {
      ownerMember: human.member,
      agentName: providerId,
      scopes: ['read', 'write', 'delegate'],
      cardScope: id,
      projectScope: card.goal,
      ttlSec: ttlS,
      note: `cloud delegate ${runId} for ${id}`,
    });
    const delActor = `${issued.record.actor}@${label}`;
    let leaseId = '';
    try {
      const leaseRes = acquireLease(ROOT, { kind: 'card', key: id, holder: delActor, ttl_s: ttlS });
      leaseId = leaseRes.lease.lease_id;
    } catch (e: any) {
      try { revokeTokenAndDisconnect(issued.record.id, human.member, true); } catch { disconnectTokenListeners(issued.record.id); }
      throw e;
    }
    const promptText = String(body.prompt ?? '').trim();
    const run = createDelegateRun(ROOT, {
      id: runId,
      cardId: id,
      goal: card.goal,
      provider: providerId,
      providerLabel: provider.label || providerId,
      requestedBy: human.member,
      actor: delActor,
      leaseId,
      tokenId: issued.record.id,
      prompt: promptText,
      expiresMs: Date.now() + ttlS * 1000,
    });
    try {
      updateTask(ROOT, id, { status: 'doing' }, delActor, {
        claim: { op: 'claim', who: delActor, force: body.force === true },
        appendNote: `cloud delegate ${runId} (${provider.label || providerId}) requested by ${human.member}`,
      });
      reloadAfterWrite();
    } catch (e) {
      try { revokeTokenAndDisconnect(issued.record.id, human.member, true); } catch { disconnectTokenListeners(issued.record.id); }
      try { releaseLease(ROOT, { kind: 'card', key: id, holder: delActor, lease_id: leaseId, force: false }); } catch { /* ignore */ }
      updateDelegateRun(ROOT, runId, { status: 'failed', error: (e as Error).message }, Date.now(), ['queued']);
      throw e;
    }
    const baseUrl = (cfg.team.delegates.callback_base_url || cfg.team.slack.board_url || `${SCHEME}://127.0.0.1:${Number(process.env.DASKS_PORT) || cfg.server.port}`).replace(/\/+$/, '');
    try {
      const ack = await dispatchDelegateRun(providerId, provider, {
        event: 'delegate.start',
        run_id: runId,
        card_id: id,
        goal: card.goal,
        title: card.title,
        repo: proj.repo || '',
        prompt: promptText,
        requested_by: human.member,
        actor: delActor,
        display_actor: displayActor(delActor),
        lease_id: leaseId,
        token: issued.token,
        callback_url: `${baseUrl}/api/delegates/${runId}/callback`,
        board_url: baseUrl,
        expires_at: issued.record.expires_at || new Date(Date.now() + ttlS * 1000).toISOString(),
      });
      // Conditional transition: never overwrite a terminal status if the runner completed/cancelled before dispatch returned.
      const updated = updateDelegateRun(ROOT, runId, { status: 'running', external_ref: ack.external_ref }, Date.now(), ['queued']) ?? run;
      return send(res, 201, { run: updated });
    } catch (e: any) {
      try { revokeTokenAndDisconnect(issued.record.id, human.member, true); } catch { disconnectTokenListeners(issued.record.id); }
      try { releaseLease(ROOT, { kind: 'card', key: id, holder: delActor, lease_id: leaseId, force: false }); } catch { /* ignore */ }
      try { updateTask(ROOT, id, {}, delActor, { claim: { op: 'release', who: delActor }, appendNote: `cloud delegate ${runId} dispatch failed` }); reloadAfterWrite(); } catch { /* ignore */ }
      updateDelegateRun(ROOT, runId, { status: 'failed', error: e?.message || 'dispatch failed' }, Date.now(), ['queued', 'running']);
      throw e;
    }
  }

  // Cancel an active cloud delegate run: POST /api/delegates/:runId/cancel (requester or Owner).
  const delCancel = req.method === 'POST' ? /^\/api\/delegates\/(del_[0-9a-f]{12})\/cancel$/.exec(p) : null;
  if (delCancel) {
    const human = requireBoardHuman(req);
    const run = readDelegateRun(ROOT, delCancel[1]);
    if (!run) return send(res, 404, { error: 'delegate run not found' });
    if (run.requested_by !== human.member && !isOwner(human.member, cfg.team)) {
      return send(res, 403, { error: 'only the requester or an Owner of Dasks may cancel a delegate run' });
    }
    if (!ACTIVE_DELEGATE_STATUSES.has(run.status)) {
      return send(res, 200, { run, already_finished: true });
    }
    cleanupDelegateRun(run, `cancelled cloud delegate ${run.id} by ${human.member}`);
    const updated = updateDelegateRun(ROOT, run.id, { status: 'cancelled', error: `cancelled by ${human.member}` }, Date.now(), ['queued', 'running']) ?? run;
    const provider = cfg.team.delegates.providers[run.provider];
    if (provider) void notifyDelegateCancel(run.provider, provider, updated, human.member);
    return send(res, 200, { run: updated });
  }
  return taskWrites(req, res, url, actor, body, sp, rr);
}
