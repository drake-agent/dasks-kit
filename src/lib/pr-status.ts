// PR status for the review triage page, read with `gh` by the server and cached in run/pr-status.json. The browser never
// calls GitHub. Calls are bounded: at most PR_PARALLEL at a time, PR_TIMEOUT_MS each, PR_SWEEP_MAX per sweep, and a PR
// read within PR_TTL_MS is not read again. Without gh (or not logged in) every PR reads as unknown; nothing fails.
import fs from 'node:fs';
import path from 'node:path';
import { runBounded, why } from './proc.ts';
import { codeOf, fieldsOf, isFields, messageOf, parseJson } from './unknown.ts';

const STATES = ['OPEN', 'MERGED', 'CLOSED'] as const, CI = ['green', 'red', 'pending', 'none'] as const;
type PrState = typeof STATES[number];
type Ci = typeof CI[number];
export type PrStatus =
  | { ok: true; at: string; state: PrState; head: string; ci: Ci; updated_at: string }
  | { ok: false; at: string; error: string };

/** A word of gh's, in upper case; '' for anything that is no text (a list of one word is not that word). */
const wordOf = (v: unknown): string => (typeof v === 'string' ? v.toUpperCase() : '');
const stateOf = (v: unknown): PrState | undefined => STATES.find((s) => s === wordOf(v));
const isHead = (v: unknown): v is string => typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);

export const PR_TTL_MS = 5 * 60_000;
export const PR_TIMEOUT_MS = 20_000;
export const PR_PARALLEL = 4;
export const PR_SWEEP_MAX = 60;
export const PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/;
const CARD_PR_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9]\d*)(?:[/?#]\S*)?$/i;

/** A card's `pr` value read as its PR: the plain `https://github.com/<owner>/<repo>/pull/<n>`, or null. In lower
 *  case, as the case of scheme, host, owner and repo means nothing: two values name one PR exactly when these are equal. A sub page
 *  (`/files`, `/commits`, `/checks`), a query or a fragment after the number counts as the same PR; PR #0, another host
 *  or a space does not. The one rule every reader of a card's PR link shares (triage, the release, rethink, the file
 *  list). */
export function cardPr(v: unknown): string | null {
  const m = CARD_PR_RE.exec(String(v ?? '').trim());
  return m ? `https://github.com/${m[1]}/${m[2]}/pull/${m[3]}`.toLowerCase() : null;
}

/** Do two `pr` values name the same PR (or both none)? By cardPr; any other text by its own words. */
export function samePr(a: unknown, b: unknown): boolean {
  const id = (v: unknown) => cardPr(v) ?? String(v ?? '').trim();
  return id(a) === id(b);
}

export const PR_READY_TIMEOUT_MS = 10_000;
/** Is the PR open and ready for review (not a draft)? 'ready', 'not' (a draft, closed or merged) or 'unknown' (no gh,
 *  gh failed or timed out, an answer without state): callers treat 'unknown' like 'not'. */
export async function prReady(pr: string, gh: string | null, timeoutMs = PR_READY_TIMEOUT_MS): Promise<'ready' | 'not' | 'unknown'> {
  const url = cardPr(pr);
  if (!url || !gh) return 'unknown';
  const r = await runBounded(gh, ['pr', 'view', url, '--json', 'state,isDraft'], { timeoutMs, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
  if (r.code !== 0) return 'unknown';
  try {
    const { state: said, isDraft } = fieldsOf(parseJson(r.out)), state = stateOf(said);
    if (!state || typeof isDraft !== 'boolean') return 'unknown';
    return state === 'OPEN' && !isDraft ? 'ready' : 'not';
  } catch { return 'unknown'; }
}

const RED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);
/** The only conclusions that count as passed; anything else (STALE: expired, run it again) keeps the PR waiting. */
const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

/** The checks of `gh pr view --json statusCheckRollup` as one word. Null or an empty list is a PR without checks. A
 *  check that cannot be read has not passed: it keeps the PR waiting. */
export function ciOf(rollup: unknown): Ci {
  if (rollup === null) return 'none';
  if (!Array.isArray(rollup)) return 'pending';
  if (!rollup.length) return 'none';
  let pending = false;
  for (const c of rollup.map(fieldsOf)) {
    const conclusion = wordOf(c.conclusion), state = wordOf(c.state), status = wordOf(c.status);
    if (RED.has(conclusion) || RED.has(state)) return 'red';
    if (c.__typename === 'StatusContext' ? state !== 'SUCCESS' : c.__typename !== 'CheckRun' || status !== 'COMPLETED' || !PASSED.has(conclusion)) pending = true;
  }
  return pending ? 'pending' : 'green';
}

/** One `gh pr view` answer as a status (pure). */
export function parsePrView(json: string, at: string): PrStatus {
  let j: unknown;
  try { j = parseJson(json); } catch { return { ok: false, at, error: 'gh answered something that is not JSON' }; }
  const { state: said, headRefOid: head, statusCheckRollup: checks, updatedAt } = fieldsOf(j), state = stateOf(said);
  if (!state || !isHead(head)) return { ok: false, at, error: 'gh answered without state or head' };
  if (checks !== null && !Array.isArray(checks)) return { ok: false, at, error: 'gh answered without the checks' };
  return { ok: true, at, state, head, ci: ciOf(checks), updated_at: typeof updatedAt === 'string' ? updatedAt : '' };
}

/** A status as this cache stores it, or null: read again then. One from the future (a clock set back) would never be. */
function storedStatus(v: unknown, now: number): PrStatus | null {
  if (!isFields(v) || typeof v.at !== 'string' || !(Date.parse(v.at) <= now)) return null;
  const { at, error, head, updated_at } = v;
  if (v.ok === false) return typeof error === 'string' ? { ok: false, at, error } : null;
  const state = STATES.find((s) => s === v.state), ci = CI.find((c) => c === v.ci);
  return v.ok === true && state && ci && isHead(head) && typeof updated_at === 'string' ? { ok: true, at, state, head, ci, updated_at } : null;
}

export class PrStatusCache {
  private map = new Map<string, PrStatus>();
  private file: string;
  private sweeping: Promise<void> | null = null;
  private gh: () => string | null;
  constructor(root: string, gh: () => string | null) {
    this.gh = gh;
    this.file = path.join(root, 'run', 'pr-status.json');
    try {
      for (const [k, v] of Object.entries(fieldsOf(parseJson(fs.readFileSync(this.file, 'utf8'))))) {
        const status = PR_URL_RE.test(k) ? storedStatus(v, Date.now()) : null;
        if (status) this.map.set(k, status);
      }
    } catch { /* none yet */ }
  }
  get(pr: string): PrStatus | undefined { return this.map.get(pr); }

  /** Read the PRs whose status is missing or older than the TTL, bounded as above. One sweep at a time; a sweep asked
   *  for while one runs returns that one. */
  refresh(prs: string[], now = Date.now()): Promise<void> {
    if (this.sweeping) return this.sweeping;
    const want = new Set(prs);
    for (const k of [...this.map.keys()]) if (!want.has(k)) this.map.delete(k); // PRs no longer in review are forgotten
    const due = [...want].filter((p) => PR_URL_RE.test(p) && !(now - Date.parse(this.map.get(p)?.at ?? '') < PR_TTL_MS))
      .sort((a, b) => Date.parse(this.map.get(a)?.at ?? '') - Date.parse(this.map.get(b)?.at ?? '') || 0).slice(0, PR_SWEEP_MAX);
    if (!due.length) return Promise.resolve();
    this.sweeping = this.sweep(due).finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  private async sweep(due: string[]) {
    const gh = this.gh();
    const queue = [...due];
    const one = async (pr: string) => {
      const at = new Date().toISOString();
      if (!gh) { this.map.set(pr, { ok: false, at, error: 'gh is not installed' }); return; }
      const r = await runBounded(gh, ['pr', 'view', pr, '--json', 'state,headRefOid,statusCheckRollup,updatedAt'], { timeoutMs: PR_TIMEOUT_MS, stopWithParent: true, env: { ...process.env, GH_PROMPT_DISABLED: '1' } });
      this.map.set(pr, r.code === 0 ? parsePrView(r.out, at) : { ok: false, at, error: `gh pr view failed (${why(r, 160)})` });
    };
    await Promise.all(Array.from({ length: Math.min(PR_PARALLEL, queue.length) }, async () => { for (let p = queue.shift(); p; p = queue.shift()) await one(p); }));
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)) + '\n');
      fs.renameSync(tmp, this.file);
    } catch (e) { console.error(`pr status: could not save ${this.file} (${codeOf(e) || messageOf(e)})`); }
  }
}
