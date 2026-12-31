// Reads of what runs beside the cards: the board's health, the fleet, backup, captain, leases, Slack and cloud delegates.
import { apiIndex } from '../lib/api-index.ts';
import { remoteShown } from '../lib/backup.ts';
import { listDelegateProviders, listDelegateRuns, readDelegateRun, sweepExpiredDelegateRuns } from '../lib/delegate.ts';
import { handsOffOn } from '../lib/hands-off.ts';
import { jobOutcomes } from '../lib/job-outcome.ts';
import { listLeases } from '../lib/leases-store.ts';
import { loadStats } from '../lib/load.ts';
import { SCHEMA_VERSION } from '../lib/migrate.ts';
import { resolveRunnerConfig } from '../lib/runner-config.ts';
import { parseSlackPermalink, slackPermalink } from '../lib/slack.ts';
import { readSummary } from '../lib/summary.ts';
import { cardForThread, linkForCard, listChannelSyncs, listUndelivered } from '../lib/sync-store.ts';
import { corruptJournalHelp, corruptJournals } from '../lib/write-commit.ts';
import { safeDecode, send } from './http.ts';
import { pageReply } from './page-reply.ts';
import { type ReadRequest } from './read-request.ts';
import {
  board, cfg, NODE_PROBLEM, reloadStats, ROOT, schemaProblem, specIndexAttempts, specIndexFailed, TEAM_MODE, version,
} from './runtime.ts';
import { backup, backupNow, behindOf, chat, cleanupDelegateRun, fleet, KIT_COMMIT, lease, prStatus, reviewPrs, reviewTriage } from './services.ts';

/** Ready = the spec index, the write journal, the schema and every file are good; else 503 with the part that is not. */
export function getHealth({ res }: ReadRequest) {
  const kept = corruptJournals(ROOT);
  const parts = {
    spec_index: { ok: !specIndexFailed, attempts: specIndexAttempts, ...(specIndexFailed ? { error: specIndexFailed } : {}) },
    journal: { ok: !kept.length, ...(kept.length ? { error: corruptJournalHelp(ROOT, kept) } : {}) },
    schema: { ok: !schemaProblem, version: SCHEMA_VERSION, ...(schemaProblem ? { error: schemaProblem } : {}) },
    files: { ok: !board.loadErrors.length, ...(board.loadErrors.length ? { errors: board.loadErrors.length, first: board.loadErrors.slice(0, 5) } : {}) },
  };
  const ready = Object.values(parts).every((x) => x.ok);
  // The backup is not a part: a failing push is a warning, never a reason to stop serving.
  const b = backupNow();
  const warnings = [b.warning, NODE_PROBLEM].filter((w): w is string => !!w);
  return send(res, ready ? 200 : 503, { ok: ready, ready, version, hands_off: handsOffOn(ROOT), ...parts, backup: { state: b.state }, warnings, reload: { ...reloadStats, task_parses: loadStats.task_parses } });
}
export const getApiIndex = ({ res }: ReadRequest) => send(res, 200, apiIndex());

export function getFleet({ res }: ReadRequest) {
  const { dead_min } = cfg.fleet;
  return send(res, 200, pageReply('GET /api/fleet', { now: new Date().toISOString(), dead_min, kit: KIT_COMMIT, machines: fleet.list(dead_min).map((m) => ({ ...m, behind: behindOf(m.version) })) }));
}
export const getRunnerConfig = ({ res, url }: ReadRequest) => send(res, 200, resolveRunnerConfig(ROOT, url.searchParams.get('host')));
export const getLeases = ({ res, url }: ReadRequest) => send(res, 200, { leases: listLeases(ROOT, url.searchParams.get('kind') ?? undefined) });
export const getJobOutcomes = ({ res }: ReadRequest, m: RegExpExecArray) => send(res, 200, jobOutcomes(ROOT, safeDecode(m[1])));

export const getBackup = ({ res }: ReadRequest) => send(res, 200, { remote: remoteShown(cfg.backup.remote), every_min: cfg.backup.every_min, ...backup.status(), ...backupNow() });
export const getSummary = ({ res }: ReadRequest) => send(res, 200, pageReply('GET /api/summary', { at: cfg.summary.at, summary: readSummary(ROOT) }));
export function getReviewTriage({ res }: ReadRequest) {
  void prStatus.refresh(reviewPrs()); // for the next read; this one answers with what is known
  return send(res, 200, pageReply('GET /api/review-triage', reviewTriage()));
}

// ---------- captain ----------
export function getCaptain({ res }: ReadRequest) {
  const l = lease.current(), { harness, lease_sec, auto_merge, same_machine_review, watch_gap_sec } = cfg.captain;
  return send(res, 200, pageReply('GET /api/captain', { lease: l ? { holder: l.holder, since: l.since, expires_at: l.expires_at } : null, harness, lease_sec,
    auto_merge, same_machine_review, watch_gap_sec, chat_seq: chat.lastSeq, hands_off: handsOffOn(ROOT) }));
}
export function getCaptainChat({ res, url }: ReadRequest) {
  const since = url.searchParams.get('since');
  if (since !== null && !/^\d{1,9}$/.test(since)) return send(res, 400, { error: 'since must be a message number' });
  return send(res, 200, pageReply('GET /api/captain/chat', { last_seq: chat.lastSeq, messages: chat.since(since === null ? null : Number(since)) }));
}

// ---------- Slack ----------
export function getSlackSyncs({ res, url }: ReadRequest) {
  const { enabled, mode } = cfg.team.slack;
  return send(res, 200, pageReply('GET /api/slack/syncs', { enabled, mode, syncs: listChannelSyncs(ROOT, url.searchParams.get('project') ?? undefined), undelivered: listUndelivered(ROOT) }));
}
/** The thread of ?card=, or the card of ?url= (a Slack permalink). */
export function getSlackLink({ res, url }: ReadRequest) {
  const card = url.searchParams.get('card'), link = url.searchParams.get('url');
  if (card) {
    const l = linkForCard(ROOT, card);
    return l ? send(res, 200, { ...l, permalink: slackPermalink(l.slack_channel, l.thread_ts) }) : send(res, 404, { error: 'no slack thread linked to this card' });
  }
  if (!link) return send(res, 400, { error: 'pass ?card=<id> or ?url=<slack-permalink>' });
  const parsed = parseSlackPermalink(link);
  if (!parsed) return send(res, 400, { error: 'invalid Slack permalink' });
  const l = cardForThread(ROOT, parsed.channel, parsed.ts);
  return l ? send(res, 200, l) : send(res, 404, { error: 'no card linked to this Slack permalink' });
}

// ---------- cloud delegates ----------
export function getDelegates({ res, url }: ReadRequest) {
  if (!TEAM_MODE) return send(res, 200, pageReply('GET /api/delegates?card=:id', { enabled: false, providers: [], runs: [] }));
  for (const stale of sweepExpiredDelegateRuns(ROOT)) cleanupDelegateRun(stale, `expired cloud delegate ${stale.id}`);
  const cardId = url.searchParams.get('card') ?? undefined, member = url.searchParams.get('member') ?? undefined;
  return send(res, 200, pageReply('GET /api/delegates?card=:id', { enabled: cfg.team.delegates.enabled, providers: listDelegateProviders(cfg.team), runs: listDelegateRuns(ROOT, { cardId, member }) }));
}
export function getDelegate({ res }: ReadRequest, m: RegExpExecArray) {
  const run = readDelegateRun(ROOT, m[1]);
  return run ? send(res, 200, { run }) : send(res, 404, { error: 'delegate run not found' });
}
