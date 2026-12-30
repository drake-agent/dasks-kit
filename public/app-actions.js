// Changes to a card from the board screens, each guarded by the version on screen.
import { era } from './app-drafts.js';
import { toast } from './app-html.js';
import { stLabel, t } from './app-lang.js';
import { write } from './app-session.js';
import { load, render } from './app-shell.js';
import { D } from './app-state.js';

/** Every write from this page names the version the user was looking at: if the card changed meanwhile (a new PR, a
 *  status move), the server answers 409 and nothing lands. Then say so and show the fresh card. */
export async function writeTask(id, body, okMsg) {
  const x = D.task(id), owner = era;
  const guarded = { ...body, ...(x ? { expected_version: x.version ?? 0 } : {}) };
  try {
    // A card that asks the user (review, blocked-on-user) moves on only with a signed decision.
    // A card waiting on a user decision (user_ask) is answered in /asks; a hand move needs no approve/reject receipt.
    if (x && !x.user_ask && body.status && body.status !== x.status && ASKING.includes(x.status)) await decideFirst(x, body.status === 'done' ? 'approve' : 'reject');
    await write(`/api/tasks/${encodeURIComponent(id)}`, guarded, (r) => r.id === id, owner);
  // A refused move (state rule) says why; only a version conflict means someone else changed the card.
  } catch (e) { toast(e.status === 409 && e.rule !== 'transition' ? t('toast.changed') : e.message, true); await load(); return false; }
  toast(okMsg);
  // The write landed: a failed refresh after it must not hide that (the next live event or tick reloads).
  try { await load(); } catch (e) { toast(e.message, true); }
  return true;
}
const ASKING = ['review', 'blocked-on-user'];
/** Record the decision for exactly the question this screen shows (the card's decision_request from the last board
 *  load, never one fetched now): if the card asks something else by now, the server answers 409 and nothing is signed.
 *  An earlier identical answer counts. */
export async function decideFirst(x, choice) {
  const want = x.decision_request;
  if (!want || want.card !== x.id || want.revision !== (x.version ?? 0)) throw Object.assign(new Error(t('toast.changed')), { status: 409 });
  try { await write('/api/decisions', { card: want.card, revision: want.revision, scope: want.scope, choice }, (r) => r.card === want.card && r.choice === choice); }
  catch (e) { if (!(e.status === 409 && e.data && e.data.decision && e.data.decision.choice === choice && e.data.decision.scope_hash === want.scope_hash)) throw e; }
}
export async function setStatus(id, status) {
  const x = D.task(id);
  if (!x || x.status === status) return;
  const body = { status };
  // Moving a done card back to todo/doing, or a cancelled card anywhere, is a reopen; the server refuses it without the flag.
  if (x.status === 'cancelled' || (x.status === 'done' && ['todo', 'doing'].includes(status))) body.reopen = true;
  if (status === 'blocked-on-user' && !x.needs_user) {
    const need = window.prompt(t('prompt.need'));
    if (!need) { render(); return; }
    body.needs_user = need;
  }
  await writeTask(id, body, t('toast.moved', { s: stLabel(status) }));
}
