// What the page does on a click, key, form or drag: one listener per event type on the document, bound once by app.js.
import { setStatus, writeTask } from './app-actions.js';
import { noteAnswered } from './app-board.js';
import { isTurn } from './app-cards.js';
import { nodeHas, rebase, resolveConflict, saveRefused } from './app-conflicts.js';
import { concerns, draftOf, era, formChanges, formDirty, holds, inDoubt, resetForms, settle, whileSending } from './app-drafts.js';
import { $, every, focused, must, safeUrl, targetOf, toast } from './app-html.js';
import { enumLabel, t } from './app-lang.js';
import { dismissSummary, tickSeen, toggleDoneTicker, toggleSummary } from './app-notices.js';
import { SHEET_MQ, closePanel, fillDelegate, openPanel, renderPanel, specUnblock } from './app-panel.js';
import { authClick, failure, requestId, write } from './app-session.js';
import { closeDrawer, load, refocus, render, setLang, toggleArchive } from './app-shell.js';
import { D, S, appOf, board } from './app-state.js';
import { store } from './app-storage.js';
import { loadTeamToolData, sendTeamForm, toggleTeamTool } from './app-team.js';
import { showsEdit, showsNote, showsRun } from './write-replies.js';

/** @import { BoardError, Card, ProgressKind } from './board-types.ts' */
/** @import { Draft } from './app-drafts.js' */

/** @param {MouseEvent} e */
async function onClick(e) {
  /** @type {HTMLButtonElement | null} */
  const el = targetOf(e).closest('[data-action],[data-lang]');
  if (!el) return;
  if (el.dataset.lang) { setLang(el.dataset.lang); return; }
  const a = el.dataset.action, id = el.dataset.id ?? '', key = el.dataset.key ?? '';
  if (a === 'auth') { el.disabled = true; try { await authClick(); } finally { el.disabled = false; } return; }
  if (a === 'toggle') {
    e.stopPropagation();
    S.expanded.has(id) ? S.expanded.delete(id) : S.expanded.add(id);
    store('dasks.expanded', JSON.stringify([...S.expanded]));
    render();
  } else if (a === 'tick-more') {
    toggleDoneTicker(); $('#done-ticker [data-action="tick-more"]')?.focus({ preventScroll: true });
  } else if (a === 'tick-ok') {
    tickSeen();
  } else if (a === 'sum-more') {
    toggleSummary(); $('#day-summary [data-action="sum-more"]')?.focus({ preventScroll: true });
  } else if (a === 'sum-ok') {
    dismissSummary();
  } else if (a === 'select') {
    if (el.matches('input')) return;
    e.preventDefault();
    if (S.drawer && el.closest('#home-side')) S.drawer = false; // a card picked in the records drawer: the drawer goes first
    // Focus goes back here on close; a card picked inside the panel (a blocker, a milestone's task) keeps the first one.
    if (!el.closest('#panel')) S.opener = { id };
    openPanel(id); if (S.view === 'goals' || S.view === 'home') render();
  } else if (a === 'conflict-mine' || a === 'conflict-theirs') {
    const f = el.closest('form'); if (f) resolveConflict(f, a === 'conflict-mine');
    renderPanel(); // nothing unsaved left in the panel: draw it fresh
  } else if (a === 'spec-unblock') {
    if (await specUnblock(el)) await load();
  } else if (a === 'qv-full' || a === 'qv-back') {
    // Back to the summary drops unsaved edits, only after the user says so; every other way out of the panel keeps them.
    if (a === 'qv-back' && [...must('#panel').querySelectorAll('form')].some(formDirty)) {
      if (!window.confirm(t('confirm.discard'))) return;
      resetForms('form[data-form]', must('#panel'));
    }
    S.panelMode = a === 'qv-full' ? 'full' : 'quick'; renderPanel();
    $(`#panel [data-action="${a === 'qv-full' ? 'qv-back' : 'qv-full'}"]`)?.focus({ preventScroll: true });
  } else if (a === 'goto') {
    S.selected = id; S.link = null; S.keepSelection = true; S.expanded.add(appOf(id));
    const x = D.task(id); if (x) S.expanded.add(x.milestone);
    location.hash = '#/goals';
  } else if (a === 'select-app') {
    S.selected = id; S.keepSelection = true; S.expanded.add(id); location.hash = '#/goals';
  } else if (a === 'close-panel') closePanel();
  else if (a === 'done') {
    const x = D.shown(id); if (!x) return;
    el.disabled = true;
    // A green line says it went through (the reload drops the card from the list).
    if (await writeTask(x, { status: 'done', if_status: 'review,blocked-on-user', note: t('note.fromToday') }, t('toast.done'))) { noteAnswered(id, 'need.answered.done'); render(); }
  } else if (a === 'approve') {
    const x = D.shown(id); if (!x) return;
    el.disabled = true;
    // The approval names what was approved: the version and the PR the user saw (only while it is still in review).
    const pr = safeUrl(x.pr);
    if (await writeTask(x, { status: 'done', if_status: 'review', note: `${t('note.approved')}${x.approvals !== 'none' ? ` (${enumLabel('appr', x.approvals)})` : ''}${pr ? ` ${pr}` : ''} v${x.version ?? 0}` }, t('toast.approved'))) { noteAnswered(id, 'need.answered.approve'); render(); }
  } else if (a === 'reset') {
    // Retry cap reached: the user resets the attempt count with a one-line reason (the server requires one).
    const x = D.shown(id); if (!x) return;
    const reason = window.prompt(t('prompt.reset'));
    if (!reason || !reason.trim()) return;
    el.disabled = true;
    try { await write(`/api/tasks/${encodeURIComponent(id)}/reset-attempts`, { reason: reason.trim(), expected_version: x.version ?? 0 }, (r) => showsEdit(r, id, x.version, { status: 'todo', note: reason })); toast(t('toast.reset')); }
    catch (err) { toast(failure(err).message, true); }
    await load();
  } else if (a === 'comment') { S.commenting = id; render(); $(`form[data-form="comment"][data-id="${CSS.escape(id)}"] textarea`)?.focus(); }
  else if (a === 'cancel-comment') {
    const card = el.closest('form')?.dataset.id ?? '';
    resetForms(`form[data-form="comment"][data-id="${CSS.escape(card)}"]`);
    if (S.commenting === card) S.commenting = null;
    render();
  }
  else if (a === 'mode') { S.mode = el.dataset.mode ?? 'board'; store('dasks.mode', S.mode); render(); }
  else if (a === 'archive') toggleArchive();
  else if (a === 'more') { S.more.has(key) ? S.more.delete(key) : S.more.add(key); render(); }
  else if (a === 'prog') {
    const same = S.prog?.app === id && S.prog.kind === key;
    S.prog = same ? null : { app: id, kind: /** @type {ProgressKind} */ (key) }; // as progCount wrote it on the button
    render(); refocus(`[data-action="prog"][data-id="${CSS.escape(id)}"][data-key="${CSS.escape(key)}"]`);
  } else if (a === 'fold') {
    S.folders.has(key) ? S.folders.delete(key) : S.folders.add(key);
    render(); refocus(`[data-action="fold"][data-key="${CSS.escape(key)}"]`);
  } else if (a === 'drawer-open') { S.drawer = true; render(); refocus('#home-side [data-action="drawer-close"]'); }
  else if (a === 'drawer-close') closeDrawer();
  else if (a === 'scope-chip') { S.scope = el.dataset.scope ?? 'all'; store('dasks.scope', S.scope); render(); }
  else if (a === 'project-approve') {
    el.disabled = true;
    const expected_version = el.dataset.version ? Number(el.dataset.version) : undefined;
    try { await write(`/api/projects/${encodeURIComponent(id)}/approve`, expected_version ? { expected_version } : {}, (r) => r.ok === true); toast(t('team.approved', { id })); await load(); }
    catch (err) { toast(failure(err).message, true); el.disabled = false; }
  } else if (a === 'project-archive') {
    el.disabled = true;
    const expected_version = el.dataset.version ? Number(el.dataset.version) : undefined;
    try { await write(`/api/projects/${encodeURIComponent(id)}/archive`, expected_version ? { expected_version } : {}, (r) => r.ok === true); toast(t('team.archived_ok', { id })); await load(); }
    catch (err) { toast(failure(err).message, true); el.disabled = false; }
  } else if (a === 'team-tool') {
    await toggleTeamTool(key || null); render();
  } else if (a === 'team-prompt-copy') {
    if (S.teamMintedPrompt && navigator.clipboard) {
      await navigator.clipboard.writeText(S.teamMintedPrompt).catch(() => {});
      toast(t('team.tokens.prompt_copied'));
    }
  } else if (a === 'team-token-copy') {
    if (S.teamMintedToken && navigator.clipboard) {
      await navigator.clipboard.writeText(S.teamMintedToken).catch(() => {});
      toast(t('team.tokens.copied'));
    }
  } else if (a === 'team-token-revoke') {
    el.disabled = true;
    try {
      const r = await write(`/api/team/tokens/${encodeURIComponent(id)}/revoke`, {}, (r) => r.id === id);
      toast(r.disconnected > 0 ? t('team.tokens.disconnected') : t('team.tokens.revoked'));
      await loadTeamToolData('tokens'); render();
    } catch (err) { toast(failure(err).message, true); el.disabled = false; }
  } else if (a === 'team-slack-stop') {
    el.disabled = true;
    try { await write(`/api/slack/syncs/${encodeURIComponent(id)}/stop`, {}, (r) => r.sync.id === id); toast(t('team.slack.stopped')); await loadTeamToolData('slack'); render(); }
    catch (err) { toast(failure(err).message, true); el.disabled = false; }
  } else if (a === 'team-delegate-cancel') {
    el.disabled = true;
    try { const { run } = await write(`/api/delegates/${encodeURIComponent(id)}/cancel`, {}, (r) => r.run.id === id); toast(run.status === 'cancelled' ? t('team.del.cancelled') : t('team.del.ended', { s: run.status })); if (el.dataset.card) fillDelegate(el.dataset.card); await load(); }
    catch (err) { toast(failure(err).message, true); el.disabled = false; }
  } else if (a === 'board-done') { S.boardDone = !S.boardDone; render(); }
  else if (a === 'board-stuck') { S.boardStuck = !S.boardStuck; render(); }
  else if (a === 'link') { S.link = Number(el.dataset.i); S.selected = null; if (!el.closest('#panel')) S.opener = { link: S.link }; render(); }
}
/** Folded <details> sections remember open/closed across live re-renders (toggle does not bubble: listen in capture).
 *  @param {Event} e */
function onToggle(e) {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement)) return;
  // Today: a card's folded context stays open across live reloads.
  if (d.classList.contains('need-more')) { const id = d.dataset.need ?? ''; d.open ? S.needOpen.add(id) : S.needOpen.delete(id); return; }
  if (d.classList.contains('today-proj')) { S.todayProjOpen = d.open; return; }
  // Card panel: an opened "show original" stays open across live redraws of the same card.
  if (d.classList.contains('raw') && d.dataset.raw) { d.open ? S.rawOpen.add(d.dataset.raw) : S.rawOpen.delete(d.dataset.raw); return; }
}
/** The control an input or change event happened on.
 *  @param {Event} e */
const controlOf = (e) => /** @type {HTMLInputElement | HTMLSelectElement} */ (e.target);
/** Board search: re-render on each keystroke, but never mid-composition (a Korean syllable being typed would be lost). The
 *  same holds for a form on the screen: a redraw that came meanwhile happens when the syllable is done.
 *  @param {Event} e */
function onInput(e) {
  const el = controlOf(e);
  if (el.dataset?.action === 'board-q' && !(/** @type {InputEvent} */ (e).isComposing)) { S.q = el.value; render(); }
}
/** @param {Event} e */
function onCompositionStart(e) { if (targetOf(e).closest?.('#main')) S.composing = true; }
/** @param {Event} e */
function onCompositionEnd(e) {
  const el = controlOf(e);
  S.composing = false;
  if (el.dataset?.action === 'board-q') { S.q = el.value; render(); } else if (S.drawLater) render();
}
/** @param {Event} e */
async function onChange(e) {
  const el = controlOf(e);
  if (el.dataset.action === 'scope') { S.scope = el.value; store('dasks.scope', S.scope); render(); }
  else if (el.dataset.action === 'set-status') { const x = D.shown(el.dataset.id); if (x) await setStatus(x, el.value); }
}
/** @param {SubmitEvent} ev */
function onSubmit(ev) {
  ev.preventDefault();
  const f = /** @type {HTMLFormElement} */ (ev.target), draft = draftOf(f), owner = era;
  return whileSending(draft, () => sendForm(f, draft)).catch((e) => { const err = failure(e); if (concerns(err, draft, owner)) toast(err.message, true); });
}
/** The board took a save of `f`: measure later edits against it, let the panel refresh, and say so. Nothing is said once the
 *  edits were discarded or their person left: it would read as if it were about what is there now.
 *  @param {HTMLFormElement} f @param {Draft} draft @param {Record<string, string>} sent @param {number} [version] */
function taken(f, draft, sent, version) {
  if (!holds(f, draft)) return;
  rebase(f, sent, version); draft.sending = false;
  if (f.contains(focused())) focused()?.blur();
  toast(t('saved'));
}
/** A save of `sent` that failed other than by a clear refusal may have landed: the form keeps its fields as unsaved.
 *  @param {HTMLFormElement} f @param {Draft} draft @param {Record<string, string>} sent @param {BoardError} err */
function failed(f, draft, sent, err) {
  if (holds(f, draft) && !err.left && !err.cancelled && !(err.status !== undefined && err.status < 500)) inDoubt(f, sent);
  return err;
}
/** @param {HTMLFormElement} f @param {Draft} draft */
async function sendForm(f, draft) {
  const fd = new FormData(f); const id = f.dataset.id ?? '';
  if (f.dataset.form === 'task') {
    const { changed: sent } = formChanges(f), { status } = sent;
    if (!Object.keys(sent).length) { toast(t('nochange')); return; }
    const expected_version = Number(f.dataset.version || 0);
    // Same rule as the board: done -> todo/doing and cancelled -> anything is a reopen.
    const cur = D.task(id);
    const reopen = cur && status && status !== cur.status && (cur.status === 'cancelled' || (cur.status === 'done' && ['todo', 'doing'].includes(status)));
    const body = { ...sent, expected_version, ...(reopen ? { reopen: true } : {}) };
    let saved;
    try { saved = await write(`/api/tasks/${encodeURIComponent(id)}`, body, (r) => showsEdit(r, id, expected_version, sent)); }
    catch (e) {
      const err = failure(e);
      // A refused move, or a decision this form must not sign, is no conflict: the form stays and the reason is said (onSubmit).
      if (err.status !== 409 || err.rule === 'transition' || err.data?.decision_request) throw failed(f, draft, sent, err);
      await saveRefused(f, draft, err); await load(); return;
    }
    taken(f, draft, sent, saved.version);
    await load();
  } else if (f.dataset.form === 'node') {
    // Only what changed, with what it was: the server refuses (409) if an agent changed one of these fields meanwhile.
    const { base, changed } = formChanges(f);
    if (!Object.keys(changed).length) { toast(t('nochange')); return; }
    const since = board().now;
    const body = { expected: Object.fromEntries(Object.keys(changed).map((k) => [k, base[k]])),
      ...Object.fromEntries(Object.entries(changed).map(([k, v]) => [k, k === 'done_criteria' ? v.split('\n').map((x) => x.trim()).filter(Boolean) : v])) };
    try { await write(`/api/nodes/${encodeURIComponent(id)}`, body, (r) => r.ok === true && nodeHas(id, changed, since)); }
    catch (e) { const err = failure(e); if (err.status === 409) { await saveRefused(f, draft, err); await load(); return; } throw failed(f, draft, changed, err); }
    taken(f, draft, changed);
    await load();
  } else if (f.dataset.form === 'note' || f.dataset.form === 'comment') {
    const note = String(fd.get('note') || '').trim(); if (!note) return;
    const was = D.task(id)?.version;
    await write(`/api/tasks/${encodeURIComponent(id)}`, { note }, (r) => showsNote(r, id, was, note));
    // Sent: the field is empty again, so the panel no longer counts as "being edited" and can refresh, and Today closes the
    // comment. A newer text stays open, with its focus.
    if (settle(draft, fd)) { if (S.commenting === id && f.dataset.form === 'comment') S.commenting = null; focused()?.blur(); }
    toast(t('toast.comment')); await load();
  } else if (f.dataset.form === 'team-propose') {
    await sendTeamForm(f.dataset.form, draft, fd);
    toast(t('team.propose.ok', { id: String(fd.get('id') || '').trim() })); await load();
  } else if (f.dataset.form === 'team-token' || f.dataset.form === 'team-slack-sync') {
    await sendTeamForm(f.dataset.form, draft, fd); render();
  } else if (f.dataset.form === 'team-delegate') {
    const payload = { provider: String(fd.get('provider') || '').trim(), prompt: String(fd.get('prompt') || '').trim(), client_request_id: requestId() };
    const r = await write(`/api/tasks/${encodeURIComponent(id)}/delegate`, payload, (r) => showsRun(r, id, payload));
    settle(draft, fd); // nothing unsaved is left in the panel, so it can refresh
    toast(t('team.del.started', { id: r.run.id })); fillDelegate(id); await load();
  }
}

// drag & drop (desktop); touch uses the per-card status select
/** @type {Card | undefined} */
let dragged; // the card as it was when the drag began
/** The card or the column a drag event happened on.
 *  @param {DragEvent} e @param {'[data-drag]' | '[data-drop]'} sel */
function dragEl(e, sel) {
  const on = targetOf(e);
  /** @type {HTMLElement | null} */
  const el = on.closest ? on.closest(sel) : null; // what is dragged over may be plain text
  return el;
}
/** @param {DragEvent} e */
function onDragStart(e) { const c = dragEl(e, '[data-drag]'), id = c?.dataset.drag; if (!c || !id) return; dragged = D.shown(id); e.dataTransfer?.setData('text/plain', id); c.classList.add('dragging'); }
/** @param {DragEvent} e */
function onDragEnd(e) { targetOf(e).classList?.remove('dragging'); every('[data-drop].drop').forEach((c) => c.classList.remove('drop')); }
/** @param {DragEvent} e */
function onDragOver(e) { const col = dragEl(e, '[data-drop]'); if (!col) return; e.preventDefault(); col.classList.add('drop'); }
/** @param {DragEvent} e */
function onDragLeave(e) { const col = dragEl(e, '[data-drop]'); if (col && !col.contains(/** @type {Node | null} */ (e.relatedTarget))) col.classList.remove('drop'); }
/** @param {DragEvent} e */
async function onDrop(e) {
  const col = dragEl(e, '[data-drop]'), to = col?.dataset.drop; if (!col || !to) return;
  e.preventDefault(); col.classList.remove('drop');
  // A card dropped on the column it is already shown in does nothing: a review PR waiting for the user's OK sits under
  // your turn (isTurn) while its status stays review, so a drop there must not write blocked-on-user (a reject).
  const x = dragged?.id === e.dataTransfer?.getData('text/plain') ? dragged : null;
  if (!x || (isTurn(x) ? 'blocked-on-user' : x.status) === to) return;
  await setStatus(x, to);
}
/** @param {KeyboardEvent} e */
function onKeydown(e) {
  if (document.querySelector('dialog[open]')) return; // the login is modal: its Escape and Tab are not the page's
  const p = must('#panel'); const open = !p.hidden && p.classList.contains('open');
  if (e.key === 'Escape' && open) { closePanel(); return; }
  // Home: Esc closes the records drawer, then the open count list (the card panel above goes first).
  if (e.key === 'Escape' && S.view === 'home' && S.drawer) { closeDrawer(); return; }
  if (e.key === 'Escape' && S.view === 'home' && S.prog) {
    const { app, kind } = S.prog; S.prog = null; render();
    refocus(`[data-action="prog"][data-id="${CSS.escape(app)}"][data-key="${CSS.escape(kind)}"]`); return;
  }
  // The sheet (below 1024px) is modal: Tab cycles inside it.
  if (e.key === 'Tab' && open && SHEET_MQ.matches) {
    /** @type {NodeListOf<HTMLElement>} */
    const all = p.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])');
    const f = [...all].filter((el) => el.offsetParent !== null), at = focused();
    if (!f.length) return;
    const i = at ? f.indexOf(at) : -1;
    if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); } else if (!e.shiftKey && (i < 0 || i === f.length - 1)) { e.preventDefault(); f[0].focus(); }
    return;
  }
  // Cards that are not buttons (role="button") open with Enter or Space too.
  if ((e.key === 'Enter' || e.key === ' ') && targetOf(e).matches?.('[role="button"][data-action="select"]')) {
    e.preventDefault(); targetOf(e).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  }
}

/** Bind every page listener, once. */
export function bindEvents() {
  document.addEventListener('click', onClick);
  document.addEventListener('toggle', onToggle, true);
  document.addEventListener('input', onInput);
  document.addEventListener('compositionstart', onCompositionStart);
  document.addEventListener('compositionend', onCompositionEnd);
  document.addEventListener('change', onChange);
  document.addEventListener('submit', onSubmit);
  document.addEventListener('dragstart', onDragStart);
  document.addEventListener('dragend', onDragEnd);
  document.addEventListener('dragover', onDragOver);
  document.addEventListener('dragleave', onDragLeave);
  document.addEventListener('drop', onDrop);
  document.addEventListener('keydown', onKeydown);
  must('#scrim').addEventListener('click', () => closePanel());
}
