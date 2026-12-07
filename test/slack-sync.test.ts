// Slack integration tests: HMAC signature verification, 80-char sender attribution,
// channel consent (pending -> accept -> stop + Slack Connect refusal), durable outbox/retry,
// inbound thread reply + echo suppression, and interactive Owner approval security.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  buildSlackApiRequest, parseSlackPermalink, SlackBridge, slackSenderName, socketAckFrame, verifySlackSignature,
} from '../src/lib/slack.ts';
import {
  acceptChannelSync, closeSyncDb, linkForCard, listChannelSyncs, listUndelivered,
  requestChannelSync,
} from '../src/lib/sync-store.ts';
import { DEFAULT_SLACK, DEFAULT_TEAM, type TeamConfig } from '../src/lib/team.ts';
import { tempRepo } from './helpers.ts';

const TEAM: TeamConfig = {
  ...DEFAULT_TEAM,
  mode: 'team',
  owners: ['alex'],
  members: {
    alex: { login: 'alex@acme.com', name: 'Alex', slack_id: 'U_ALEX', avatar: 'https://img.example/alex.png' },
    mina: { login: 'mina@acme.com', name: 'Mina', slack_id: 'U_MINA' },
  },
  slack: {
    ...DEFAULT_SLACK,
    enabled: true,
    mode: 'socket',
    owner_channel: 'C01OWNER',
    default_channel: 'C02TEAM',
    board_url: 'https://dasks.tailnet.ts.net',
    workspace_id: 'T01ACME',
  },
};

test('verifySlackSignature validates HMAC-SHA256 and rejects bad sigs or stale timestamps', () => {
  const secret = 'test-signing-secret';
  const body = '{"type":"event_callback"}';
  const now = 1796520000;
  const sig = `v0=${createHmac('sha256', secret).update(`v0:${now}:${body}`).digest('hex')}`;
  assert.equal(verifySlackSignature(body, String(now), sig, secret, now), true);
  assert.equal(verifySlackSignature(body, String(now), sig + '0', secret, now), false);
  assert.equal(verifySlackSignature(body, String(now - 301), sig, secret, now), false);
  assert.equal(verifySlackSignature('tampered', String(now), sig, secret, now), false);
});

test('slackSenderName preserves " via <member>" suffix under 80 chars and attaches member avatar', () => {
  const s1 = slackSenderName('claude--alex', TEAM);
  assert.equal(s1.username, 'claude via alex');
  assert.equal(s1.icon_url, 'https://img.example/alex.png');

  const longAgent = 'a'.repeat(18);
  const longMember = 'b'.repeat(20);
  const s2 = slackSenderName(`${longAgent}--${longMember}`, TEAM);
  assert.ok(s2.username.length <= 80);
  assert.ok(s2.username.endsWith(` via ${longMember}`));

  assert.deepEqual(
    parseSlackPermalink('https://acme.slack.com/archives/C0123ABCD/p1727000000123456'),
    { channel: 'C0123ABCD', ts: '1727000000.123456' },
  );
});

test('channel consent, bidirectional Inbox+Outbox+Receipt, echo suppression, retry & Owner button approval', async () => {
  const { root, cleanup } = tempRepo();
  try {
    // 1. Channel consent: pending -> accept -> active; Slack Connect externally shared channel refused!
    const syn = requestChannelSync(root, 'atlas', 'C0123ATLAS', 'mina');
    assert.equal(syn.state, 'pending');
    assert.throws(() => acceptChannelSync(root, syn.id, 'mina', { isExtShared: true }), /Slack Connect/);

    const syn2 = requestChannelSync(root, 'atlas', 'C0123ATLAS', 'mina');
    const posted: Array<{ method: string; body: Record<string, unknown> }> = [];
    const replies: Array<{ cardId: string; member: string; text: string }> = [];
    const approvedProjects: Array<{ projectId: string; owner: string; version?: number }> = [];
    let failNext = false;
    let mockExtShared = false;

    const bridge = new SlackBridge(
      root,
      TEAM,
      {
        onProjectApprove: async (projectId, owner, version) => {
          approvedProjects.push({ projectId, owner, version });
          return { ok: true, message: 'approved' };
        },
        onThreadReply: async (cardId, member, text) => {
          replies.push({ cardId, member, text });
        },
        isProjectOfficial: (id) => id === 'atlas',
      },
      {
        secrets: { bot_token: 'xoxb-test', app_token: 'xapp-test', signing_secret: 'sec' },
        api: async (method, _token, body) => {
          if (method === 'conversations.info') {
            return { ok: true, channel: { id: String(body.channel), name: 'atlas', is_ext_shared: mockExtShared, is_shared: mockExtShared } };
          }
          if (failNext) throw new Error('channel_not_found');
          posted.push({ method, body });
          return { ok: true, channel: String(body.channel), ts: `1727000000.00000${posted.length}` };
        },
      },
    );

    // Missing team_id rejected when workspace_id is pinned
    const missingWs = await bridge.handleInboundEnvelope({
      type: 'slash_commands',
      payload: { command: '/dask', user_id: 'U_MINA', channel_id: 'C0123ATLAS', text: `sync accept ${syn2.id}` },
    });
    assert.equal(missingWs.ok, false);

    // Wrong channel rejected on /dask sync accept
    const wrongCh = await bridge.handleInboundEnvelope({
      type: 'slash_commands',
      payload: { team_id: 'T01ACME', command: '/dask', user_id: 'U_MINA', channel_id: 'C9999OTHER', text: `sync accept ${syn2.id}` },
    });
    assert.match(String(wrongCh.text), /실패|mismatch/);

    // Slack Connect channel detected via conversations.info -> refused!
    mockExtShared = true;
    const extRefused = await bridge.handleInboundEnvelope({
      type: 'slash_commands',
      payload: { team_id: 'T01ACME', command: '/dask', user_id: 'U_MINA', channel_id: 'C0123ATLAS', text: `sync accept ${syn2.id}` },
    });
    assert.match(String(extRefused.text), /Slack Connect/);
    mockExtShared = false;

    // Re-request & accept cleanly inside matching internal channel
    const syn3 = requestChannelSync(root, 'atlas', 'C0123ATLAS', 'mina');
    const accRes = await bridge.handleInboundEnvelope({
      type: 'slash_commands',
      payload: { team_id: 'T01ACME', command: '/dask', user_id: 'U_MINA', channel_id: 'C0123ATLAS', text: `sync accept ${syn3.id}` },
    });
    assert.match(String(accRes.text), /동기화 시작됨/);
    assert.equal(listChannelSyncs(root, 'atlas')[0].state, 'active');

    // 2. Outbound card reply posts under "claude via mina" and binds thread_links
    const fakeSecret = ['sk', '12345678901234567890123456789012'].join('-');
    bridge.enqueueCardReply('atlas.t-1', 'atlas', 'claude--mina', `Fixed auth check with token ${fakeSecret}`);
    const flushed = await bridge.flushOutbox();
    assert.equal(flushed.sent, 1);
    assert.equal(posted[0].body.username, 'claude via mina');
    assert.ok(!String(posted[0].body.text).includes(fakeSecret), 'secrets must be redacted before leaving for Slack');
    const link = linkForCard(root, 'atlas.t-1');
    assert.equal(link?.slack_channel, 'C0123ATLAS');
    const rootTs = link!.thread_ts;

    // 3. Echo of board's own message ts is suppressed; teammate reply in that thread imports once (deduped on replay)
    const echo = await bridge.handleInboundEnvelope({
      type: 'events_api',
      payload: { team_id: 'T01ACME', event_id: 'EvEcho', event: { type: 'message', user: 'U_ALEX', channel: 'C0123ATLAS', ts: rootTs, text: 'echo' } },
    });
    assert.equal(echo.skipped, 'echo');

    const inboundEv = {
      type: 'events_api',
      payload: { team_id: 'T01ACME', event_id: 'EvReply1', event: { type: 'message', user: 'U_ALEX', channel: 'C0123ATLAS', thread_ts: rootTs, ts: '1727000001.000100', text: 'Please add rate-limit test too' } },
    };
    const r1 = await bridge.handleInboundEnvelope(inboundEv);
    const r2 = await bridge.handleInboundEnvelope(inboundEv); // duplicate replay
    assert.equal(r1.card_id, 'atlas.t-1');
    assert.equal(r2.duplicate, true);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].member, 'alex');

    // 4. Interactive button approval: non-owner Mina rejected; Owner Alex succeeds
    const minaClick = await bridge.handleInboundEnvelope({
      type: 'interactive',
      payload: {
        team: { id: 'T01ACME' },
        user: { id: 'U_MINA' },
        actions: [{ action_id: 'dasks_project_approve', action_ts: '100.1', value: JSON.stringify({ project_id: 'atlas', version: 1 }) }],
      },
    });
    assert.equal((minaClick.results as any[])[0].ok, false);
    assert.equal(approvedProjects.length, 0);

    const alexClick = await bridge.handleInboundEnvelope({
      type: 'interactive',
      payload: {
        team: { id: 'T01ACME' },
        user: { id: 'U_ALEX' },
        actions: [{ action_id: 'dasks_project_approve', action_ts: '100.2', value: JSON.stringify({ project_id: 'atlas', version: 1 }) }],
      },
    });
    assert.equal((alexClick.results as any[])[0].ok, true);
    assert.deepEqual(approvedProjects, [{ projectId: 'atlas', owner: 'alex', version: 1 }]);

    // 5. Pausing channel sync stops BOTH inbound thread replies AND queued outbound card replies!
    const stopRes = await bridge.handleInboundEnvelope({
      type: 'slash_commands',
      payload: { team_id: 'T01ACME', command: '/dask', user_id: 'U_MINA', channel_id: 'C0123ATLAS', text: `sync stop ${syn3.id}` },
    });
    assert.match(String(stopRes.text), /중지됨/);
    const pausedInbound = await bridge.handleInboundEnvelope({
      type: 'events_api',
      payload: { team_id: 'T01ACME', event_id: 'EvAfterStop', event: { type: 'message', user: 'U_ALEX', channel: 'C0123ATLAS', thread_ts: rootTs, ts: '1727000002.000100', text: 'after stop' } },
    });
    assert.equal(pausedInbound.skipped, 'sync_inactive');
    assert.equal(replies.length, 1);

    // Re-activate to test partial delivery failure -> undelivered after 5 retries
    const syn4 = requestChannelSync(root, 'atlas', 'C0123ATLAS', 'mina');
    await bridge.handleInboundEnvelope({
      type: 'slash_commands',
      payload: { team_id: 'T01ACME', command: '/dask', user_id: 'U_MINA', channel_id: 'C0123ATLAS', text: `sync accept ${syn4.id}` },
    });

    // 6. Partial delivery failure marks undelivered after 5 retries without throwing
    failNext = true;
    bridge.enqueueCardReply('atlas.t-1', 'atlas', 'claude--mina', 'Retry test');
    let t = Date.now();
    for (let i = 0; i < 6; i++) {
      await bridge.flushOutbox(t);
      t += 60_000;
    }
    assert.equal(listUndelivered(root, 'atlas.t-1').length, 1);
  } finally {
    closeSyncDb(root);
    cleanup();
  }
});

test('buildSlackApiRequest uses form-encoded body for read/handshake methods and JSON for chat.postMessage; socketAckFrame carries slash payloads', () => {
  const infoReq = buildSlackApiRequest('conversations.info', 'xoxb-fake', { channel: 'C0123ATLAS' });
  assert.equal(infoReq.url, 'https://slack.com/api/conversations.info');
  assert.equal((infoReq.init.headers as Record<string, string>)['Content-Type'], 'application/x-www-form-urlencoded; charset=utf-8');
  assert.equal(infoReq.init.body, 'channel=C0123ATLAS');

  const openReq = buildSlackApiRequest('apps.connections.open', 'xapp-fake', {});
  assert.equal((openReq.init.headers as Record<string, string>)['Content-Type'], 'application/x-www-form-urlencoded; charset=utf-8');
  assert.equal(openReq.init.body, '');

  const postReq = buildSlackApiRequest('chat.postMessage', 'xoxb-fake', { channel: 'C0123ATLAS', text: 'hi', blocks: [] });
  assert.equal((postReq.init.headers as Record<string, string>)['Content-Type'], 'application/json; charset=utf-8');
  assert.equal(postReq.init.body, JSON.stringify({ channel: 'C0123ATLAS', text: 'hi', blocks: [] }));

  assert.deepEqual(
    socketAckFrame('slash_commands', 'env-1', { response_type: 'in_channel', text: 'ok' }),
    { envelope_id: 'env-1', payload: { response_type: 'in_channel', text: 'ok' } },
  );
  assert.deepEqual(
    socketAckFrame('slash_commands', 'env-2', { ok: false, error: 'workspace_id mismatch' }),
    { envelope_id: 'env-2', payload: { response_type: 'ephemeral', text: 'Dasks 오류: workspace_id mismatch' } },
  );
  assert.deepEqual(
    socketAckFrame('events_api', 'env-3', { ok: true }),
    { envelope_id: 'env-3' },
  );
});
