// One board per browser test: a temp repo with made-up cards and its own server on 127.0.0.1, never the live board. Every
// test also fails on a script error, a console error, a failed request or a request to anywhere but its own server.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test as base, expect, type Locator, type Page, type Request } from '@playwright/test';
import { fieldsOf, type Fields } from '../../src/lib/unknown.ts';
import { task, tempRepo } from '../helpers.ts';
import { HUMAN_PASS, humanSecrets, serve } from '../state-support.ts';

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();
const CARDS = () => [
  task({ id: 'beta.t-login', title: 'Build the login page', title_ko: '로그인 화면 만들기', status: 'todo', priority: 'p1', created: ago(30), updated: ago(3) }),
  task({ id: 'beta.t-search', title: 'Add search', status: 'todo', created: ago(20), updated: ago(2), depends_on: 'beta.t-login' }),
  task({ id: 'beta.t-ship', title: 'Pick the launch day', status: 'blocked-on-user', needs_user: 'Friday or Monday?', created: ago(40), updated: ago(5) }),
  task({ id: 'alpha.t-docs', title: 'Write the guide', status: 'doing', started_at: ago(1), created: ago(10), updated: ago(1) }),
  task({ id: 'alpha.t-old', title: 'Set up the repo', status: 'done', created: ago(50), updated: ago(1) }),
];

export interface Board {
  /** A change by an agent, over the API, while the page is open. */
  agentEdits(id: string, body: Record<string, unknown>): Promise<void>;
  /** The card as the server has it now. */
  card(id: string): Promise<Fields>;
  /** A file of the board changed by hand; null = deleted. */
  file(rel: string, content: string | null): void;
}
interface Fixtures {
  board: Board;
  /** Run the board in team mode on the SQLite store, with "alex" as the owner who logs in. */
  teamBoard: boolean;
  expectedFailures: RegExp[];
  /** What went wrong in the page so far; every test ends with none. */
  problems: string[];
}

/** A team board's settings, its files imported into a new SQLite store in `home`. The path is written out: the default is
 *  the store of whoever runs the tests. */
function teamSettings(root: string, home: string): Record<string, unknown> {
  const settings = { store: { mode: 'sqlite', sqlite_path: path.join(home, 'board.db') }, team: { mode: 'team', owners: ['alex'], members: { alex: { name: 'Alex' } } } };
  const cfg = path.join(root, 'import-config.json');
  fs.writeFileSync(cfg, JSON.stringify(settings));
  execFileSync(process.execPath, ['bin/board-store.ts', 'import', '--root', root], { env: { ...process.env, DASKS_HOME: home, DASKS_ROOT: root, DASKS_CONFIG: cfg }, stdio: 'pipe' });
  return settings;
}

export const test = base.extend<Fixtures & { server: Awaited<ReturnType<typeof serve>> & { root: string } }>({
  teamBoard: [false, { option: true }],
  server: async ({ teamBoard }, use) => {
    const { root, cleanup } = tempRepo(CARDS());
    const secrets = humanSecrets();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dasks-home-')); // never this person's ~/.dasks
    try {
      const s = await serve(root, { ...secrets.env, DASKS_HOME: home }, 'src/server.ts', teamBoard ? teamSettings(root, home) : {});
      try { await use({ ...s, root }); } finally { await s.stop(); }
    } finally { cleanup(); secrets.cleanup(); fs.rmSync(home, { recursive: true, force: true }); }
  },
  baseURL: async ({ server }, use) => use(server.url),
  board: async ({ server }, use) => use({
    async agentEdits(id, body) {
      const r = await server.post(`/api/tasks/${id}`, body, 'codex@desktop');
      expect(r.status, await r.clone().text()).toBe(200);
    },
    card: async (id) => fieldsOf(await (await fetch(`${server.url}/api/tasks/${id}`)).json()),
    file(rel, content) {
      const at = path.join(server.root, rel);
      if (content === null) return fs.rmSync(at);
      fs.mkdirSync(path.dirname(at), { recursive: true }); fs.writeFileSync(at, content);
    },
  }),
  /** "<status or network error> <url>" patterns a test makes fail on purpose. */
  expectedFailures: [[], { option: true }],
  problems: [async ({ page, server, expectedFailures }, use) => {
    // Asking who is logged in answers 401 until someone is, and so does the first write, which opens the login.
    const allowed = [/^401 \S+\/api\/(session|projects|tasks\/[\w.-]+)$/, ...expectedFailures];
    const problems: string[] = [];
    const report = (line: string) => { if (!allowed.some((re) => re.test(line))) problems.push(line); };
    page.on('pageerror', (e) => problems.push(`script error: ${e.message}`));
    // A failed request shows in the console too; the response check below names it with its status.
    page.on('console', (m) => { if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) problems.push(`console: ${m.text()}`); });
    page.on('request', (r) => { if (!r.url().startsWith(`${server.url}/`) && !r.url().startsWith('data:')) problems.push(`request outside the board: ${r.url()}`); });
    // When a page moves on, the browser aborts what its old document had open: the requests under way when the navigation
    // starts, and those the old document still makes until the new one takes over. An abort of any other is a problem.
    const open = new Set<Request>(), dropped = new Set<Request>();
    let leaving = false;
    page.on('request', (r) => {
      if (leaving) dropped.add(r);
      if (r.isNavigationRequest() && r.frame() === page.mainFrame()) { leaving = true; for (const x of open) dropped.add(x); }
      open.add(r);
    });
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) leaving = false; });
    page.on('requestfinished', (r) => open.delete(r));
    let streamed = false; // the event stream has been up: from then on a cut stream is a reconnect
    page.on('response', (r) => {
      if (r.status() >= 400) report(`${r.status()} ${r.url()}`);
      else if (r.request().resourceType() === 'eventsource') streamed = true;
    });
    page.on('requestfailed', (r) => {
      open.delete(r);
      const why = r.failure()?.errorText ?? 'failed';
      if ((why === 'net::ERR_ABORTED' && dropped.has(r)) || (r.resourceType() === 'eventsource' && streamed)) return;
      report(`${why} ${r.url()}`);
    });
    await use(problems);
    expect(problems).toEqual([]);
  }, { auto: true }],
});
export { expect };

export const panel = (page: Page) => page.locator('#panel');
/** Open a view the way a person does: its tab, else the More menu. */
export async function openView(page: Page, view: string) {
  const tab = page.locator(`.topbar a[data-view="${view}"], .bottombar a[data-view="${view}"]`).filter({ visible: true });
  if (!(await tab.count())) await moreButton(page).click();
  await page.locator(`a[data-view="${view}"]`).filter({ visible: true }).first().click();
}
export const moreButton = (page: Page): Locator => page.locator('.nav-more').filter({ visible: true });
/** The control that opens a card on the current screen (outside the panel). */
export const cardOpener = (page: Page, id: string) => page.locator(`#main [data-action="select"][data-id="${id}"]`).first();
/** Fill the login the board asks for on the first change. */
export async function logIn(page: Page) {
  const dialog = page.locator('dialog.login');
  await dialog.getByRole('textbox').fill(HUMAN_PASS);
  await dialog.locator('button[type="submit"]').click();
  await expect(dialog).toHaveCount(0);
}
