// Cloud delegates: a human starts a run of an official project's card on a provider, or cancels one. A run owns a
// single-use card-scoped token and the card's lease; whatever ends it takes both back.
import { randomBytes } from 'node:crypto';
import { sha256 } from '../lib/decisions.ts';
import {
  ACTIVE_DELEGATE_STATUSES, checkDelegateQuotas, createDelegateRun, type DelegateRunRecord, dispatchDelegateRun, listDelegateProviders,
  notifyDelegateCancel, readDelegateRun, sweepExpiredDelegateRuns, updateDelegateRun,
} from '../lib/delegate.ts';
import { acquireLease, releaseLease } from '../lib/leases-store.ts';
import { assertOfficialForSharedResource, projectPromoteScope, type ProjectSummary } from '../lib/projects.ts';
import { isClosedStatus, type Task } from '../lib/schema.ts';
import { approvalEntryId, verifyApprovalsLedger } from '../lib/team-approvals.ts';
import { issueTeamToken } from '../lib/team-tokens.ts';
import { type DelegateProviderConfig, displayActor, isOwner } from '../lib/team.ts';
import { HttpError, readTask, updateTask } from '../lib/write.ts';
import { cardIdOf, requireBoardHuman } from './access.ts';
import { send } from './http.ts';
import { pageReply } from './page-reply.ts';
import {
  APPROVALS_LEDGER, approvalsHead, cfg, disconnectTokenListeners, humanSecrets, reloadAfterWrite, revokeTokenAndDisconnect, ROOT, SCHEME, TEAM_MODE,
} from './runtime.ts';
import { cleanupDelegateRun } from './services.ts';
import { type WriteRequest } from './write-request.ts';

/** 409 unless a signed Owner approval in approvals.jsonl covers the project's live scope (its repo included). */
function assertScopeApproved(project: ProjectSummary, ledgerKey: Buffer): void {
  if (!project.approval_id) {
    throw new HttpError(409, `project "${project.id}" lacks a signed approval_id; an Owner of Dasks must approve it before cloud delegation`, { rule: 'approval_required' });
  }
  const approved = verifyApprovalsLedger(APPROVALS_LEDGER, ledgerKey, approvalsHead())
    .find((e) => approvalEntryId(e) === project.approval_id && e.target_type === 'project_promote' && e.target_id === project.id);
  if (!approved || approved.scope_hash !== sha256(projectPromoteScope(project))) {
    throw new HttpError(409, `project "${project.id}" approval scope no longer matches current project metadata; Owner re-approval required`, { rule: 'approval_scope_mismatch' });
  }
}

function dropToken(tokenId: string, member: string): void {
  try { revokeTokenAndDisconnect(tokenId, member, true); } catch { disconnectTokenListeners(tokenId); }
}
/** Only the run's own lease: another holder's, or a later one, is refused by the store and stays. Never throws. */
function dropLease(cardId: string, holder: string, leaseId: string): void {
  try { releaseLease(ROOT, { kind: 'card', key: cardId, holder, lease_id: leaseId, force: false }); } catch { /* it expires by itself */ }
}

interface NewRun { card: Task; member: string; providerId: string; provider: DelegateProviderConfig; prompt: string }
/** The queued run with its token and the card's lease. What fails on the way (a lease someone else holds, the run's own
 *  row) takes back what was already given out: no run is left to do it later. */
function openRun({ card, member, providerId, provider, prompt }: NewRun) {
  const ttlS = provider.ttl_s ?? 1800;
  const runHex = randomBytes(6).toString('hex');
  const runId = `del_${runHex}`;
  const issued = issueTeamToken(ROOT, {
    ownerMember: member, agentName: providerId, scopes: ['read', 'write', 'delegate'], cardScope: card.id, projectScope: card.goal,
    ttlSec: ttlS, note: `cloud delegate ${runId} for ${card.id}`,
  });
  const actor = `${issued.record.actor}@${runHex.slice(0, 8)}`;
  let leaseId: string;
  try {
    leaseId = acquireLease(ROOT, { kind: 'card', key: card.id, holder: actor, ttl_s: ttlS }).lease.lease_id;
  } catch (e) {
    dropToken(issued.record.id, member);
    throw e;
  }
  let run: DelegateRunRecord;
  try {
    run = createDelegateRun(ROOT, {
      id: runId, cardId: card.id, goal: card.goal, provider: providerId, providerLabel: provider.label || providerId,
      requestedBy: member, actor, leaseId, tokenId: issued.record.id, prompt, expiresMs: Date.now() + ttlS * 1000,
    });
  } catch (e) {
    dropLease(card.id, actor, leaseId);
    dropToken(issued.record.id, member);
    throw e;
  }
  return { run, token: issued.token, expiresAt: issued.record.expires_at || new Date(Date.now() + ttlS * 1000).toISOString() };
}
/** A start that failed: token, lease and (once it was taken) the card's claim go back, and the run says why. */
function failRun(run: DelegateRunRecord, e: unknown, claimed: boolean): void {
  dropToken(run.token_id, run.requested_by);
  dropLease(run.card_id, run.actor, run.lease_id);
  if (claimed) {
    try { updateTask(ROOT, run.card_id, {}, run.actor, { claim: { op: 'release', who: run.actor }, appendNote: `cloud delegate ${run.id} dispatch failed` }); reloadAfterWrite(); } catch { /* ignore */ }
  }
  updateDelegateRun(ROOT, run.id, { status: 'failed', error: (e instanceof Error && e.message) || 'dispatch failed' }, Date.now(), ['queued', 'running']);
}

/** A client's own name for one start: 32 lower-case hex digits. */
const CLIENT_REQUEST_ID = /^[0-9a-f]{32}$/;

/** POST /api/tasks/:id/delegate (human-only, official projects only). An optional `client_request_id` comes back with the started
 *  run, so the client can tell the answer to this very request from any other; it is neither stored nor sent to the provider,
 *  and does not make a second start a repeat of the first. */
export async function startDelegate({ req, res, body }: WriteRequest, m: RegExpExecArray) {
  if (!TEAM_MODE || !cfg.team.delegates.enabled) {
    return send(res, 403, { error: 'cloud delegates are disabled on this board (enable team.delegates.enabled)', rule: 'delegates_disabled' });
  }
  const { member } = requireBoardHuman(req);
  const id = cardIdOf(m[1]);
  const requestId = body.client_request_id;
  if (requestId !== undefined && !(typeof requestId === 'string' && CLIENT_REQUEST_ID.test(requestId))) {
    return send(res, 400, { error: 'client_request_id must be 32 lower-case hex digits' });
  }
  const card = readTask(ROOT, id);
  if (isClosedStatus(card.status)) return send(res, 409, { error: `cannot delegate closed card ${id} (${card.status})` });
  const project = assertOfficialForSharedResource(ROOT, card.goal, 'cloud delegate', cfg.team);
  const ledgerKey = humanSecrets()?.ledgerKey;
  // Sent, not thrown: server.ts adds Retry-After to a thrown 503.
  if (!ledgerKey) return send(res, 503, { error: 'approvals ledger unavailable; cannot verify project approval for cloud delegate' });
  assertScopeApproved(project, ledgerKey);
  const providerId = String(body.provider ?? '').trim();
  const provider = cfg.team.delegates.providers[providerId];
  if (!provider) {
    return send(res, 400, { error: `unknown delegate provider "${providerId}"`, providers: listDelegateProviders(cfg.team).map((x) => x.id) });
  }
  for (const stale of sweepExpiredDelegateRuns(ROOT)) cleanupDelegateRun(stale, `expired cloud delegate ${stale.id}`);
  checkDelegateQuotas(ROOT, member, cfg.team);

  const prompt = String(body.prompt ?? '').trim();
  const { run, token, expiresAt } = openRun({ card, member, providerId, provider, prompt });
  try {
    updateTask(ROOT, id, { status: 'doing' }, run.actor, {
      claim: { op: 'claim', who: run.actor, force: body.force === true },
      appendNote: `cloud delegate ${run.id} (${provider.label || providerId}) requested by ${member}`,
    });
    reloadAfterWrite();
  } catch (e) {
    failRun(run, e, false);
    throw e;
  }
  const baseUrl = (cfg.team.delegates.callback_base_url || cfg.team.slack.board_url || `${SCHEME}://127.0.0.1:${Number(process.env.DASKS_PORT) || cfg.server.port}`).replace(/\/+$/, '');
  try {
    const ack = await dispatchDelegateRun(providerId, provider, {
      event: 'delegate.start', run_id: run.id, card_id: id, goal: card.goal, title: card.title, repo: project.repo || '', prompt,
      requested_by: member, actor: run.actor, display_actor: displayActor(run.actor), lease_id: run.lease_id, token,
      callback_url: `${baseUrl}/api/delegates/${run.id}/callback`, board_url: baseUrl, expires_at: expiresAt,
    });
    // Conditional transition: never overwrite a terminal status if the runner completed/cancelled before dispatch returned.
    const updated = updateDelegateRun(ROOT, run.id, { status: 'running', external_ref: ack.external_ref }, Date.now(), ['queued']) ?? run;
    return send(res, 201, pageReply('POST /api/tasks/:id/delegate', { run: updated, ...(requestId === undefined ? {} : { client_request_id: requestId }) }));
  } catch (e) {
    failRun(run, e, true);
    throw e;
  }
}

/** POST /api/delegates/:runId/cancel (requester or Owner). */
export function cancelDelegate({ req, res }: WriteRequest, m: RegExpExecArray) {
  const { member } = requireBoardHuman(req);
  const run = readDelegateRun(ROOT, m[1]);
  if (!run) return send(res, 404, { error: 'delegate run not found' });
  if (run.requested_by !== member && !isOwner(member, cfg.team)) {
    return send(res, 403, { error: 'only the requester or an Owner of Dasks may cancel a delegate run' });
  }
  if (!ACTIVE_DELEGATE_STATUSES.has(run.status)) return send(res, 200, pageReply('POST /api/delegates/:id/cancel', { run, already_finished: true }));
  cleanupDelegateRun(run, `cancelled cloud delegate ${run.id} by ${member}`);
  const updated = updateDelegateRun(ROOT, run.id, { status: 'cancelled', error: `cancelled by ${member}` }, Date.now(), ['queued', 'running']) ?? run;
  const provider = cfg.team.delegates.providers[run.provider];
  if (provider) void notifyDelegateCancel(run.provider, provider, updated, member);
  return send(res, 200, pageReply('POST /api/delegates/:id/cancel', { run: updated }));
}
