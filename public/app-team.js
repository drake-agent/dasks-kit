// Team mode on the board: the workspace tools (propose, tokens, Slack), collisions, projects waiting for approval.
import { formOf, resetForms, settle } from './app-drafts.js';
import { esc, toast } from './app-html.js';
import { t } from './app-lang.js';
import { AUTH, USER, api, failure, write } from './app-session.js';
import { S, board } from './app-state.js';
import { inOrder } from './kept.js';
import { showsProposal, showsSync, showsToken } from './write-replies.js';

/** @import { Draft } from './app-drafts.js' */

/** Inline Team workspace tool panel (Propose project, Agent tokens, Slack channel sync). */
function teamToolPanelHtml() {
  if (!S.teamTool) return '';
  const closeBtn = `<button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="team-tool" data-key="">${esc(t('team.close'))}</button>`;
  if (S.teamTool === 'propose') {
    return `<section class="card team-tool-panel"><div class="team-tool-head"><h3>${esc(t('team.propose.title'))}</h3>${closeBtn}</div>
      <form class="team-tool-form" data-form="team-propose">
        <div class="grid2">
          <label>${esc(t('team.propose.id'))}<input class="ds-input" name="id" pattern="[a-z][a-z0-9]{0,23}" placeholder="${esc(t('team.propose.id_ph'))}" required></label>
          <label>${esc(t('team.propose.name'))}<input class="ds-input" name="title" placeholder="${esc(t('team.propose.name_ph'))}" required></label>
        </div>
        <label>${esc(t('team.propose.why'))}<input class="ds-input" name="why" required></label>
        <label>${esc(t('team.propose.repo'))}<input class="ds-input" name="repo" type="url" placeholder="${esc(t('team.propose.repo_ph'))}"></label>
        <div class="actions"><button type="submit" class="ds-button" data-variant="primary" data-size="sm">${esc(t('team.propose.submit'))}</button></div>
      </form></section>`;
  }
  if (S.teamTool === 'tokens') {
    if (!AUTH.in) {
      return `<section class="card team-tool-panel"><div class="team-tool-head"><h3>${esc(t('team.tokens.title'))}</h3>${closeBtn}</div><p class="empty">${esc(t('team.tokens.login'))}</p></section>`;
    }
    const promptPreview = S.teamMintedPrompt
      ? `<details class="team-prompt-preview"><summary>${esc(t('team.tokens.prompt_preview'))}</summary><pre>${esc(S.teamMintedPrompt)}</pre></details>` : '';
    const minted = S.teamMintedToken
      ? `<div class="team-token-secret"><span>${esc(t('team.tokens.once'))}</span><code>${esc(S.teamMintedToken)}</code>${S.teamMintedPrompt ? `<button type="button" class="ds-button" data-variant="primary" data-size="sm" data-action="team-prompt-copy">${esc(t('team.tokens.copy_prompt'))}</button>` : ''}<button type="button" class="ds-button" data-variant="secondary" data-size="sm" data-action="team-token-copy">${esc(t('team.tokens.copy'))}</button>${promptPreview}</div>` : '';
    const rows = (S.teamTokens || []).filter((tok) => !tok.revoked_at);
    const list = rows.length ? rows.map((tok) => {
      const liveBadge = tok.listening ? ` <span class="chip tok-live"><span class="tok-dot"></span>${esc(t('team.tokens.listening'))}</span>` : '';
      const scopeChip = tok.project_scope ? ` <span class="chip">${esc(tok.project_scope)}</span>` : '';
      const expText = tok.expires_at ? ` · <span class="muted">${esc(t('team.tokens.exp', { d: String(tok.expires_at).slice(0, 10) }))}</span>` : '';
      const btnLabel = tok.listening ? t('team.tokens.disconnect') : t('team.tokens.revoke');
      return `<div class="team-list-row">
      <div><strong>${esc(tok.display_actor)}</strong> <span class="mono">${esc(tok.id)}</span>${liveBadge}${scopeChip}${expText}${tok.note ? ` · <span class="muted">${esc(tok.note)}</span>` : ''}</div>
      <button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="team-token-revoke" data-id="${esc(tok.id)}">${esc(btnLabel)}</button>
    </div>`;
    }).join('') : `<p class="empty">${esc(t('team.tokens.empty'))}</p>`;
    const agentOpts = ['claude', 'codex', 'grok', 't3'].map((a) => `<option value="${a}">${a}</option>`).join('');
    const activeProjs = (board().projects || []).filter((p) => p.lifecycle !== 'archived');
    const projOpts = `<option value="">${esc(t('team.tokens.project_all'))}</option>${activeProjs.map((p) => `<option value="${esc(p.id)}">${esc(p.title)} (${esc(p.id)})</option>`).join('')}`;
    const ttlOpts = [
      ['604800', t('team.tokens.ttl_7d')],
      ['86400', t('team.tokens.ttl_1d')],
      ['2592000', t('team.tokens.ttl_30d')],
      ['', t('team.tokens.ttl_none')],
    ].map(([v, lbl], i) => `<option value="${v}"${i === 0 ? ' selected' : ''}>${esc(lbl)}</option>`).join('');
    return `<section class="card team-tool-panel"><div class="team-tool-head"><h3>${esc(t('team.tokens.title'))}</h3>${closeBtn}</div>
      ${minted}
      <form class="team-tool-form" data-form="team-token">
        <div class="grid2">
          <label>${esc(t('team.tokens.agent'))}<select class="ds-select" name="agent">${agentOpts}</select></label>
          <label>${esc(t('team.tokens.project'))}<select class="ds-select" name="project_scope">${projOpts}</select></label>
        </div>
        <div class="grid2">
          <label>${esc(t('team.tokens.ttl'))}<select class="ds-select" name="ttl_sec">${ttlOpts}</select></label>
          <label>${esc(t('team.tokens.note'))}<input class="ds-input" name="note" placeholder="${esc(t('team.tokens.note_ph'))}"></label>
        </div>
        <div class="actions"><button type="submit" class="ds-button" data-variant="primary" data-size="sm">${esc(t('team.tokens.mint'))}</button></div>
      </form>${list}</section>`;
  }
  if (S.teamTool === 'slack') {
    const officials = (board().projects || []).filter((p) => p.lifecycle === 'official');
    const cmdBox = S.teamSyncCmd ? `<div class="team-token-secret"><span>${esc(t('team.slack.accept_cmd'))}</span><code>${esc(S.teamSyncCmd)}</code></div>` : '';
    const form = officials.length
      ? `<form class="team-tool-form" data-form="team-slack-sync"><div class="grid2">
          <label>${esc(t('team.slack.project'))}<select class="ds-select" name="project_id">${officials.map((p) => `<option value="${esc(p.id)}">${esc(p.title)} (${esc(p.id)})</option>`).join('')}</select></label>
          <label>${esc(t('team.slack.channel'))}<input class="ds-input" name="slack_channel" placeholder="${esc(t('team.slack.channel_ph'))}" required></label>
        </div><div class="actions"><button type="submit" class="ds-button" data-variant="primary" data-size="sm">${esc(t('team.slack.request'))}</button></div></form>`
      : `<p class="empty">${esc(t('team.slack.need_official'))}</p>`;
    const syncs = S.teamSyncs || [];
    const list = syncs.length ? syncs.map((syn) => `<div class="team-list-row">
      <div><strong>${esc(syn.project_id)}</strong> ↔ <span class="mono">${esc(syn.slack_channel)}</span> <span class="chip">${esc(syn.state)}</span></div>
      ${syn.state !== 'paused' ? `<button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="team-slack-stop" data-id="${esc(syn.id)}">${esc(t('team.slack.stop'))}</button>` : ''}
    </div>`).join('') : `<p class="empty">${esc(t('team.slack.empty'))}</p>`;
    return `<section class="card team-tool-panel"><div class="team-tool-head"><h3>${esc(t('team.slack.title'))}</h3>${closeBtn}</div>${cmdBox}${form}${list}</section>`;
  }
  return '';
}

/** Open tool `kind`, or close it when it is the open one (or none is named). What was typed
 *  into a tool, and what it showed once, goes when it closes.
 *  @param {string | null} kind */
export async function toggleTeamTool(kind) {
  resetForms('.team-tool-form:not([data-form="team-delegate"])');
  S.teamTool = S.teamTool === kind ? null : kind;
  if (S.teamTool !== 'tokens') { S.teamMintedToken = ''; S.teamMintedPrompt = ''; }
  if (S.teamTool !== 'slack') S.teamSyncCmd = '';
  const err = S.teamTool ? await loadTeamToolData(S.teamTool) : null;
  if (err) toast(err.message, true);
}
/** Forget what the tools hold of the person who used them. */
export function forgetTeamTools() { Object.assign(S, { teamTokens: [], teamSyncs: [], teamMintedToken: '', teamMintedPrompt: '', teamSyncCmd: '' }); }
/** @param {FormData} fd @param {string} name */
const said = (fd, name) => String(fd.get(name) || '').trim();
/** Send a team tool's form (its kind, its draft, its FormData). The outcome shows in that form's tool on the next draw, and
 *  nowhere when the form was closed meanwhile.
 *  @param {string} kind @param {Draft} draft @param {FormData} fd */
export async function sendTeamForm(kind, draft, fd) {
  if (kind === 'team-propose') {
    const sent = { id: said(fd, 'id'), title: said(fd, 'title'), why: said(fd, 'why'), repo: said(fd, 'repo') || undefined };
    await write('/api/projects', sent, (x) => showsProposal(x.project, sent));
    if (settle(draft, fd)) S.teamTool = null;
    return;
  }
  if (kind === 'team-token') {
    const agent = said(fd, 'agent') || 'claude', scope = said(fd, 'project_scope'), ttl = said(fd, 'ttl_sec');
    const r = await write('/api/team/tokens', { agent, note: said(fd, 'note'), ...(scope ? { project_scope: scope } : {}), ...(ttl ? { ttl_sec: Number(ttl) } : {}) }, (x) => showsToken(x.record, { agent, project_scope: scope }));
    if (!formOf(draft)) return;
    settle(draft, fd);
    S.teamMintedToken = r.token; S.teamMintedPrompt = r.connect_prompt;
    await loadTeamToolData('tokens');
    return;
  }
  const sent = { project_id: said(fd, 'project_id'), slack_channel: said(fd, 'slack_channel') };
  const r = await write('/api/slack/syncs', sent, (x) => showsSync(x.sync, sent));
  if (!formOf(draft)) return;
  settle(draft, fd);
  S.teamSyncCmd = r.accept_command;
  await loadTeamToolData('slack');
}

const turn = inOrder(); // a list is asked for by its tool, a clock tick and every change to it
/** Read a tool's list, for the person who asked: an answer that comes after they left is dropped. A read that fails keeps the
 *  last list, and is returned.
 *  @param {string} kind */
export async function loadTeamToolData(kind) {
  const who = USER, mine = turn(kind);
  try {
    if (kind === 'tokens' && AUTH.in) { const { tokens } = await api('/api/team/tokens'); if (who === USER && mine()) S.teamTokens = tokens; }
    else if (kind === 'slack') { const { syncs } = await api('/api/slack/syncs'); if (who === USER && mine()) S.teamSyncs = syncs; }
    return null;
  } catch (e) { return failure(e); }
}

/** Live team collision radar banner, workspace tools bar, and proposed projects awaiting Owner approval. */
export function teamBannersHtml() {
  if (!S.data?.team_mode) return '';
  const out = [];
  /** @param {string} k @param {string} label */
  const toolBtn = (k, label) => `<button type="button" class="ds-button" data-variant="${S.teamTool === k ? 'primary' : 'secondary'}" data-size="sm" data-action="team-tool" data-key="${k}">${esc(label)}</button>`;
  out.push(`<div class="team-toolbar">${toolBtn('propose', t('team.tools.propose'))}${toolBtn('tokens', t('team.tools.tokens'))}${toolBtn('slack', t('team.tools.slack'))}</div>`);
  if (S.teamTool) out.push(teamToolPanelHtml());
  const cols = S.data.collisions || [];
  if (cols.length) {
    out.push(`<div class="ds-banner team-collision-banner" data-tone="warning"><div class="ds-banner-body">${cols.map((c) => `<div>${esc(t('team.collision', { a: c.a.display_actor, ac: c.a.id, b: c.b.display_actor, bc: c.b.id }))}</div>`).join('')}</div></div>`);
  }
  const proposed = (S.data.projects || []).filter((p) => p.lifecycle === 'proposed');
  if (proposed.length && (!AUTH.in || AUTH.role === 'owner')) {
    out.push(`<section class="team-proposed-box"><h2>${esc(t('team.pending_projects'))} <span class="n">${proposed.length}</span></h2><div class="team-proposed-list">${proposed.map((p) => `
      <div class="card team-proposed-row">
        <div><strong>${esc(p.title)}</strong> <span class="chip proj-badge-proposed">${esc(t('team.proposed'))}</span><div class="sub">${esc(t('team.proposed_by', { who: p.proposed_by }))}${p.why ? ` · ${esc(p.why)}` : ''}</div></div>
        <div class="actions"><button type="button" class="ds-button" data-variant="primary" data-size="sm" data-action="project-approve" data-id="${esc(p.id)}" data-version="${esc(p.version ?? 1)}">${esc(t('team.approve'))}</button><button type="button" class="ds-button" data-variant="ghost" data-size="sm" data-action="project-archive" data-id="${esc(p.id)}" data-version="${esc(p.version ?? 1)}">${esc(t('team.archive'))}</button></div>
      </div>`).join('')}</div></section>`);
  }
  return out.join('');
}
