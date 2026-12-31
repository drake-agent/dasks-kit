// Reads of what the human is asked and has decided: the open asks, the signed decisions, the team's approvals, the merge OK.
import { readLedger } from '../lib/decisions.ts';
import { decisionsToday } from '../lib/outcome.ts';
import { verifyApprovalsLedger } from '../lib/team-approvals.ts';
import { readTask } from '../lib/task-fields.ts';
import { mergeOkRead } from './decisions.ts';
import { send } from './http.ts';
import { asksDoc, asksMarkdown, boardDecision } from './open-asks.ts';
import { type ReadRequest } from './read-request.ts';
import { APPROVALS_LEDGER, approvalsHead, humanSecrets, LEDGER, ROOT, TEAM_MODE } from './runtime.ts';
import { cardIdOf } from './access.ts';

export const getAsks = ({ res }: ReadRequest) => send(res, 200, asksDoc());
export const getAsksText = ({ res }: ReadRequest) => send(res, 200, asksMarkdown(asksDoc()), 'text/markdown; charset=utf-8');

/** The approve/reject question a card asks right now, read from disk. */
export function getDecisionRequest({ res }: ReadRequest, m: RegExpExecArray) {
  const id = cardIdOf(m[1]), want = boardDecision(readTask(ROOT, id), true);
  return want ? send(res, 200, want) : send(res, 409, { error: `${id} is not asking for a decision` });
}
export function getDecisions({ res, url }: ReadRequest) {
  const card = url.searchParams.get('card');
  return send(res, 200, readLedger(LEDGER).filter((e) => !card || e.card === card));
}
export const getDecisionsToday = ({ res }: ReadRequest) => send(res, 200, decisionsToday(ROOT));
export const getMergeOk = ({ res, url }: ReadRequest) => mergeOkRead(res, url);

export function getApprovals({ res, url }: ReadRequest) {
  if (!TEAM_MODE) return send(res, 200, { entries: [] });
  const key = humanSecrets()?.ledgerKey;
  if (!key) return send(res, 503, { error: 'approvals ledger unavailable' });
  const target = url.searchParams.get('target_id'), all = verifyApprovalsLedger(APPROVALS_LEDGER, key, approvalsHead());
  return send(res, 200, { entries: target ? all.filter((e) => e.target_id === target) : all });
}
