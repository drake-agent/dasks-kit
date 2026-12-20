'use strict';

// ---------- Home: your turn, goals, running ----------
/** Your turn = blocked-on-user, plus review cards with a non-draft open PR explicitly waiting on the user's OK.
 *  Agent-only review (no user ask / no open PR / draft PR) must not count. */
const waitsOnUser = (x) => typeof x.needs_user === 'string' && x.needs_user.trim().length > 0;
const hasOpenUserPr = (x) => {
  const pr = typeof x.pr === 'string' ? x.pr.trim() : '';
  if (!/^https?:\/\//i.test(pr)) return false;
  const blob = `${pr} ${x.pr_summary || ''}`;
  if (/\b\[draft\]|\bdraft\s+pr\b/i.test(blob)) return false;
  return true;
};
const isTurn = (x) => (x.status === 'blocked-on-user'
  || (x.status === 'review' && hasOpenUserPr(x) && waitsOnUser(x)))
  && !(typeof S !== 'undefined' && S.data && S.data.team_mode && AUTH.in && AUTH.member && AUTH.member !== 'user' && x.owner && x.owner !== AUTH.member && x.next_owner !== AUTH.member);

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
    const activeProjs = (S.data.projects || []).filter((p) => p.lifecycle !== 'archived');
    const projOpts = `<option value="">${esc(t('team.tokens.project_all'))}</option>${activeProjs.map((p) => `<option value="${esc(p.id)}">${esc(p.title)} (${esc(p.id)})</option>`).join('')}`;
    const ttlOpts = [
      ['604800', t('team.tokens.ttl_7d'), true],
      ['86400', t('team.tokens.ttl_1d'), false],
      ['2592000', t('team.tokens.ttl_30d'), false],
      ['', t('team.tokens.ttl_none'), false],
    ].map(([v, lbl, sel]) => `<option value="${v}"${sel ? ' selected' : ''}>${esc(lbl)}</option>`).join('');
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
    const officials = (S.data.projects || []).filter((p) => p.lifecycle === 'official');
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

async function loadTeamToolData(kind) {
  if (kind === 'tokens' && AUTH.in) {
    try { const r = await api('/api/team/tokens'); S.teamTokens = r.tokens || []; } catch { S.teamTokens = []; }
  } else if (kind === 'slack') {
    try { const r = await api('/api/slack/syncs'); S.teamSyncs = r.syncs || []; } catch { S.teamSyncs = []; }
  }
}

/** Live team collision radar banner, workspace tools bar, and proposed projects awaiting Owner approval. */
function teamBannersHtml() {
  if (!S.data?.team_mode) return '';
  const out = [];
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
/** What the user does with a turn: decide (an open ask, or a choice), approve (a PR or a yes), run (do it yourself).
 *  The words are matched in the card's own text, which may be Korean or English. */
const askKind = (s) => (/승인|허락|허용|확인\s*받|\bapprov|\bOK\b|\ballow\b/i.test(s) ? 'approve'
  : /`[^`]+`|실행하|실행해|터미널|명령|보내|보낸다|요청하|복사해|붙여|설치하세요|\brun\b|\bssh\b|\bbash\b/i.test(s) ? 'run' : 'decide');
const turnKind = (x) => (x.user_ask ? 'decide' : x.status === 'review' ? 'approve' : askKind(String(x.needs_user ?? '')));
const TURN_KINDS = ['decide', 'approve', 'run'];
/** "Decide 2 · Approve 6 · Do it yourself 17" for a set of your-turn cards (kinds with none left out). */
const turnParts = (cards) => TURN_KINDS.map((k) => [k, cards.filter((x) => turnKind(x) === k).length]).filter(([, n]) => n).map(([k, n]) => `${t(`turn.${k}`)} ${n}`);
/** The same split as HTML: each "kind n" stays on one line, so a phone never wraps the number away from its kind. */
const turnSplitHtml = (cards) => turnParts(cards).map((p) => `<span class="nw">${esc(p)}</span>`).join(' · ');
/** Your-turn order: p0 first, then the oldest (longest untouched) first. */
const waitFrom = (x) => { const v = Date.parse(x.updated); return Number.isNaN(v) ? Infinity : v; }; // no date: last in its group
function byTurn(a, b) {
  return (a.priority === 'p0' ? 0 : 1) - (b.priority === 'p0' ? 0 : 1)
    || waitFrom(a) - waitFrom(b) || a.id.localeCompare(b.id);
}
const TURN_TOP = 5;
const turnOf = (tasks) => tasks.filter(isTurn).sort(byTurn);

/** A doing card with no start, claim or heartbeat for this long is shown as "stalled?". */
const STALE_MS = 24 * 3600_000;
/** doingAt: the newest of start, claim and claim heartbeat (else the last update). isRunnerCard: the card runner
 *  (`runner@<machine>`) holds the claim; the board gives its cards back when its heartbeat stops. */
const isStale = (x) => x.status === 'doing' && !isRunnerCard(x) && Date.now() - Date.parse(doingAt(x)) > STALE_MS, doingAt = (x) => [x.started_at, x.claimed_at, x.claim_seen].filter((at) => Number.isFinite(Date.parse(at))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || x.updated, isRunnerCard = (x) => /^runner@/.test(x.claimed_by || '');
/** How long a doing card has been doing: from started_at (else its claim, else its last update). */
const doingFor = (x) => ago(x.started_at || x.claimed_at || x.updated);
const runningOrder = (a, b) => (isStale(a) ? 1 : 0) - (isStale(b) ? 1 : 0)
  || (Date.parse(doingAt(a)) || 0) - (Date.parse(doingAt(b)) || 0);

/** "+N more" / "less" under a long list; `key` names the list so each one remembers its own state. */
function moreBtn(key, hidden) {
  if (hidden <= 0 && !S.more.has(key)) return '';
  const open = S.more.has(key);
  return `<button type="button" class="more-link more-btn" data-action="more" data-key="${esc(key)}" aria-expanded="${open}">${esc(open ? t('more.less') : t('more.n', { n: hidden }))}</button>`;
}
const limited = (items, key, top) => (S.more.has(key) ? items : items.slice(0, top));

/** One your-turn row: priority, title, project · what is asked · how long ago. `select` opens the card (board views only). */
function turnRow(x, select) {
  const ask = readable(firstLine(turnAsk(x) || (x.status === 'review' ? t('review.ready') : '')));
  // One row anatomy for a your-turn item on every screen: the kind (decide · approve · run) as the amber tag, the title,
  // then one quiet line (project · question · wait).
  const sub = `<span class="turn-tag">${esc(t(`turn.${turnKind(x)}`))}</span> ${esc(appName(x.goal))}${ask ? ` · ${esc(ask)}` : ''} · ${esc(ago(x.updated))}`;
  const inner = `<span class="ds-row-main"><span class="ds-row-title">${esc(tt(x))}${newMark(x)}</span><span class="ds-row-sub">${sub}</span></span>`;
  return select ? `<button type="button" class="ds-row" data-action="select" data-id="${esc(x.id)}" aria-selected="${S.selected === x.id}">${inner}<span class="ds-row-trailing ico ico-right" aria-hidden="true"></span></button>`
    : `<div class="ds-row">${inner}</div>`;
}
function turnList(items, key, select, top = TURN_TOP) {
  if (!items.length) return `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('today.noneeds'))}</p></div>`;
  return `<div class="ds-list turn">${limited(items, key, top).map((x) => turnRow(x, select)).join('')}</div>${moreBtn(key, items.length - top)}`;
}

/** Running cards as mission cards: project initial, title, how long; stale ones dimmed with "stalled?". */
function missionCard(x, select) {
  const stale = isStale(x);
  const who = x.claimed_by ? actorLabel(x.claimed_by) : (x.lane === 'none' ? x.owner : enumLabel('lane', x.lane));
  const status = isRunnerCard(x) ? `<span class="ds-mission-status" data-state="running">${esc(t('runner.running'))}</span>` : stale ? `<span class="ds-mission-status" data-state="attention">${esc(t('stalled'))}</span>` : `<span class="ds-mission-status" data-state="running">${esc(t('doing.for', { t: doingFor(x) }))}</span>`;
  const head = `<span class="ds-agent-icon" aria-hidden="true">${esc(appName(x.goal).slice(0, 1))}</span><span class="mtitle">${esc(tt(x))}${newMark(x)}</span>${status}`;
  const sub = `<span class="msub">${esc(appName(x.goal))} · ${esc(who)}${stale ? ` · ${esc(t('stalled.since', { t: ago(doingAt(x)) }))}` : ''}</span>`;
  const attrs = `class="ds-mission${stale ? ' stale' : ''}"${stale ? ' data-stale="true"' : ''}`;
  return select ? `<button type="button" ${attrs} data-action="select" data-id="${esc(x.id)}"><span class="ds-mission-head">${head}</span>${sub}</button>`
    : `<div ${attrs}><div class="ds-mission-head">${head}</div>${sub}</div>`;
}
function missionList(items, key, select, top = 5) {
  if (!items.length) return `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('today.norun'))}</p></div>`;
  return `<div class="ds-stack" data-gap="2">${limited(items, key, top).map((x) => missionCard(x, select)).join('')}</div>${moreBtn(key, items.length - top)}`;
}

/** Late milestones of a goal (due passed, not done), from the roll-up. */
const lateOf = (gid) => (D.roll(gid)?.milestones || []).filter((m) => m.late).length;

function goalCard(app) {
  const g = D.goal(app); if (!g) return '';
  const tasks = appTasks(app);
  const turn = tasks.filter(isTurn).length, run = runningOf(tasks).length, late = lateOf(app);
  const line = tagOf(g);
  // Current milestone = the first one not done; last merge = the newest done card of this goal that has a PR.
  const cur = g.milestones.find((m) => msState(m, D.roll(m.id) || { pct: 0 }) !== 'done');
  const curPct = cur ? clamp((D.roll(cur.id) || { pct: 0 }).pct) : 0;
  const merged = S.data.tasks.filter((x) => x.goal === app && x.status === 'done' && x.pr).sort((a, b) => (Date.parse(b.updated) || 0) - (Date.parse(a.updated) || 0))[0];
  return `<a class="ds-card goal-card" href="/p/${esc(app)}">
    <span class="goal-top"><span class="goal-name">${esc(appName(app))}</span>${ring(D.roll(app)?.pct ?? 0)}</span>
    ${line ? `<span class="goal-line">${esc(line)}</span>` : ''}
    ${cur ? `<span class="goal-ms">${esc(tt(cur))} · ${curPct}%</span>` : ''}${merged ? `<span class="goal-merge">${esc(t('home.lastmerge', { t: ago(merged.updated) }))}</span>` : ''}
    <span class="counts">${turn ? `<span class="ds-badge" data-tone="warning">${esc(t('home.turn.n', { n: turn }))}</span>` : ''}${run ? `<span class="ds-badge">${esc(t('home.doing.n', { n: run }))}</span>` : ''}${late ? `<span class="ds-badge" data-tone="danger">${esc(t('home.late.n', { n: late }))}</span>` : ''}${!turn && !run && !late ? `<span class="ds-badge" data-variant="outline">${esc(t('p.clear'))}</span>` : ''}</span>
  </a>`;
}
// ---------- Home: project progress rows and the records drawer ----------
// Every number is the length of the id list it opens: progressRow returns the lists, the row draws their lengths and
// the open list draws those same ids, so a count and its list cannot disagree.
const PROG_KINDS = ['turn', 'doing', 'stalled'];
const STALL_REASONS = new Set(['doing-stale', 'review-stale']);
/** One pass over the board: open cards per goal, cards by id, stuck items by id. */
function progIndex() {
  const byGoal = new Map(), byId = new Map();
  for (const x of S.data.tasks) { byId.set(x.id, x); if (x.status === 'cancelled') continue; if (!byGoal.has(x.goal)) byGoal.set(x.goal, []); byGoal.get(x.goal).push(x); }
  const stuck = new Map((S.data.stuck?.items || []).map((item) => [item.id, item]));
  return { byGoal, byId, stuck };
}
/** A project's row: current stage (first milestone not done), and the ids behind your turn · running · stalled. */
function progressRow(app, idx = progIndex()) {
  const g = D.goal(app);
  const tasks = idx.byGoal.get(app) || [];
  const ms = g ? g.milestones : [];
  const cur = ms.find((m) => msState(m, D.roll(m.id) || { pct: 0 }) !== 'done');
  const stage = cur ? { id: cur.id, title: tt(cur), pct: clamp(D.roll(cur.id)?.pct) } : null;
  const turn = turnOf(tasks);
  const turnIds = new Set(turn.map((x) => x.id));
  const stalled = tasks.filter((x) => STALL_REASONS.has(idx.stuck.get(x.id)?.reason) && !turnIds.has(x.id))
    .sort((a, b) => (Date.parse(a.updated) || 0) - (Date.parse(b.updated) || 0) || a.id.localeCompare(b.id));
  return {
    app, stage, allDone: !cur && ms.length > 0,
    turn: turn.map((x) => x.id), doing: runningOf(tasks).map((x) => x.id), stalled: stalled.map((x) => x.id),
  };
}
/** One progress row per project, in nav order. */
function progressRows(idx = progIndex()) { return projects().map((app) => progressRow(app, idx)); }
/** The one plain line a report card shows, by why the card is listed. */
function reportLine(x, why) {
  if (why === 'turn' || (why === 'important' && isTurn(x))) return readable(firstLine(x.needs_user)).trim() || t('prog.line.pr');
  if (why === 'doing' || (why === 'important' && x.status === 'doing')) return t('prog.line.doing', { t: ago(x.started_at || x.updated) });
  if (why === 'stalled') return t('prog.line.stalled', { t: ago(x.updated) });
  return t('prog.line.updated', { t: ago(x.updated) });
}
/** A card as a small report: project · status, title, one plain line, the id small and quiet. Opens the card panel. */
function reportCard(x, line) {
  return `<button type="button" class="rcard ds-card" data-action="select" data-id="${esc(x.id)}"><span class="rc-head"><span class="rc-app">${esc(appName(x.goal))}</span><span class="status st-${esc(x.status)}">${esc(stLabel(x.status))}</span></span><span class="rc-title">${esc(tt(x))}</span>${line ? `<span class="rc-line">${esc(line)}</span>` : ''}<span class="rc-id mono">${esc(x.id)}</span></button>`;
}
const PROG_LABEL = { turn: 'prog.turn', doing: 'prog.doing', stalled: 'prog.stalled' };
/** One count: a button that opens its list when there is something to open, plain text otherwise. */
function progCount(r, kind) {
  const ids = r[kind];
  const n = ids.length;
  const label = `<span class="pr-k">${esc(t(PROG_LABEL[kind]))}</span> <b>${n}</b>`;
  if (!n) return `<span class="pr-n" data-zero data-kind="${kind}" data-n="${n}">${label}</span>`;
  const open = S.prog?.app === r.app && S.prog.kind === kind;
  return `<button type="button" class="pr-n" data-action="prog" data-id="${esc(r.app)}" data-key="${kind}" aria-expanded="${open}" aria-controls="prog-list-${esc(r.app)}" aria-label="${esc(t('prog.open', { app: appName(r.app), what: t(PROG_LABEL[kind]), n }))}" data-kind="${kind}" data-n="${n}">${label}</button>`;
}
function progressRowHtml(r, idx) {
  const label = r.stage ? r.stage.title : t(r.allDone ? 'prog.alldone' : 'prog.nostage');
  const pct = r.stage ? r.stage.pct : r.allDone ? 100 : null;
  const bar = pct === null ? '' : `${pctBar(pct)}<span class="pr-pct">${pct}%</span>`;
  const open = S.prog?.app === r.app ? S.prog.kind : null;
  const list = open ? r[open].map((id) => reportCard(idx.byId.get(id), reportLine(idx.byId.get(id), open))).join('') : '';
  return `<div class="pr-item"><div class="pr-row" data-app="${esc(r.app)}">
    <div class="pr-name"><a class="pr-app" href="/p/${esc(r.app)}">${esc(appName(r.app))}</a><span class="pr-stage">${esc(label)}</span></div>
    <div class="pr-bar">${bar}</div>
    <div class="pr-counts">${PROG_KINDS.map((k) => progCount(r, k)).join('')}</div></div>
    <div class="pr-list" id="prog-list-${esc(r.app)}"${open ? ` role="region" aria-label="${esc(t('prog.list', { app: appName(r.app), what: t(PROG_LABEL[open]) }))}"` : ' hidden'}>${list}</div></div>`;
}
/** Home's last section. An open list whose project is gone or that became empty closes here (live reloads). */
function progressSection() {
  const idx = progIndex();
  const rows = progressRows(idx);
  if (S.prog && !rows.find((r) => r.app === S.prog.app)?.[S.prog.kind]?.length) S.prog = null;
  const body = rows.length ? `<div class="pr-rows">${rows.map((r) => progressRowHtml(r, idx)).join('')}</div>`
    : `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('prog.none'))}</p></div>`;
  return `<section class="prog"><div class="sec-head"><h2 class="sec-title">${esc(t('prog.title'))}</h2><a class="sec-link" href="#/goals">${esc(t('home.goals.all'))} <span class="ico ico-right" aria-hidden="true"></span></a></div>${body}</section>`;
}
/** Milestone progress (GET /api/milestones, shipped in /api/board as `milestones`): one row per active milestone or
 *  version target, with the roll-up numbers, criteria met and a red flag when the done criteria are not checkable. */
const msViews = () => (S.data.milestones || []).flatMap((g) => g.milestones);
const msView = (id) => msViews().find((m) => m.id === id);
function milestoneRow(m) {
  const weak = m.criteria_warnings.length ? `<span class="chip late ms-weak" title="${esc(m.criteria_warnings.join('\n'))}">${esc(t('ms.weak'))}</span>` : '';
  const late = m.late ? `<span class="chip late">${esc(t('late'))}</span>` : '';
  const crit = m.criteria.length ? `<span class="ms-crit">${esc(t('ms.crit', { m: m.criteria_met, n: m.criteria.length }))}</span>` : '';
  return `<button type="button" class="ms-line" data-action="select" data-id="${esc(m.id)}" data-weak="${m.criteria_warnings.length ? 1 : 0}">
    <span class="ms-name"><span class="pr-app">${esc(appName(m.goal))}</span> <span class="pr-stage">${esc(tt(m))}</span></span>
    <span class="ms-bar">${pctBar(m.pct, m.late)}<span class="pr-pct">${m.pct}%</span></span>
    <span class="ms-meta"><span class="counts">${m.done}/${m.total}</span>${crit}${late}${weak}</span></button>`;
}
function milestoneSection() {
  const list = msViews().filter((m) => m.status === 'active' || m.current);
  const body = list.length ? `<div class="ms-lines">${list.map(milestoneRow).join('')}</div>`
    : `<div class="ds-empty" data-variant="list"><p class="ds-empty-desc">${esc(t('ms.noactive'))}</p></div>`;
  return `<section class="ms-progress"><div class="sec-head"><h2 class="sec-title">${esc(t('ms.title'))}</h2></div>${body}</section>`;
}
const FOLD_TOP = 8;
/** Records: important work (open p0 cards, in your-turn order). */
function folderModel() {
  const open = ['todo', 'doing', 'review', 'blocked-on-user'];
  const important = S.data.tasks.filter((x) => x.priority === 'p0' && open.includes(x.status)).sort(byTurn).map((x) => x.id);
  return { important: { ids: important } };
}
function folderColumn() {
  const idx = progIndex();
  const f = folderModel();
  const fold = (key, label, ids, why) => {
    const head = `<span class="fold-name">${esc(label)}</span><span class="fold-n">${ids.length}</span>`;
    if (!ids.length) return `<div class="fold"><div class="fold-btn" data-zero>${head}</div></div>`;
    const open = S.folders.has(key);
    const mk = `fold-${key}`;
    const shown = S.more.has(mk) ? ids : ids.slice(0, FOLD_TOP);
    const more = ids.length > FOLD_TOP ? `<button type="button" class="more-link more-btn" data-action="more" data-key="${mk}" aria-expanded="${S.more.has(mk)}">${esc(S.more.has(mk) ? t('more.less') : t('fold.more', { n: ids.length - FOLD_TOP }))}</button>` : '';
    const list = open ? `<div class="fold-list" id="fold-${key}">${shown.map((id) => reportCard(idx.byId.get(id), reportLine(idx.byId.get(id), why))).join('')}${more}</div>` : '';
    return `<div class="fold"><button type="button" class="fold-btn" data-action="fold" data-key="${key}" aria-expanded="${open}" aria-controls="fold-${key}">${head}<span class="ico ico-right fold-caret" aria-hidden="true"></span></button>${list}</div>`;
  };
  return `<aside class="home-side${S.drawer ? ' open' : ''}" id="home-side"${S.drawer ? ` role="dialog" aria-modal="true" aria-label="${esc(t('fold.title'))}"` : ''}>
    <div class="side-head"><h2 class="side-title">${esc(t('fold.title'))}</h2><button type="button" class="ds-button side-close" data-variant="ghost" data-size="icon" data-action="drawer-close" aria-label="${esc(t('fold.close'))}">✕</button></div>
    ${fold('important', t('fold.important'), f.important.ids, 'important')}</aside>`;
}

function viewHome() {
  const live = S.data.tasks.filter((x) => x.status !== 'cancelled');
  const turn = turnOf(live);
  const running = live.filter((x) => x.status === 'doing').sort(runningOrder);
  const banner = turn.length
    ? `<div class="ds-banner sx-banner" data-tone="warning">
        <span class="sx-count">${turn.length}</span>
        <div class="ds-banner-body"><div class="ds-banner-title">${esc(t('home.turn'))}</div><div class="sx-split">${turnSplitHtml(turn)}</div><div class="sx-sub">${esc(t('home.turn.sub'))}</div>
          <a class="ds-button sx-answer" data-variant="primary" data-size="sm" href="#/today">${esc(t('home.answer'))} <span class="ico ico-right" aria-hidden="true"></span></a></div></div>`
    : `<div class="ds-banner" data-tone="success"><div class="ds-banner-body"><div class="ds-banner-title">${esc(t('home.turn.none'))}</div></div></div>`;
  // Order: what waits on the user (banner, then the list) and what runs now come first; the projects follow.
  // The records folder sits in a left column on wide screens and in a drawer behind the records button on a phone.
  const rec = `<button type="button" class="ds-button home-rec" data-variant="secondary" data-size="sm" data-action="drawer-open" aria-expanded="${S.drawer}" aria-controls="home-side">${esc(t('fold.title'))}</button>`;
  const scrim = S.drawer ? '<div class="home-scrim" data-action="drawer-close"></div>' : '';
  return `<div class="home-wrap">${folderColumn()}${scrim}<div class="home">${rec}${teamBannersHtml()}${banner}
    <div class="home-row">
      <section><h2 class="sec-title">${esc(t('home.turn.first'))}</h2>${turnList(turn, 'home-turn', true)}</section>
      <section><h2 class="sec-title">${esc(t('home.running'))} <span class="n">${running.length}</span></h2><p class="turn-split">${esc(t('today.recent', { n: running.filter((x) => Date.now() - (Date.parse(x.updated) || 0) < STUCK_MS()).length, h: 6 }))}</p>${missionList(running, 'home-run', true)}</section>
    </div>
    ${milestoneSection()}
    ${progressSection()}</div></div>`;
}

// ---------- Goals ----------
const caret = (id, has) => `<button class="caret${has ? '' : ' spacer'}" data-action="toggle" data-id="${esc(id)}" aria-expanded="${S.expanded.has(id)}" aria-label="${esc(t('expand'))}">
  <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M9 6l6 6-6 6" stroke="currentColor" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg></button>`;

function viewGoals() {
  const ns = S.data.northstar || {};
  const r = S.data.rollup;
  const out = [`<div class="view-head"><h1>${esc(t('nav.goals'))}</h1></div><div class="goals-layout"><div>
    <div class="ns-card card row-like ${S.selected === 'north' ? 'selected' : ''}" data-action="select" data-id="north" style="cursor:pointer">
      <h2>${esc(tt(ns))}</h2>
      <p>${esc(ns.why)}</p>
      <p class="muted" style="font-size:13px">${esc(t('horizon', { h: ns.horizon || '' }))}</p>
      <div class="ns-pct"><b>${r.pct}%</b>${pctBar(r.pct)}</div>
    </div>${projectStrip()}<div class="tree">`];
  for (const g of D.goals()) {
    const gr = D.roll(g.id) || { pct: 0 };
    const open = S.expanded.has(g.id);
    out.push(`<div class="goal card">
      <div class="row goal-row ${S.selected === g.id ? 'selected' : ''}" data-action="select" data-id="${esc(g.id)}">
        ${caret(g.id, g.milestones.length)}<span class="title">${esc(tt(g))}</span>
        <span class="meta">${gr.version ? `<span class="chip">${esc(t(gr.version.ready ? 'version.ready' : 'version.progress', { m: tt(g.milestones.find((m) => m.id === gr.version.milestone)), d: gr.version.done, n: gr.version.total }))}</span>` : ''}<span class="chip owner">${esc(g.owner)}</span>${pctBar(gr.pct)}<span class="pct">${gr.pct}%</span></span>
      </div>`);
    if (open) for (const m of g.milestones) {
      const mr = D.roll(m.id) || { pct: 0, done: 0, total: 0 };
      const mall = S.data.tasks.filter((x) => x.milestone === m.id);
      const tasks = visibleTasks(mall);
      const mopen = S.expanded.has(m.id);
      out.push(`<div class="row ms-row ${S.selected === m.id ? 'selected' : ''}" data-action="select" data-id="${esc(m.id)}">
        ${caret(m.id, mall.length)}<span class="title">${esc(tt(m))}</span>
        <span class="meta">
          ${mr.late ? `<span class="chip late">${esc(t('late'))}</span>` : ''}
          ${m.due ? `<span class="chip">${esc(t('due', { d: m.due }))}</span>` : mr.needsDate ? `<span class="chip nodate">${esc(t('nodate'))}</span>` : ''}
          <span class="counts">${mr.done}/${mr.total}</span>${pctBar(mr.pct, mr.late)}<span class="pct">${mr.pct}%</span>
        </span></div>`);
      if (mopen) { for (const x of tasks) out.push(taskRow(x)); const note = archiveNote(mall); if (note) out.push(note); }
    }
    out.push('</div>');
  }
  out.push('</div></div></div>');
  return out.join('');
}

/** Computed server report only: stale describes the card's update time, never whether its job is alive. */
function stuckBadge(x) {
  const item = S.data?.stuck?.items.find((item) => item.id === x.id);
  if (!item) return '';
  // The card it waits on, by title when the board has it (an id only for a card it does not know).
  const name = (id) => { const c = D.task(id); return c ? tt(c) : id; };
  const detail = item.root_blocker ? ` · ${name(item.root_blocker)}` : item.missing?.length ? ` · ${item.missing.join(', ')}` : '';
  const ignored = item.missing_ignored?.length ? ` · ${t('stuck.ignored')}` : '';
  // Amber only when the card waits on the user; every other stall is a grey note.
  return `<span class="ds-badge stuck-badge${item.reason === 'blocked-user' && isTurn(x) ? ' turn-tag' : ''}" data-reason="${esc(item.reason)}" title="${esc(t(`stuck.${item.reason}`) + detail + ignored)}">${esc(item.reason !== 'blocked-user' ? t(`stuck.${item.reason}`) : isTurn(x) ? t(`turn.${turnKind(x)}`) : t('stuck.waits'))} · ${esc(ago(new Date(Date.now() - item.age_hours * 3600_000).toISOString()))}</span>${detail || ignored ? `<span class="stuck-detail">${esc((detail + ignored).replace(/^ · /, ''))}</span>` : ''}`; // the card it waits on: a tooltip on a pointer, a wrapping line on touch
}
function taskRow(x) {
  return `<div class="row task-row st-${esc(x.status)} ${S.selected === x.id ? 'selected' : ''}" data-action="select" data-id="${esc(x.id)}">
    <span class="dot st-${esc(x.status)}" title="${esc(stLabel(x.status))}"></span>
    <span class="title">${esc(tt(x))}</span>
    <span class="meta">
      ${x.status === 'blocked-on-user' ? `<span class="chip user">${esc(stLabel('blocked-on-user'))}</span>` : ''}
      ${x.lane !== 'none' ? `<span class="chip">${esc(enumLabel('lane', x.lane))}</span>` : ''}
      ${stuckBadge(x)}${claimChip(x)}<span class="chip owner">${esc(x.owner)}</span>${x.priority === 'p0' && x.status !== 'done' ? prioIcon(x.priority) : ''}
    </span></div>`;
}
