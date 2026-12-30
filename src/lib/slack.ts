// Zero-dependency Slack integration for Dasks Team Mode:
//   - Stage 1 (`mode: "notify"`): 4 noise-free outbound alerts with board deep links (Node 22 native fetch).
//   - Stage 2 (`mode: "socket"` | `"http"`): bidirectional thread sync via Socket Mode (Node 22 native WebSocket,
//     no public ports/Funnel needed on Tailnet) or HTTP Events API (`/webhooks/slack` with HMAC verification).
//   - Follows vercel/board patterns: Inbox+Outbox+Receipt (`run/slack-sync.db`), channel consent (`/dask sync accept`),
//     `chat:write.customize` ("claude via alex" preserving the `via` suffix under 80 chars), permalink jump, and
//     redaction of all outbound and inbound text.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { sameBytes } from './same-bytes.ts';
import { secretsDir } from './auth.ts';
import { redact } from './redact.ts';
import { displayActor, isOwner, parseAgentActor, resolveMemberBySlackId, type TeamConfig } from './team.ts';
import { projectPromoteScope, type ProjectSummary } from './projects.ts';
import type { TouchesCollision } from './claim-guard.ts';
import type { EvidenceBundle } from './evidence.ts';
import type { Task } from './schema.ts';
import {
  acceptChannelSync, activeSyncForChannel, activeSyncForProject, bindThreadLink, cardForThread,
  dueOutbox, enqueueOutbox, getChannelSync, hasReceipt, linkForCard, markInboxDone, markInboxFailed, markOutboxRetry, markOutboxSent,
  pauseChannelSync, recordInboxEvent, recordReceipt,
} from './sync-store.ts';
import { type Fields, fieldsOf, listOf, messageOf, parseJson } from './unknown.ts';

export interface SlackSecrets {
  bot_token: string;
  app_token: string;
  signing_secret: string;
}

/** Load Slack credentials from environment or <secretsDir()>/slack.json (mode 0600). Never stored in config.json. */
export function loadSlackSecrets(): SlackSecrets {
  let file: Partial<SlackSecrets> = {};
  const p = path.join(secretsDir(), 'slack.json');
  try {
    const st = fs.statSync(p); // not-board: secrets file
    if (!(st.mode & 0o077)) file = JSON.parse(fs.readFileSync(p, 'utf8')); // not-board: secrets file
  } catch { /* optional */ }
  return {
    bot_token: String(process.env.SLACK_BOT_TOKEN || file.bot_token || '').trim(),
    app_token: String(process.env.SLACK_APP_TOKEN || file.app_token || '').trim(),
    signing_secret: String(process.env.SLACK_SIGNING_SECRET || file.signing_secret || '').trim(),
  };
}

/** Verify Slack HTTP Events API / Interactivity HMAC-SHA256 signature with 5-minute replay protection. */
export function verifySlackSignature(rawBody: string, timestamp: string, signature: string, signingSecret: string, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!signingSecret || !timestamp || !signature) return false;
  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSec - ts) > 300) return false;
  const base = `v0:${ts}:${rawBody}`;
  const want = `v0=${createHmac('sha256', signingSecret).update(base).digest('hex')}`;
  if (signature.length !== want.length) return false;
  return sameBytes(Buffer.from(signature), Buffer.from(want));
}

/** Format sender username for Slack `chat:write.customize` (<=80 chars, never truncating the ` via <member>` suffix). */
export function slackSenderName(actor: string, team: TeamConfig): { username: string; icon_url?: string } {
  const disp = displayActor(actor);
  const parsed = parseAgentActor(actor);
  const member = parsed ? parsed.via : actor;
  const avatar = team.members[member]?.avatar;
  let username = disp;
  if (username.length > 80) {
    if (parsed) {
      const suffix = ` via ${parsed.via}`;
      const keep = Math.max(1, 80 - suffix.length - 1);
      username = `${parsed.agent.slice(0, keep)}…${suffix}`;
    } else {
      username = username.slice(0, 79) + '…';
    }
  }
  return { username, ...(avatar && /^https:\/\//.test(avatar) ? { icon_url: avatar } : {}) };
}

/** Parse a Slack message permalink (`https://.../archives/C0123ABC/p1727000000123456`) into `{ channel, ts }`. */
export function parseSlackPermalink(url: string): { channel: string; ts: string } | null {
  const m = /\/archives\/([CG][A-Z0-9]{8,})\/p(\d{10})(\d{6})/.exec(String(url || ''));
  if (!m) return null;
  return { channel: m[1], ts: `${m[2]}.${m[3]}` };
}

export function slackPermalink(channel: string, ts: string, workspaceDomain = ''): string {
  const cleanTs = ts.replace('.', '');
  const host = workspaceDomain ? `https://${workspaceDomain}.slack.com` : 'https://slack.com';
  return `${host}/archives/${channel}/p${cleanTs}`;
}

export type SlackFetch = (method: string, token: string, body: Record<string, unknown>) => Promise<unknown>;

// Slack Web API methods that accept JSON bodies with nested structures (blocks, views, etc.).
// Read/info/handshake methods such as `conversations.info` and `apps.connections.open` require
// `application/x-www-form-urlencoded` per Slack's Web API spec (JSON payloads are ignored on GET-style endpoints).
const SLACK_JSON_METHODS = new Set([
  'chat.postMessage',
  'chat.update',
  'chat.postEphemeral',
  'views.open',
  'views.update',
  'views.publish',
  'views.push',
]);

export function buildSlackApiRequest(method: string, token: string, body: Record<string, unknown>): {
  url: string;
  init: RequestInit;
} {
  const useJson = SLACK_JSON_METHODS.has(method)
    || Object.values(body).some((v) => v !== null && v !== undefined && typeof v === 'object');
  if (useJson) {
    return {
      url: `https://slack.com/api/${method}`,
      init: {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
      },
    };
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(body)) {
    if (v === undefined || v === null) continue;
    params.set(k, String(v));
  }
  return {
    url: `https://slack.com/api/${method}`,
    init: {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: params.toString(),
    },
  };
}

/** Build a Slack Socket Mode acknowledgement frame, preserving slash-command responses in `payload`. */
export function socketAckFrame(msgType: string, envelopeId: string, result?: Record<string, unknown>): Record<string, unknown> {
  if (msgType === 'slash_commands') {
    if (result && typeof result.text === 'string') {
      const payload: Record<string, unknown> = { text: result.text };
      if (typeof result.response_type === 'string') payload.response_type = result.response_type;
      return { envelope_id: envelopeId, payload };
    }
    if (result && result.ok === false && typeof result.error === 'string') {
      return { envelope_id: envelopeId, payload: { response_type: 'ephemeral', text: `Dasks 오류: ${result.error}` } };
    }
  }
  return { envelope_id: envelopeId };
}

export const defaultSlackFetch: SlackFetch = async (method, token, body) => {
  const req = buildSlackApiRequest(method, token, body);
  const r = await fetch(req.url, req.init);
  const j = fieldsOf(await r.json());
  if (!r.ok || !j.ok) {
    throw new Error(`slack ${method}: ${j.error || r.status}`);
  }
  return j;
};

export interface SlackBridgeHooks {
  /** Called when a Slack teammate clicks an interactive approval button (uses the exact same server approval path as Web). */
  onProjectApprove?: (projectId: string, ownerHandle: string, expectedVersion?: number, expectedScopeHash?: string) => Promise<{ ok: boolean; message: string }>;
  onProjectArchive?: (projectId: string, callerHandle: string, expectedVersion?: number) => Promise<{ ok: boolean; message: string }>;
  onCardApprove?: (cardId: string, memberHandle: string, revision: number, scopeHash: string) => Promise<{ ok: boolean; message: string }>;
  /** Called when a teammate replies inside a bound Slack thread -> appends redacted note onto the card. */
  onThreadReply?: (cardId: string, memberHandle: string, text: string, externalId: string) => Promise<void>;
  /** Called when `/dask <title>` is invoked in an active synced project channel. */
  onSlashCreateCard?: (projectId: string, memberHandle: string, title: string) => Promise<{ id: string; title: string }>;
  /** Optional check before flushing an outbox message (e.g. skip if project was archived). */
  isProjectOfficial?: (projectId: string) => boolean;
}

export class SlackBridge {
  private root: string;
  private team: TeamConfig;
  private secrets: SlackSecrets;
  private api: SlackFetch;
  private hooks: SlackBridgeHooks;
  private ws: WebSocket | null = null;
  private outboxTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private flushing = false;

  constructor(root: string, team: TeamConfig, hooks: SlackBridgeHooks = {}, opts: { secrets?: SlackSecrets; api?: SlackFetch } = {}) {
    this.root = root;
    this.team = team;
    this.hooks = hooks;
    this.secrets = opts.secrets ?? loadSlackSecrets();
    this.api = opts.api ?? defaultSlackFetch;
  }

  get active(): boolean {
    return this.team.mode === 'team' && this.team.slack.enabled && this.team.slack.mode !== 'off' && !!this.secrets.bot_token;
  }

  private boardLink(subpath: string): string {
    const base = (this.team.slack.board_url || (this.team.tailscale_host ? `https://${this.team.tailscale_host}` : '')).replace(/\/+$/, '');
    return base ? `${base}${subpath}` : subpath;
  }

  // ---------- Stage 1: 4 Noise-Free Outbound Alerts ----------

  /** 1. Owner alert: new `proposed` project waiting for approval. */
  enqueueProjectProposed(proj: ProjectSummary): string | null {
    if (!this.active) return null;
    const ch = this.team.slack.owner_channel || this.team.slack.default_channel;
    if (!ch) return null;
    const link = this.boardLink(`/#/today`);
    const text = redact(`[Dasks] 새 프로젝트 제안: ${proj.title} (${proj.id}) — 제안자: ${proj.proposed_by}${proj.why ? `\n이유: ${proj.why}` : ''}\n승인: ${link}`);
    const scopeHash = createHash('sha256').update(projectPromoteScope(proj)).digest('hex');
    const payload: Record<string, unknown> = {
      channel: ch,
      text,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: `*새 프로젝트 승인 요청:* \`${proj.id}\` — *${redact(proj.title)}*\n제안자: \`${proj.proposed_by}\`${proj.repo ? ` · ${proj.repo}` : ''}${proj.why ? `\n>${redact(proj.why)}` : ''}` } },
        {
          type: 'actions',
          elements: [
            { type: 'button', style: 'primary', text: { type: 'plain_text', text: '정식 승인' }, action_id: 'dasks_project_approve', value: JSON.stringify({ project_id: proj.id, version: proj.version, scope_hash: scopeHash }) },
            { type: 'button', text: { type: 'plain_text', text: '보류' }, action_id: 'dasks_project_archive', value: JSON.stringify({ project_id: proj.id, version: proj.version }) },
            ...(link.startsWith('http') ? [{ type: 'button', text: { type: 'plain_text', text: '보드에서 보기' }, url: link }] : []),
          ],
        },
      ],
    };
    return enqueueOutbox(this.root, { kind: 'project_proposed', targetChannel: ch, payload });
  }

  /** 2. Card owner alert: review ready (with evidence summary) or blocked-on-user question. */
  enqueueCardAttention(task: Task, evidence?: EvidenceBundle | null): string | null {
    if (!this.active) return null;
    const sync = activeSyncForProject(this.root, task.goal);
    const ch = sync?.slack_channel || this.team.slack.default_channel;
    if (!ch) return null;
    const ownerSlack = this.team.members[task.owner]?.slack_id;
    const mention = ownerSlack ? `<@${ownerSlack}> ` : `${task.owner} `;
    const link = this.boardLink(`/#/today`);
    const passCount = evidence ? evidence.checks.filter((c) => c.status === 'pass').length : 0;
    const checkSummary = evidence && evidence.checks.length ? ` · 체크 ${passCount}/${evidence.checks.length} 통과` : '';
    const who = task.claimed_by ? displayActor(task.claimed_by) : task.owner;
    const kindLabel = task.status === 'review' ? '증거 리뷰 준비' : '결정 필요';
    const text = redact(`${mention}[${kindLabel}] \`${task.id}\` ${task.title} (${who}${checkSummary})${task.pr ? `\nPR: ${task.pr}` : ''}\n${link}`);
    return enqueueOutbox(this.root, { kind: 'card_attention', targetChannel: ch, cardId: task.id, payload: { channel: ch, text } });
  }

  /** 3. Collision radar alert: notify only the two colliding owners. */
  enqueueCollisionAlert(c: TouchesCollision): string | null {
    if (!this.active) return null;
    const ch = this.team.slack.default_channel || this.team.slack.owner_channel;
    if (!ch) return null;
    const text = redact(`⚠️ *충돌 레이더:* \`${c.a.display_actor}\` (\`${c.a.id}\`) 와 \`${c.b.display_actor}\` (\`${c.b.id}\`) 가 동시에 겹치는 경로를 수정 중입니다.\n경로: \`${c.a.touches.slice(0, 3).join(', ')}\` ↔ \`${c.b.touches.slice(0, 3).join(', ')}\``);
    return enqueueOutbox(this.root, { kind: 'collision', targetChannel: ch, cardId: c.a.id, payload: { channel: ch, text } });
  }

  /** 4. Revert guardrail alert: prompt team to turn a reverted PR into a permanent lint/CI rule. */
  enqueueRevertGuardrail(projectId: string, prUrl: string, summary: string): string | null {
    if (!this.active) return null;
    const sync = activeSyncForProject(this.root, projectId);
    const ch = sync?.slack_channel || this.team.slack.default_channel || this.team.slack.owner_channel;
    if (!ch) return null;
    const link = this.boardLink(`/p/${projectId}`);
    const text = redact(`🔁 *PR Revert 감지 (\`${projectId}\`):* ${summary}\n${prUrl}\nAGENTS.md 대신 린트/CI 가드레일 카드로 승격하세요: ${link}`);
    return enqueueOutbox(this.root, { kind: 'revert_guardrail', targetChannel: ch, payload: { channel: ch, text } });
  }

  /** Outbound card comment -> synced Slack thread under `claude via alex` identity. */
  enqueueCardReply(cardId: string, projectId: string, actor: string, text: string, externalOriginId?: string): string | null {
    if (!this.active) return null;
    if (externalOriginId && hasReceipt(this.root, externalOriginId)) return null;
    const link = activeSyncForProject(this.root, projectId);
    if (!link) return null;
    const sender = slackSenderName(actor, this.team);
    const safeText = redact(text).slice(0, 3000);
    return enqueueOutbox(this.root, {
      kind: 'card_reply',
      targetChannel: link.slack_channel,
      cardId,
      payload: { channel: link.slack_channel, text: safeText, ...sender, _project_id: projectId, _actor: actor },
    });
  }

  /** Flush due outbox rows with retry backoff (serialized via in-flight mutex to prevent duplicate sends). */
  async flushOutbox(nowMs = Date.now()): Promise<{ sent: number; failed: number }> {
    if (!this.active || this.flushing) return { sent: 0, failed: 0 };
    this.flushing = true;
    try {
      const rows = dueOutbox(this.root, 20, nowMs);
      let sent = 0, failed = 0;
      for (const row of rows) {
        try {
          const p = { ...row.payload };
          const projId = typeof p._project_id === 'string' ? p._project_id : '';
          const actor = typeof p._actor === 'string' ? p._actor : 'dasks';
          delete p._project_id;
          delete p._actor;
          // Re-check official status and active channel consent right before sending project-bound sync posts.
          if (projId && this.hooks.isProjectOfficial && !this.hooks.isProjectOfficial(projId)) {
            markOutboxRetry(this.root, row.id, 'project is no longer official', 1, nowMs);
            failed++;
            continue;
          }
          if (row.kind === 'card_reply' && projId) {
            const curSync = activeSyncForProject(this.root, projId);
            if (!curSync || curSync.slack_channel !== row.target_channel) {
              markOutboxRetry(this.root, row.id, 'channel sync is paused or changed', 1, nowMs);
              failed++;
              continue;
            }
          }
          if (row.card_id && !p.thread_ts) {
            const existingThread = linkForCard(this.root, row.card_id);
            if (existingThread && existingThread.slack_channel === row.target_channel) {
              p.thread_ts = existingThread.thread_ts;
            }
          }
          const resp = fieldsOf(await this.api('chat.postMessage', this.secrets.bot_token, p));
          const ts = String(resp.ts || '');
          const ch = String(resp.channel || row.target_channel);
          markOutboxSent(this.root, row.id, ts, nowMs);
          if (row.card_id && ts) {
            if (!p.thread_ts) bindThreadLink(this.root, row.card_id, ch, ts, this.team.slack.workspace_id, nowMs);
            recordReceipt(this.root, `slack:${ch}:${ts}`, row.card_id, 'board', actor, nowMs);
          }
          sent++;
        } catch (e) {
          markOutboxRetry(this.root, row.id, String(messageOf(e) || e), 5, nowMs);
          failed++;
        }
      }
      return { sent, failed };
    } finally {
      this.flushing = false;
    }
  }

  /** Verify a Slack channel via Slack's own conversations.info API (never trusting client claims) and accept sync. */
  async verifyAndAcceptChannelSync(syncId: string, member: string, observedChannelId?: string): Promise<ReturnType<typeof acceptChannelSync>> {
    const cur = getChannelSync(this.root, syncId);
    if (!cur) throw new Error(`sync "${syncId}" not found`);
    if (this.hooks.isProjectOfficial && !this.hooks.isProjectOfficial(cur.project_id)) {
      throw new Error(`project "${cur.project_id}" is not official`);
    }
    const targetCh = observedChannelId || (/^[CG][A-Z0-9]{8,}$/.test(cur.slack_channel) ? cur.slack_channel : '');
    if (!targetCh) {
      throw new Error('channel consent must be verified from Slack (/dask sync accept <syn_id> inside the target channel)');
    }
    if (/^[CG][A-Z0-9]{8,}$/.test(cur.slack_channel) && observedChannelId && observedChannelId !== cur.slack_channel) {
      throw new Error(`channel mismatch: requested ${cur.slack_channel}, command ran in ${observedChannelId}`);
    }
    if (!this.secrets.bot_token) {
      throw new Error('Slack bot token is required to verify channel membership and Slack Connect status');
    }
    const info = await this.api('conversations.info', this.secrets.bot_token, { channel: targetCh });
    const chObj = fieldsOf(fieldsOf(info).channel);
    if (chObj.id !== targetCh) {
      throw new Error(`Slack API did not confirm channel ID ${targetCh}`);
    }
    const isExtShared = Boolean(chObj.is_ext_shared || chObj.is_shared);
    if (cur.slack_channel.startsWith('#') && (typeof chObj.name !== 'string' || `#${chObj.name.toLowerCase()}` !== cur.slack_channel.toLowerCase())) {
      throw new Error(`channel mismatch: requested ${cur.slack_channel}, got #${typeof chObj.name === 'string' ? chObj.name : ''}`);
    }
    return acceptChannelSync(this.root, syncId, member, { isExtShared, resolvedChannelId: targetCh });
  }

  // ---------- Stage 2: Inbound Event / Command / Action Handlers ----------

  async handleInboundEnvelope(envelope: { type: string; payload: unknown; envelope_id?: string }): Promise<Record<string, unknown>> {
    const payload = fieldsOf(envelope.payload);
    const teamId = String(payload.team_id || fieldsOf(payload.team).id || '').trim();
    const expectedWs = String(this.team.slack.workspace_id || '').trim();
    if (!expectedWs) {
      return { ok: false, error: 'team.slack.workspace_id must be configured for inbound Slack events' };
    }
    if (!teamId || teamId !== expectedWs) {
      return { ok: false, error: 'workspace_id mismatch or missing' };
    }

    // 1. Slash command: /dask sync accept <id> | /dask sync stop <id> | /dask <title>
    if (envelope.type === 'slash_commands' || payload.command === '/dask') {
      return this.handleSlashCommand(payload);
    }

    // 2. Interactive button approval (block_actions)
    if (envelope.type === 'interactive' || payload.type === 'block_actions') {
      return this.handleBlockActions(payload);
    }

    // 3. Events API message inside a synced thread
    const ev = fieldsOf(payload.event);
    if (ev.type === 'message' && !ev.bot_id && !ev.subtype && ev.channel && ev.ts) {
      const inboxId = `ev:${teamId}:${payload.event_id || `${ev.channel}:${ev.ts}`}`;
      // Never store raw unredacted Slack message text in SQLite sync_inbox.
      const redactedText = redact(String(ev.text || ''));
      const minimalPayload = { event_id: payload.event_id || '', channel: String(ev.channel), user: String(ev.user || ''), ts: String(ev.ts), thread_ts: String(ev.thread_ts || ''), text: redactedText.slice(0, 500) };
      if (!recordInboxEvent(this.root, inboxId, { workspaceId: teamId, eventType: ev.type, channelId: String(ev.channel), threadTs: String(ev.thread_ts || ev.ts), payload: minimalPayload })) {
        return { ok: true, duplicate: true };
      }
      try {
        const extId = `slack:${ev.channel}:${ev.ts}`;
        if (hasReceipt(this.root, extId)) { markInboxDone(this.root, inboxId); return { ok: true, skipped: 'echo' }; }
        const member = resolveMemberBySlackId(String(ev.user || ''), this.team);
        if (!member) { markInboxDone(this.root, inboxId); return { ok: true, skipped: 'unmapped_user' }; }
        const threadRoot = String(ev.thread_ts || ev.ts);
        const linked = cardForThread(this.root, String(ev.channel), threadRoot);
        if (linked && this.hooks.onThreadReply) {
          const projId = linked.card_id.split('.')[0];
          const activeSync = activeSyncForChannel(this.root, String(ev.channel));
          if (!activeSync || activeSync.project_id !== projId || (this.hooks.isProjectOfficial && !this.hooks.isProjectOfficial(projId))) {
            markInboxDone(this.root, inboxId);
            return { ok: true, skipped: 'sync_inactive' };
          }
          // Write the board reply FIRST, then record the dedupe receipt so a transient write failure can be cleanly retried.
          await this.hooks.onThreadReply(linked.card_id, member, redactedText, extId);
          recordReceipt(this.root, extId, linked.card_id, 'slack', member);
        }
        markInboxDone(this.root, inboxId);
        return { ok: true, card_id: linked?.card_id ?? null };
      } catch (e) {
        markInboxFailed(this.root, inboxId, String(messageOf(e) || e));
        throw e;
      }
    }
    return { ok: true, ignored: true };
  }

  private async handleSlashCommand(payload: Fields): Promise<Record<string, unknown>> {
    const member = resolveMemberBySlackId(String(payload.user_id || ''), this.team);
    if (!member) return { response_type: 'ephemeral', text: 'Dasks 팀원 매핑(`team.members.<handle>.slack_id`)이 필요합니다.' };
    const text = String(payload.text || '').trim();
    const channelId = String(payload.channel_id || '');
    const acceptM = /^sync\s+accept\s+(syn_[0-9a-f]{8})$/.exec(text);
    if (acceptM) {
      try {
        const row = await this.verifyAndAcceptChannelSync(acceptM[1], member, channelId);
        return { response_type: 'in_channel', text: `Dasks 동기화 시작됨: \`${row.id}\` (프로젝트 \`${row.project_id}\`, 승인자 \`${member}\`). 중지: \`/dask sync stop ${row.id}\`` };
      } catch (e) {
        return { response_type: 'ephemeral', text: `동기화 승인 실패: ${messageOf(e) || e}` };
      }
    }
    const stopM = /^sync\s+stop\s+(syn_[0-9a-f]{8})$/.exec(text);
    if (stopM) {
      const row = pauseChannelSync(this.root, stopM[1], `stopped in Slack by ${member}`);
      return { response_type: 'in_channel', text: `Dasks 동기화 중지됨: \`${row.id}\` (중지자 \`${member}\`)` };
    }
    if (text && this.hooks.onSlashCreateCard) {
      const active = activeSyncForChannel(this.root, channelId);
      if (!active || (this.hooks.isProjectOfficial && !this.hooks.isProjectOfficial(active.project_id))) {
        return { response_type: 'ephemeral', text: '이 채널에 활성화된 정식 프로젝트 동기화가 없습니다. 먼저 `/dask sync accept <id>`로 연결하세요.' };
      }
      const card = await this.hooks.onSlashCreateCard(active.project_id, member, redact(text));
      return { response_type: 'in_channel', text: `카드 생성됨: \`${card.id}\` — ${card.title} (담당자: \`${member}\`)` };
    }
    return { response_type: 'ephemeral', text: '사용법: `/dask <카드 제목>` · `/dask sync accept <syn_id>` · `/dask sync stop <syn_id>`' };
  }

  private async handleBlockActions(payload: Fields): Promise<Record<string, unknown>> {
    const actions = listOf(payload.actions).map(fieldsOf);
    const userId = String(fieldsOf(payload.user).id || '');
    const member = resolveMemberBySlackId(userId, this.team);
    if (!member) return { ok: false, error: 'unmapped Slack user cannot approve' };
    const teamId = String(fieldsOf(payload.team).id || '');
    const results: unknown[] = [];

    for (const a of actions) {
      const actionId = String(a.action_id || '');
      const actionTs = String(a.action_ts || fieldsOf(payload.container).message_ts || Date.now());
      const inboxId = `act:${teamId}:${actionId}:${userId}:${actionTs}`;
      const minimalAction = { action_id: actionId, action_ts: actionTs, user: userId };
      if (!recordInboxEvent(this.root, inboxId, { workspaceId: teamId, eventType: actionId, channelId: String(fieldsOf(payload.channel).id || ''), threadTs: String(fieldsOf(payload.message).ts || ''), payload: minimalAction })) {
        results.push({ actionId, duplicate: true });
        continue;
      }
      try {
        const val = fieldsOf(parseJson(String(a.value || '{}')));
        const ver = Number.isInteger(Number(val.version)) && Number(val.version) >= 1 ? Number(val.version) : undefined;
        const scopeHash = typeof val.scope_hash === 'string' && val.scope_hash.trim() ? val.scope_hash.trim() : undefined;
        if (actionId === 'dasks_project_approve') {
          if (!isOwner(member, this.team)) throw new Error('only an Owner of Dasks may approve a project');
          if (this.hooks.onProjectApprove) results.push(await this.hooks.onProjectApprove(String(val.project_id || ''), member, ver, scopeHash));
        } else if (actionId === 'dasks_project_archive') {
          if (this.hooks.onProjectArchive) results.push(await this.hooks.onProjectArchive(String(val.project_id || ''), member, ver));
        } else if (actionId === 'dasks_card_approve') {
          if (this.hooks.onCardApprove) results.push(await this.hooks.onCardApprove(String(val.card_id || ''), member, Number(val.revision || 0), String(val.scope_hash || '')));
        }
        markInboxDone(this.root, inboxId);
      } catch (e) {
        markInboxFailed(this.root, inboxId, String(messageOf(e) || e));
        results.push({ actionId, ok: false, error: String(messageOf(e) || e) });
      }
    }
    return { ok: true, results };
  }

  // ---------- Lifecycle (Outbox Flush + Optional Socket Mode WebSocket) ----------

  start(): void {
    if (!this.active) return;
    this.stopped = false;
    this.outboxTimer = setInterval(() => { void this.flushOutbox(); }, 2000);
    this.outboxTimer.unref();
    if (this.team.slack.mode === 'socket' && this.secrets.app_token) {
      void this.connectSocket();
    }
  }

  private async connectSocket(): Promise<void> {
    if (this.stopped || !this.secrets.app_token) return;
    try {
      const resp = fieldsOf(await this.api('apps.connections.open', this.secrets.app_token, {}));
      const wsUrl = String(resp.url || '');
      if (!wsUrl) throw new Error('apps.connections.open returned no url');
      const ws = new WebSocket(wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => { this.reconnectAttempt = 0; });
      ws.addEventListener('message', (ev) => {
        let msg: Fields;
        try { msg = fieldsOf(parseJson(String(ev.data))); } catch { return; }
        if (msg.type === 'disconnect') {
          ws.close();
          return;
        }
        // Process then ACK envelope_id with any slash-command payload within Slack's 3s window.
        // If processing takes longer than 2.5s, ACK early so Slack does not retry, then post late slash results to response_url.
        const msgType = String(msg.type || ''), responseUrl = fieldsOf(msg.payload).response_url;
        let acked = false;
        const sendAck = (result?: Record<string, unknown>) => {
          if (acked) return;
          acked = true;
          clearTimeout(deadline);
          if (msg.envelope_id && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify(socketAckFrame(msgType, String(msg.envelope_id), result)));
          }
        };
        const deadline = setTimeout(() => {
          sendAck(msgType === 'slash_commands' ? { response_type: 'ephemeral', text: '처리 중입니다…' } : undefined);
        }, 2500);
        deadline.unref?.();
        this.handleInboundEnvelope({ type: msgType, payload: msg.payload })
          .then((result) => {
            if (!acked) {
              sendAck(result);
            } else if (msgType === 'slash_commands' && typeof responseUrl === 'string' && /^https:\/\/hooks\.slack\.com\//.test(responseUrl)) {
              const frame = socketAckFrame(msgType, String(msg.envelope_id || ''), result);
              if (frame.payload) {
                void fetch(responseUrl, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json; charset=utf-8' },
                  body: JSON.stringify(frame.payload),
                }).catch(() => {});
              }
            }
          }, (err) => {
            console.error(`slack socket error: ${err?.message || err}`);
            sendAck(msgType === 'slash_commands' ? { ok: false, error: '요청 처리 중 오류가 발생했습니다.' } : undefined);
          });
      });
      ws.addEventListener('close', () => {
        if (this.ws === ws) this.ws = null;
        this.scheduleReconnect();
      });
      ws.addEventListener('error', () => {
        try { ws.close(); } catch { /* ignore */ }
      });
    } catch (e) {
      console.error(`slack socket connect failed: ${messageOf(e) || e}`);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const delay = Math.min(30_000, 1000 * Math.pow(2, this.reconnectAttempt++));
    this.reconnectTimer = setTimeout(() => { void this.connectSocket(); }, delay);
    this.reconnectTimer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.outboxTimer) { clearInterval(this.outboxTimer); this.outboxTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) { try { this.ws.close(); } catch { /* ignore */ } this.ws = null; }
  }
}
