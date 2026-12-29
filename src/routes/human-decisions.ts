// A card's human decisions for the handoff view (src/lib/card-handoff.ts), only from ledgers that verify:
//   approvals  personal mode: the approve/reject ledger; team mode: the team approvals ledger
//   asks       the card's answered asks, each checked against its signed entry in the asks ledger: same card, choice and
//              entry id, and signed over this ask's own text; who and when are then the entry's, not the file's
// A ledger that is there but does not verify, that is gone while its head or (personal mode)
// the git witness remains, or whose key is missing makes the
// state `unverified`: its entries are left out and the reader is told, never shown as approvals. Read only.
import path from 'node:path';
import { type Decision, entryId, verifyLedger } from '../lib/decisions.ts';
import { readHead } from '../lib/ledger-head.ts';
import * as boardFiles from '../lib/board-files.ts';
import { asksLedgerPath } from '../lib/asks.ts';
import { secretsDir } from '../lib/auth.ts';
import { approvalEntryId, type TeamApproval, verifyApprovalsLedger } from '../lib/team-approvals.ts';
import { askDecision, type AskFacts, type DecisionRef, type HumanDecisions, readCardFacts } from '../lib/card-handoff.ts';
import { askText } from '../../public/user-ask.js';
import { APPROVALS_LEDGER, approvalsHead, humanSecrets, LEDGER, ledgerHead, ROOT, statKey, TEAM_MODE, verifiedLedger } from './runtime.ts';

const ASKS_LEDGER = asksLedgerPath(ROOT);
const asksHead = () => path.join(secretsDir(), 'asks.head');

/** Verified entries per ledger file, kept while neither the file nor its head changes: a card read must not check every
 *  signature again. */
const cache = new Map<string, { key: string; entries: unknown[] | null }>();
/** The ledger's entries, [] when nothing was ever decided (the key is not touched then), null when it does not verify. */
function verified<T>(file: string, head: string, read: (key: Buffer) => T[] | null): T[] | null {
  const at = statKey(file), headAt = statKey(head);
  if (at === 'none') return headAt === 'none' ? [] : null;
  const key = `${at}|${headAt}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.entries as T[] | null;
  const secret = humanSecrets()?.ledgerKey;
  if (!secret) return null; // not kept: the key may load on the next try
  let entries: T[] | null = null;
  try { entries = read(secret); } catch { /* a broken ledger */ }
  cache.set(file, { key, entries });
  return entries;
}

/** Chain, signatures and head; the git witness covers the approve/reject ledger only. */
function signedAsks(key: Buffer): Decision[] | null {
  const text = boardFiles.readFileSync(ASKS_LEDGER, 'utf8');
  return verifyLedger(text, key, readHead(asksHead())).ok ? text.split('\n').filter(Boolean).map((l) => JSON.parse(l)) : null;
}

function approvals(card: string): DecisionRef[] | null {
  if (TEAM_MODE) {
    const all = verified<TeamApproval>(APPROVALS_LEDGER, approvalsHead(), (key) => verifyApprovalsLedger(APPROVALS_LEDGER, key, approvalsHead()));
    return all && all.filter((e) => e.target_id === card && e.target_type.startsWith('card_')).map((e) => ({
      id: approvalEntryId(e), source: e.target_type === 'card_ask' ? 'ask' : 'approval', choice: e.choice, who: e.who, at: e.at, revision: e.revision, verified: true, scope: e.scope,
    }));
  }
  const all = statKey(LEDGER) === 'none' && statKey(ledgerHead()) !== 'none' ? null : verifiedLedger();
  return all && all.filter((e) => e.card === card).map((e) => ({ id: entryId(e), source: 'approval', choice: e.choice, who: e.who, at: e.at, revision: e.revision, verified: true, scope: e.scope }));
}

/** Was this text signed for this very ask? Its id, kind and every shown line stand in the scope (askScope) as whole
 *  lines, so an answer to one ask never vouches for another. An ask too broken to render matches nothing. */
function signedFor(scope: string, a: AskFacts): boolean {
  let shown: string;
  try { shown = askText(a); } catch { return false; }
  return [`ask: ${a.id}\nkind: ${a.kind}`, shown].every((part) => `\n${scope}\n`.includes(`\n${part}\n`));
}

export function humanDecisions(card: string): HumanDecisions {
  const answered = readCardFacts(ROOT, card).answeredAsks;
  const signed = answered.length ? verified<Decision>(ASKS_LEDGER, asksHead(), signedAsks) : [];
  const asks = answered.map((a): DecisionRef => {
    const e = signed?.find((x) => x.card === card && x.choice === a.answer!.choice && entryId(x) === a.answer!.entry && signedFor(x.scope, a));
    return { ...askDecision(a), ...(e ? { who: e.who, at: e.at, revision: e.revision, verified: true, scope: e.scope } : {}) };
  });
  // Team mode signs an ask's answer in the approvals ledger too, over the same text: the same answer counts once.
  const signedOff = approvals(card);
  const own = (signedOff ?? []).filter((d) => d.source !== 'ask' || !asks.some((k) => k.verified && k.scope === d.scope && k.choice === d.choice && k.who === d.who));
  const time = (d: DecisionRef) => Date.parse(d.at) || 0;
  return { state: signedOff && signed ? 'verified' : 'unverified', entries: [...own, ...asks].sort((a, b) => time(a) - time(b)) };
}
