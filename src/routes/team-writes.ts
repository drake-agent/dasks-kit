// Writes to what a team shares: agent tokens, project proposals and approvals, verification evidence, Slack channel syncs.
import http from 'node:http';
import { buildAgentConnectPrompt, resolveBoardPublicUrl } from '../lib/agent-connect.ts';
import { versionOf } from '../lib/bodies.ts';
import { writeEvidence } from '../lib/evidence.ts';
import { assertOfficialForSharedResource, proposeProject } from '../lib/projects.ts';
import { pauseChannelSync, requestChannelSync } from '../lib/sync-store.ts';
import { issueTeamToken } from '../lib/team-tokens.ts';
import { isOwner } from '../lib/team.ts';
import { readTask } from '../lib/write.ts';
import { boardCard, cardIdOf, requireBoardHuman } from './access.ts';
import { safeDecode, send } from './http.ts';
import { pageReply } from './page-reply.ts';
import { cfg, reloadAfterWrite, revokeTokenAndDisconnect, ROOT, tailscaleProxyReq, TEAM_MODE, TLS, tokenOwnerMember } from './runtime.ts';
import { approveProjectUnified, archiveProjectUnified, slackBridge } from './services.ts';
import { type WriteRequest } from './write-request.ts';

/** A body field as text; undefined when it is missing or empty. */
const textOf = (v: unknown): string | undefined => (v ? String(v) : undefined);
/** A body field as text; undefined only when it is missing ('' clears what is stored). */
const sentText = (v: unknown): string | undefined => (v === undefined ? undefined : String(v));
/** The logged-in human and the name their write is recorded under. */
function webHuman(req: http.IncomingMessage) {
  const human = requireBoardHuman(req);
  return { who: TEAM_MODE ? human.member : 'user', sidHash: human.sidHash };
}

// ---------- agent tokens (human session only) ----------
/** POST /api/team/tokens: a new agent token of the caller, with the prompt that connects an agent with it. */
export function createTeamToken({ req, res, body }: WriteRequest) {
  if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
  const human = requireBoardHuman(req);
  const { ttl_sec } = body;
  const issued = issueTeamToken(ROOT, {
    ownerMember: human.member,
    agentName: String(body.agent ?? body.agent_name ?? ''),
    scopes: Array.isArray(body.scopes) ? body.scopes.map(String) : undefined,
    cardScope: textOf(body.card_scope),
    projectScope: textOf(body.project_scope),
    ttlSec: ttl_sec !== undefined && ttl_sec !== null && ttl_sec !== '' ? Number(ttl_sec) : undefined,
    note: textOf(body.note),
  });
  const { record, token } = issued;
  const boardUrl = resolveBoardPublicUrl(
    cfg.team.slack.board_url,
    req.headers.host,
    Boolean(TLS || (tailscaleProxyReq.has(req) && String(req.headers['x-forwarded-proto'] || '').toLowerCase() === 'https')),
    Number(process.env.DASKS_PORT) || cfg.server.port,
  );
  const connectPrompt = buildAgentConnectPrompt({
    boardUrl, token, actor: record.actor, displayActor: record.display_actor,
    projectScope: record.project_scope || undefined, cardScope: record.card_scope || undefined, expiresAt: record.expires_at,
  });
  return send(res, 201, pageReply('POST /api/team/tokens', { ...issued, board_url: boardUrl, connect_prompt: connectPrompt }));
}
export function revokeToken({ req, res }: WriteRequest, m: RegExpExecArray) {
  if (!TEAM_MODE) return send(res, 404, { error: 'team tokens are only available in team mode' });
  const { member } = requireBoardHuman(req);
  const { rec, disconnected } = revokeTokenAndDisconnect(m[1], member, isOwner(member, cfg.team));
  return send(res, 200, pageReply('POST /api/team/tokens/:id/revoke', { ...rec, disconnected }));
}

// ---------- projects (data/goals/<id>.yaml SSOT) ----------
/** POST /api/projects: anyone may propose; an Owner approves. */
export function createProject({ req, res, actor, body }: WriteRequest) {
  const project = proposeProject(ROOT, body, actor, cfg.team, new Date(), tokenOwnerMember.get(req));
  reloadAfterWrite();
  if (TEAM_MODE && project.lifecycle === 'proposed') slackBridge.enqueueProjectProposed(project);
  return send(res, 201, pageReply('POST /api/projects', { ok: true, project }));
}
/** POST /api/projects/:id/approve | archive. */
export function decideProject({ req, res, body }: WriteRequest, m: RegExpExecArray) {
  const id = safeDecode(m[1]);
  const { who, sidHash } = webHuman(req);
  const expectedVersion = versionOf(body.expected_version);
  const out = m[2] === 'approve'
    ? approveProjectUnified(id, who, 'web', sidHash, {
      expectedVersion, expectedScopeHash: textOf(body.expected_scope_hash), slackChannel: sentText(body.slack_channel), comment: textOf(body.comment),
    })
    : archiveProjectUnified(id, who, 'web', sidHash, { reason: textOf(body.reason), expectedVersion });
  return send(res, 200, pageReply(m[2] === 'approve' ? 'POST /api/projects/:id/approve' : 'POST /api/projects/:id/archive', { ok: true, ...out }));
}

// ---------- evidence ----------
/** POST /api/tasks/:id/evidence: structured verification evidence of a card. */
export function addEvidence({ res, actor, body }: WriteRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]);
  boardCard(id);
  const evidence = writeEvidence(ROOT, id, {
    ci_sha: sentText(body.ci_sha), checks: body.checks, artifacts: body.artifacts, summary: sentText(body.summary),
    expected_version: versionOf(body.expected_version), lease_id: sentText(body.lease_id),
  }, actor);
  reloadAfterWrite();
  const card = readTask(ROOT, id);
  if (TEAM_MODE && (card.status === 'review' || card.status === 'blocked-on-user')) slackBridge.enqueueCardAttention(card, evidence);
  return send(res, 200, { card: id, evidence });
}

// ---------- Slack channel sync consent (official projects only) ----------
export function requestSync({ req, res, body }: WriteRequest) {
  const { who } = webHuman(req);
  const projectId = String(body.project_id ?? '').trim();
  const slackChannel = String(body.slack_channel ?? '').trim();
  assertOfficialForSharedResource(ROOT, projectId, 'Slack channel sync', cfg.team);
  const sync = requestChannelSync(ROOT, projectId, slackChannel, who);
  return send(res, 201, pageReply('POST /api/slack/syncs', { sync, accept_command: `/dask sync accept ${sync.id}` }));
}
/** POST /api/slack/syncs/:id/accept | stop. */
export function decideSync({ req, res, body }: WriteRequest, m: RegExpExecArray) {
  const { who } = webHuman(req);
  if (m[2] === 'accept') {
    // Channel consent MUST originate from inside the target Slack channel via `/dask sync accept <syn_id>`, never Web.
    return send(res, 403, { error: 'channel consent must be granted inside the target Slack channel via `/dask sync accept <syn_id>`', rule: 'slack_channel_consent_required' });
  }
  return send(res, 200, pageReply('POST /api/slack/syncs/:id/stop', { sync: pauseChannelSync(ROOT, m[1], textOf(body.reason) ?? `stopped by ${who}`) }));
}
