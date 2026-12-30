// The board's GET routes: the page's files first, then the token scope check, then one ordered table, path → handler.
import http from 'node:http';
import path from 'node:path';
import { alarmRead } from '../lib/alarm-routes.ts';
import { DS_FILE_RE, MIME, sendFile, STATIC } from '../lib/server-static.ts';
import { projectIds } from '../lib/views.ts';
import { getSession, getTeamTokens, getWhoami, scopeRefusal } from './access-reads.ts';
import {
  getBoard, getCollisions, getDeadClaims, getDigest, getIntake, getLinks, getReady, getStart, getStatus, getStuck, getTasks, getVersions,
} from './board-reads.ts';
import { getCard, getEvidence, getItems, getLive, getMessages, getParticipants, getReviewRuns, getSpec } from './card-reads.ts';
import { getApprovals, getAsks, getAsksText, getDecisionRequest, getDecisions, getDecisionsToday, getMergeOk } from './decision-reads.ts';
import { SECURITY_HEADERS, send } from './http.ts';
import { openEvents, waitForBoard, waitForMessages } from './live-reads.ts';
import { getIdeas, getIdeaSummaries, getLessons, getLessonSummaries, getMilestones, getProjects, getView, getViews } from './project-reads.ts';
import { type ReadHandler, type ReadRequest } from './read-request.ts';
import { board, PUBLIC } from './runtime.ts';
import {
  getApiIndex, getBackup, getCaptain, getCaptainChat, getDelegate, getDelegates, getFleet, getHealth, getJobOutcomes, getLeases,
  getReviewTriage, getRunnerConfig, getSlackLink, getSlackSyncs, getSummary,
} from './service-reads.ts';
import { alarmCtx } from './services.ts';
import { REVIEW_RUNS_PATH, SPEC_PATH } from './task-writes.ts';

/** The first row whose path matches answers. */
const ROUTES: ReadonlyArray<readonly [RegExp, ReadHandler]> = [
  [/^\/api\/?$/, getApiIndex],
  [/^\/api\/health$/, getHealth],
  [/^\/api\/whoami$/, getWhoami],
  [/^\/api\/session$/, getSession],
  [/^\/api\/team\/tokens$/, getTeamTokens],

  [/^\/api\/board$/, getBoard],
  [/^\/api\/events$/, openEvents],
  [/^\/api\/wait$/, waitForBoard],
  [/^\/api\/start$/, getStart],
  [/^\/api\/ready$/, getReady],
  [/^\/api\/stuck$/, getStuck],
  [/^\/api\/status(\/.*)?$/, getStatus],
  [/^\/api\/versions$/, getVersions],
  [/^\/api\/intake$/, getIntake],
  [/^\/api\/digest$/, getDigest],
  [/^\/api\/links$/, getLinks],
  [/^\/api\/collisions$/, getCollisions],
  [/^\/api\/claims\/dead$/, getDeadClaims],

  [/^\/api\/tasks$/, getTasks],
  [/^\/api\/tasks\/([^/]+)$/, getCard],
  [/^\/api\/tasks\/([^/]+)\/messages$/, getMessages],
  [/^\/api\/tasks\/([^/]+)\/messages\/wait$/, waitForMessages],
  [/^\/api\/tasks\/([^/]+)\/participants$/, getParticipants],
  [SPEC_PATH, getSpec],
  [/^\/api\/tasks\/([^/]+)\/live$/, getLive],
  [REVIEW_RUNS_PATH, getReviewRuns],
  [/^\/api\/tasks\/([^/]+)\/evidence$/, getEvidence],
  [/^\/api\/tasks\/([^/]+)\/items$/, getItems],
  [/^\/api\/jobs\/([^/]+)\/outcomes$/, getJobOutcomes],

  [/^\/api\/asks$/, getAsks],
  [/^\/asks\.md$/, getAsksText],
  [/^\/api\/decisions$/, getDecisions],
  [/^\/api\/decisions\/today$/, getDecisionsToday],
  [/^\/api\/decisions\/request\/([^/]+)$/, getDecisionRequest],
  [/^\/api\/merge-ok$/, getMergeOk],
  [/^\/api\/approvals$/, getApprovals],

  [/^\/api\/projects$/, getProjects],
  [/^\/api\/milestones$/, getMilestones],
  [/^\/api\/views$/, getViews],
  [/^\/api\/views\/([^/]+)$/, getView],
  [/^\/api\/ideas$/, getIdeaSummaries],
  [/^\/api\/ideas\/([^/]+)$/, getIdeas],
  [/^\/api\/lessons$/, getLessonSummaries],
  [/^\/api\/lessons\/([^/]+)$/, getLessons],

  [/^\/api\/fleet$/, getFleet],
  [/^\/api\/runner-config$/, getRunnerConfig],
  [/^\/api\/leases$/, getLeases],
  [/^\/api\/backup$/, getBackup],
  [/^\/api\/summary$/, getSummary],
  [/^\/api\/review-triage$/, getReviewTriage],
  [/^\/api\/captain$/, getCaptain],
  [/^\/api\/captain\/chat$/, getCaptainChat],
  [/^\/api\/slack\/syncs$/, getSlackSyncs],
  [/^\/api\/slack\/link$/, getSlackLink],
  [/^\/api\/delegates$/, getDelegates],
  [/^\/api\/delegates\/(del_[0-9a-f]{12})$/, getDelegate],
];

/** The page and its files. False: not one of them. */
function servePage({ req, res, url }: ReadRequest): boolean {
  const p = url.pathname;
  const file = (name: string, cache: string) => {
    sendFile(req, res, path.join(PUBLIC, name), MIME[name.split('.').pop()!] || 'application/octet-stream', cache, SECURITY_HEADERS, () => send(res, 404, { error: 'not found' }));
    return true;
  };
  if (STATIC[p]) return file(STATIC[p], 'no-cache');
  const ds = DS_FILE_RE.exec(p);
  // Fonts never change under the same name (a font file changes only with a new kit version): a day.
  if (ds && !ds[1].includes('..')) return file(`ds/${ds[1]}`, p.endsWith('.woff2') ? 'public, max-age=86400' : 'no-cache');
  const project = /^\/p\/([a-z0-9-]{1,24})\/?$/.exec(p)?.[1];
  if (!project) return false;
  const projects = projectIds(board);
  if (projects.includes(project)) return file('index.html', 'no-cache');
  send(res, 404, `no project "${project}" — try ${projects.map((a) => `/p/${a}`).join(' ')}\n`, 'text/plain; charset=utf-8');
  return true;
}

export async function readRoutes(req: http.IncomingMessage, res: http.ServerResponse, url: URL, member: string | null) {
  const read: ReadRequest = { req, res, url, member };
  if (servePage(read)) return;
  const refused = scopeRefusal(req, url);
  if (refused) return send(res, refused.status, refused.body);
  for (const [route, handler] of ROUTES) {
    const m = route.exec(url.pathname);
    if (m) return handler(read, m);
  }
  // Card alarms match their own paths (src/lib/alarm-routes.ts); no row above takes one of them.
  const alarm = alarmRead(url.pathname, url.searchParams, alarmCtx);
  if (alarm) return send(res, alarm.status, alarm.body);
  return send(res, 404, { error: 'not found' });
}
