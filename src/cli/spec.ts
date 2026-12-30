// dask spec <card>: the runner's spec loop from your own session (docs/specs.md). The current tool drafts (or your own
// draft with --file is stored as the first version), the other tool reviews it adversarially from the same read-only
// view of the project's default branch, the drafter revises on P0/P1 findings or blocking questions: two full review
// passes, then at most one narrow pass on the fixes. The spec ends ready or draft with a card note. It never claims the card (a claim would bar you from
// writing its answer key), never writes the project's checkout and never builds.
//   node src/cli/spec.ts <card> --tool claude|codex --author <board name> [--file F] [--repo PATH|owner/name]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { boardRoot, configFile } from '../lib/config.ts';
import { authHeader, boardToken, boardUrl, dasksHome, machineName, storedClientFor } from '../lib/connection.mjs';
import { agentCommand, otherTool, TOOL_NAME, type Tool } from '../lib/agent-command.ts';
import { agentText } from '../lib/agent-output.ts';
import { runnerConfig } from '../lib/runner-settings.ts';
import { supervise, type Supervised } from '../lib/supervise.ts';
import { cleanStaleCliViews, closeCliView, noteCliView, openRepoView, repoSource, specCacheDir, specLoop, specViewsDir } from '../lib/spec-flow.ts';
import { familyOf } from '../lib/spec-state.ts';
import { codeOf, fieldsOf, listOf, messageOf, parseJson } from '../lib/unknown.ts';
import { answerOf, cardReply } from '../lib/board-replies.ts';

const die: (m: string, code?: number) => never = (m, code = 1) => { console.error(`dask spec: ${m}`); process.exit(code); };

function which(cmd: string): string | null {
  for (const d of (process.env.PATH || '').split(':')) { const p = path.join(d || '.', cmd); try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* next */ } }
  return null;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return codeOf(e) === 'EPERM'; } };
function configDoc(): Record<string, unknown> {
  const local = path.join(dasksHome(), 'runner.json');
  const f = process.env.DASKS_RUNNER_CONFIG || (fs.existsSync(local) ? local : configFile(boardRoot()));
  try { return fieldsOf(parseJson(fs.readFileSync(f, 'utf8'))); } catch { return {}; }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const opt = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  const card = argv[0];
  if (!card || card.startsWith('-')) die('usage: dask spec <card> [--tool claude|codex] [--file F] [--repo PATH|owner/name]', 2);
  const tool = opt('--tool') as Tool;
  if (tool !== 'claude' && tool !== 'codex') die('run it from a Claude Code or Codex session, or pass --tool claude|codex', 2);
  const machine = machineName();
  const url = boardUrl();
  const stored = storedClientFor(url);
  const teamActorFor = (t: Tool): string => {
    const toks = stored.tokens && typeof stored.tokens === 'object' ? stored.tokens as Record<string, string> : null;
    if (toks) {
      const hit = Object.keys(toks).find((k) => k.startsWith(`${t}--`));
      if (hit) return hit;
    }
    return '';
  };
  const isTeamClient = Boolean(stored.tokens && typeof stored.tokens === 'object' && Object.keys(stored.tokens).some((k) => k.includes('--')));
  const author = opt('--author') || teamActorFor(tool) || `human-${tool}@${machine}`;
  const file = opt('--file');
  const preset = file !== undefined ? fs.readFileSync(file, 'utf8') : undefined;
  const api = async (method: string, route: string, body?: unknown, as?: string) => {
    const who = as ?? author;
    const tok = boardToken(who, url);
    const r = await fetch(url + route, { method, signal: AbortSignal.timeout(60_000), headers: { 'X-Dasks-Actor': who, ...authHeader(tok), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return answerOf(`${method} ${route}`, r.status, await r.text());
  };

  const t = cardReply(await api('GET', `/api/tasks/${card}?log=0`).catch((e) => die(messageOf(e))));
  if (!t) die(`the board at ${url} answered no card for ${card}`);
  if (t.claimed_by) die(`${card} is claimed by ${t.claimed_by}; a spec run waits until it is given back`);
  if (t.spec_state === 'blocked') die(`${card} is blocked for Spec (${t.block_note || 'no note'}); only the user lifts that`);
  if (t.status !== 'todo') die(`${card} is ${t.status}, not todo`);
  const doc = configDoc();
  const cfg = runnerConfig({ ...doc, runner: { ...fieldsOf(doc.runner), enabled: true } });
  const project = listOf(doc.projects).map(fieldsOf).find((p) => p.id === t.goal);
  let repo = opt('--repo') || (typeof project?.repo === 'string' ? project.repo : '');
  if (!repo) {
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (top.status === 0) repo = top.stdout.trim();
  }
  const src = repoSource(repo);
  if (!src) die(`no repo for project ${t.goal}: pass --repo, run it inside the project's checkout, or set projects[].repo`);
  const families: Record<string, string> = Object.fromEntries(Object.entries(fieldsOf(doc.families)).filter((f): f is [string, string] => typeof f[1] === 'string'));
  const other = otherTool(tool);
  const teamReviewer = teamActorFor(other);
  const reviewerActor = teamReviewer || `${other}@${machine}`;
  const missingTeamReviewerToken = isTeamClient && !teamReviewer;
  const noReviewer = !which(other)
    ? `${TOOL_NAME[other]} is not installed here`
    : missingTeamReviewerToken
      ? `no Team Mode reviewer token for ${other} in client.json (re-run ./install.sh --team or issue a ${other}--<member> token before running cross-model spec review)`
      : familyOf(reviewerActor, families) === familyOf(author, families)
        ? `${reviewerActor} is the same model family as ${author}`
        : '';
  if (missingTeamReviewerToken) {
    console.error(`dask spec: note: ${noReviewer}; draft will be stored without automated review`);
  }
  const viewsDir = specViewsDir(dasksHome());
  const stale = await cleanStaleCliViews(viewsDir, alive);
  for (const d of stale.gone) console.log(`dask spec: removed a view a stopped run left: ${d}`);
  for (const note of stale.kept) console.error(`dask spec: ${note}`);
  const view = openRepoView(src!, viewsDir, specCacheDir(dasksHome()), card, which('gh'), `cli-${process.pid}-`, (repo, dir) => noteCliView(viewsDir, repo, dir));
  // Once, for a stop and the end of the run alike: both can come at the same time.
  let closing: Promise<void> | null = null;
  const close = () => closing ??= closeCliView(viewsDir, view.repo, view.dir).then((note) => { if (note) console.error(`dask spec: ${note}`); });
  // A stop (Ctrl-C, SIGTERM) ends the running agent's whole process group, waits for it, then removes the view.
  let agent: Supervised | null = null, stopping = false;
  const onSignal = (sig: NodeJS.Signals) => {
    if (stopping) return; stopping = true;
    console.error(`dask spec: ${sig}: stopping the agent and removing the view`);
    void (async () => {
      if (agent) { agent.stop(`dask spec ${sig}`); await agent.done.catch(() => {}); }
      await close();
      process.exit(sig === 'SIGINT' ? 130 : 143);
    })();
  };
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
  console.log(`dask spec: read-only view of ${view.label} at ${view.base} (${view.sha.slice(0, 12)})${view.note ? `; ${view.note}` : ''}`);
  const logDir = path.join(dasksHome(), 'runs'); fs.mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
  try {
    const out = await specLoop({
      card, title: t.title, goal: t.goal, lane: t.lane, cardText: t.body, view, drafter: tool, author,
      reviewer: noReviewer ? null : { tool: other, actor: reviewerActor }, noReviewer, families, preset,
      api, log: (l) => console.log(l),
      run: async (who, prompt, label) => {
        const c = agentCommand(who, 'spec', { model: cfg.model, prompt, dir: view.dir, session: '' });
        console.log(`dask spec: ${TOOL_NAME[who]} ${label}…`);
        if (stopping) return { code: null, stopped: 'dask spec was stopped', raw: '', text: '' };
        const s = supervise({ cmd: c.cmd, args: c.args, cwd: view.dir, env: { ...process.env, DASK_TOOL: who, DASK_SESSION: 'spec' }, logFile: path.join(logDir, `${card}-spec-${stamp}.${label}.log`), cardStart: Date.now(), limits: cfg });
        agent = s;
        const res = await s.done;
        agent = null;
        return { ...res, text: agentText(res.raw) };
      },
    });
    await api('POST', `/api/tasks/${card}`, { note: out.note }).catch((e) => console.error(`dask spec: note not written (${e.message})`));
    console.log(out.note);
    process.exitCode = out.state === 'ready' ? 0 : 3;
  } finally { await close(); }
}

main().catch((e) => die(e?.message || String(e)));
