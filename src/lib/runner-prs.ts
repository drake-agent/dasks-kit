// The runner's look at GitHub, through gh: which repo origin is, and which PRs of a run's branch are there and whose. Every call names
// that repo, so gh's own choice (the upstream of a fork) never counts, and an answer that is not whole is no answer.
import { spawnSync } from 'node:child_process';
import { oneLine } from './proc.ts';
import { isMarked, isRunnerBody } from './runner-pr-body.ts';
import { type PublishIntent } from './runner-state.ts';
import { type Fields, fieldsOf, isFields, parseJson } from './unknown.ts';

export const gh = (cwd: string, args: string[], timeout = 60_000) => spawnSync('gh', args, { cwd, encoding: 'utf8', timeout, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
export type GhResult = ReturnType<typeof gh>;
export const saidBy = (c: GhResult): string => oneLine(c.stderr || c.stdout || String(c.error ?? 'no answer'), 300);
/** GitHub's own no to opening a PR: nothing was made. Any other failure may be a lost answer, and "already exists" says that one is there. */
export const isRejected = (c: GhResult): boolean => !!c.status && !/already exists|rate limit|timed? ?out/i.test(c.stderr)
  && /No commits between|Draft pull requests are not supported|Resource not accessible|must be a collaborator|Could not resolve to|(?:Head|Base) (?:sha|ref)\b|gh auth login|HTTP 40[0134]\b|HTTP 422\b/i.test(c.stderr);
/** The line was cut: what was asked for may be done all the same. */
export const isCut = (c: GhResult): boolean => c.status === null || /EOF|time[d-]? ?out|connect|reset by peer|broken pipe|HTTP 5\d\d/i.test(c.stderr);

/** A repo on GitHub: how gh takes it, and what the URL of each of its PRs starts with. */
export interface GitHubRepo { name: string; owner: string; arg: string; prs: string }
/** The repo that origin is, null when its URL names none (a folder on this Mac). An ssh host is asked for by its real name. */
export function originRepo(cwd: string): GitHubRepo | null {
  const said = (...args: string[]) => { const got = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 30_000 }); return got.status === 0 ? got.stdout.trim() : ''; };
  for (const url of [said('config', '--get', 'remote.origin.url'), said('remote', 'get-url', 'origin')]) { // as written, then as `insteadOf` has it
    const m = /^(?:(https?|ssh|git):\/\/(?:[^/@]*@)?([^/:]+)(?::\d+)?\/|(?:[^/@:]+@)?([^/:]+):)([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url);
    if (!m) continue;
    let host = (m[2] ?? m[3]).toLowerCase();
    if (!m[1] || /^ssh$/i.test(m[1])) host = /^hostname (\S+)$/m.exec(spawnSync('ssh', ['-G', host], { encoding: 'utf8', timeout: 10_000 }).stdout ?? '')?.[1].toLowerCase() ?? host;
    host = host.replace(/^(?:ssh|www)\.(?=github\.com$)/, '');
    if (!host.includes('.')) continue; // a shorthand that only git knows
    const [owner, name] = [m[4], m[5]];
    return { owner: owner.toLowerCase(), name: name.toLowerCase(), arg: `${host}/${owner}/${name}`, prs: `https://${host}/${owner}/${name}/pull/`.toLowerCase() };
  }
  return null;
}
/** The first URL of a PR of this repo in a text, '' for none. */
export function prUrlIn(text: string, repo: GitHubRepo): string {
  return (text.match(/https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/[1-9]\d*(?![^\s.,;)])/g) ?? []).find((u) => u.toLowerCase().startsWith(repo.prs)) ?? '';
}

/** ours: this run opened it, whatever became of it since. earlier: open, of an earlier run of the card. theirs: open, somebody else's. */
export interface FoundPr { kind: 'ours' | 'earlier' | 'theirs'; pr: string; isDraft: boolean; body: string }
export type Found = FoundPr | { kind: 'none' } | { kind: 'unknown'; why: string };
export interface PrSearch { cwd: string; repo: GitHubRepo; branch: string; card: string; intent: PublishIntent }

const FIELDS = 'url,state,isDraft,body,createdAt,baseRefName,headRefName,headRefOid,headRepository,headRepositoryOwner', LIMIT = 200;
/** All that is asked of a PR is there; a head repo that was deleted since is null. */
const isWhole = (x: unknown): x is Fields => isFields(x) && ['url', 'state', 'body', 'createdAt', 'baseRefName', 'headRefName', 'headRefOid'].every((k) => typeof x[k] === 'string') && typeof x.isDraft === 'boolean'
  && ([['headRepository', 'name'], ['headRepositoryOwner', 'login']] as const).every(([k, name]) => x[k] === null || typeof fieldsOf(x[k])[name] === 'string');

/** The PRs of the run's branch among those that gh answered with (`count`: how many that were), or why it is no whole answer. */
function prsIn({ repo, branch, intent }: PrSearch, got: GhResult, what: string) {
  if (got.status !== 0) return { why: `${what}: ${saidBy(got)}` };
  let said: unknown;
  try { said = parseJson(got.stdout); } catch { said = null; }
  const rows = Array.isArray(said) ? said as unknown[] : [said];
  if (!rows.every(isWhole)) return { why: `${what}: the answer is not whole` };
  const isHere = (x: Fields) => x.headRefName === branch && prUrlIn(String(x.url), repo) === x.url
    && String(fieldsOf(x.headRepositoryOwner).login).toLowerCase() === repo.owner && String(fieldsOf(x.headRepository).name).toLowerCase() === repo.name;
  return { count: rows.length, prs: rows.filter(isHere).map((x) => ({ pr: String(x.url), state: String(x.state), isDraft: x.isDraft === true, body: String(x.body), isOnBase: x.baseRefName === intent.base, head: x.headRefOid, made: Date.parse(String(x.createdAt)) })) };
}
/** The run's PR among them. Only a whole answer can say that there is none. */
function pick(s: PrSearch, got: GhResult, what: string): Found {
  const { card, intent } = s, said = prsIn(s, got, what);
  if (!said.prs) return { kind: 'unknown', why: said.why };
  const { prs, count } = said, own = prs.filter((x) => isMarked(x.body, intent.mark)), fits = (x: typeof prs[number]) => x.state === 'OPEN' && x.isOnBase;
  // Closed, and without the mark: whoever closed it may have rewritten it too. GitHub gives its times in whole seconds.
  const isUnmarked = (x: typeof prs[number]) => !!intent.creating && x.state !== 'OPEN' && x.head === intent.tip && x.made >= Math.floor(Date.parse(intent.at) / 1000) * 1000;
  const mine = own.find(fits) ?? own[0] ?? prs.find(isUnmarked), other = prs.find(fits);
  if (mine) return { ...mine, kind: 'ours' };
  if (other) return { ...other, kind: isRunnerBody(other.body, card) ? 'earlier' : 'theirs' };
  return count >= LIMIT ? { kind: 'unknown', why: `${what}: more than ${LIMIT} PRs of this branch` } : { kind: 'none' };
}
export const findPr = (s: PrSearch): Found => pick(s, gh(s.cwd, ['pr', 'list', '--repo', s.repo.arg, '--head', s.branch, '--state', 'all', '--limit', String(LIMIT), '--json', FIELDS]), 'gh pr list');
const view = (s: PrSearch, url: string) => gh(s.cwd, ['pr', 'view', url, '--json', FIELDS]);
/** One PR by its URL: seen at once, while a list may still lag behind. */
export const viewPr = (s: PrSearch, url: string): Found => pick(s, view(s, url), 'gh pr view');

export type PrFate = 'closed' | 'merged' | 'moved to another base';
/** What somebody did with a PR that is to be handed back, whoever opened it. Null: it is open where it was, or gh does not say. */
export function fateOf(s: PrSearch, url: string): PrFate | null {
  const pr = prsIn(s, view(s, url), 'gh pr view').prs?.[0];
  if (!pr) return null;
  if (pr.state !== 'OPEN') return pr.state === 'MERGED' ? 'merged' : 'closed';
  return pr.isOnBase ? null : 'moved to another base';
}
