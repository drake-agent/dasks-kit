// POST /api/delegates/:runId/callback: a cloud delegate reports on its run. It proves itself with the provider's signature over the
// raw bytes or with the run's own token, and must name the lease it holds; then one of four events moves the card and the run.
// Whoever is logged in does not count here (server.ts lets this path through without a session).
import http from 'node:http';
import { bearerOf } from '../lib/auth.ts';
import {
  ACTIVE_DELEGATE_STATUSES, type DelegateRunRecord, loadDelegateSecret, readDelegateRun, updateDelegateRun, verifyDelegateSignature,
} from '../lib/delegate.ts';
import { type EvidenceBundle, readEvidence, writeEvidence } from '../lib/evidence.ts';
import { assertLeaseHeld, releaseLease, renewLease } from '../lib/leases-store.ts';
import { redact } from '../lib/redact.ts';
import { type DelegateProviderConfig } from '../lib/team.ts';
import { checkTeamToken } from '../lib/team-tokens.ts';
import { type Fields, fieldsOf, isFields, messageOf } from '../lib/unknown.ts';
import { readTask, updateTask } from '../lib/write.ts';
import { readRawBody, send } from './http.ts';
import { cfg, disconnectTokenListeners, reloadAfterWrite, revokeTokenAndDisconnect, ROOT, TEAM_MODE } from './runtime.ts';
import { slackBridge } from './services.ts';

/** One report that passed every check: its run is active, its sender proven and its lease held. */
interface Report { run: DelegateRunRecord; provider: DelegateProviderConfig | undefined; leaseId: string; said: Fields }
/** What the sender is answered with, once the event is done. */
interface Answer { run: DelegateRunRecord; evidence?: EvidenceBundle }

/** Signed by the run's provider, or sent with the token made for this one run. */
function isProven(req: http.IncomingMessage, raw: string, run: DelegateRunRecord, provider: DelegateProviderConfig | undefined): boolean {
  const secret = provider ? loadDelegateSecret(run.provider, provider) : '';
  if (secret && verifyDelegateSignature(raw, String(req.headers['x-dasks-signature'] || ''), secret)) return true;
  const token = checkTeamToken(ROOT, bearerOf(req), { requiredScope: 'delegate', cardId: run.card_id });
  return token.ok && token.id === run.token_id;
}

/** The run's row, changed only while it is active: a cancel that came first stands. */
const updateRun = (run: DelegateRunRecord, patch: Parameters<typeof updateDelegateRun>[2]): DelegateRunRecord =>
  updateDelegateRun(ROOT, run.id, patch, Date.now(), ['queued', 'running']) ?? run;

const textOf = (v: unknown): string | undefined => (v !== undefined ? String(v) : undefined);
const storeEvidence = ({ run, leaseId }: Report, from: Fields): EvidenceBundle => writeEvidence(ROOT, run.card_id, {
  ci_sha: textOf(from.ci_sha), checks: from.checks, artifacts: from.artifacts, summary: textOf(from.summary), lease_id: leaseId,
}, run.actor);

/** The run is over: its lease is given back, then its token stops working and whoever listens with it is cut off. */
function endAccess({ run, leaseId }: Report): void {
  try { releaseLease(ROOT, { kind: 'card', key: run.card_id, holder: run.actor, lease_id: leaseId, force: false }); } catch { /* expired or replaced */ }
  try { revokeTokenAndDisconnect(run.token_id, run.requested_by, true); } catch { disconnectTokenListeners(run.token_id); }
}

function onProgress({ run, provider, leaseId, said }: Report): Answer {
  renewLease(ROOT, { kind: 'card', key: run.card_id, holder: run.actor, lease_id: leaseId, ttl_s: provider?.ttl_s ?? 1800 });
  const note = said.note ? redact(String(said.note)).trim() : '';
  if (note) {
    updateTask(ROOT, run.card_id, {}, run.actor, { appendNote: `[delegate:${run.provider}] ${note}` });
    reloadAfterWrite();
  }
  return { run: updateRun(run, { status: 'running', external_ref: said.external_ref ? String(said.external_ref) : undefined }) };
}

function onEvidence(report: Report): Answer {
  const evidence = storeEvidence(report, report.said);
  reloadAfterWrite();
  return { run: updateRun(report.run, { status: 'running', summary: evidence.summary || undefined }), evidence };
}

function onCompleted(report: Report): Answer {
  const { run, said } = report;
  const evidence = said.evidence && typeof said.evidence === 'object' ? storeEvidence(report, fieldsOf(said.evidence)) : undefined;
  const pr = typeof said.pr_url === 'string' && /^https:\/\/github\.com\/.+\/pull\/\d+/.test(said.pr_url.trim()) ? said.pr_url.trim() : '';
  const summary = redact(String(said.summary || evidence?.summary || 'Cloud delegate completed')).trim();
  // The card goes to review only with the whole context block.
  const c = fieldsOf(said.context);
  const context = c.what && c.why && c.do && c.rec && c.after
    ? { what: String(c.what), why: String(c.why), do: String(c.do), rec: String(c.rec), after: String(c.after) } : undefined;
  updateTask(ROOT, run.card_id, {
    ...(pr ? { pr, pr_summary: redact(String(said.pr_summary || summary)).slice(0, 300) } : {}),
    ...(context ? { status: 'review' } : {}),
  }, run.actor, { ...(context ? { context } : {}), appendNote: `[delegate:${run.provider}] completed: ${summary}${pr ? ` (${pr})` : ''}` });
  reloadAfterWrite();
  endAccess(report);
  const updated = updateRun(run, { status: 'completed', summary, pr_url: pr });
  const card = readTask(ROOT, run.card_id);
  if (card.status === 'review' || card.status === 'blocked-on-user') slackBridge.enqueueCardAttention(card, evidence ?? readEvidence(ROOT, run.card_id));
  return { run: updated, ...(evidence ? { evidence } : {}) };
}

function onFailed(report: Report): Answer {
  const { run, said } = report;
  const error = redact(String(said.error || 'cloud delegate failed')).trim();
  try {
    updateTask(ROOT, run.card_id, {}, run.actor, { claim: { op: 'release', who: run.actor }, appendNote: `[delegate:${run.provider}] failed: ${error}` });
    reloadAfterWrite();
  } catch { /* the card moved on: the run still ends */ }
  endAccess(report);
  return { run: updateRun(run, { status: 'failed', error }) };
}

const EVENTS = new Map([['progress', onProgress], ['evidence', onEvidence], ['completed', onCompleted], ['failed', onFailed]]);

export async function delegateCallback(req: http.IncomingMessage, res: http.ServerResponse, runId: string) {
  if (!TEAM_MODE) return send(res, 404, { error: 'cloud delegates require team mode' });
  const run = readDelegateRun(ROOT, runId);
  if (!run) return send(res, 404, { error: 'delegate run not found' });
  if (!ACTIVE_DELEGATE_STATUSES.has(run.status)) return send(res, 409, { error: `delegate run ${run.id} is already ${run.status}`, status: run.status });
  const raw = await readRawBody(req, 256 * 1024);
  const provider = cfg.team.delegates.providers[run.provider];
  if (!isProven(req, raw, run, provider)) return send(res, 401, { error: 'delegate callback requires a valid X-Dasks-Signature or the run single-use Bearer token' });
  let said: unknown;
  try { said = JSON.parse(raw || '{}'); } catch { said = null; }
  if (!isFields(said)) return send(res, 400, { error: 'invalid JSON object' });

  const leaseId = String(said.lease_id || req.headers['x-dasks-lease-id'] || '').trim();
  try { assertLeaseHeld(ROOT, 'card', run.card_id, run.actor, leaseId); }
  catch (e) { return send(res, 409, { error: `delegate callback fenced: ${messageOf(e) || 'lease not held'}`, rule: 'lease_fenced' }); }

  const event = EVENTS.get(String(said.event || 'progress').trim().toLowerCase());
  if (!event) return send(res, 400, { error: 'event must be progress | evidence | completed | failed' });
  return send(res, 200, event({ run, provider, leaseId, said }));
}
