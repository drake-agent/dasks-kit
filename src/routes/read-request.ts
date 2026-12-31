// What every read handler shares: the request as the dispatcher (reads.ts) passes it on, and the path and query parts more
// than one route reads.
import http from 'node:http';
import { goalIdsOf, type Task } from '../lib/schema.ts';
import { unknownGoals } from '../lib/task-reads.ts';
import { assertProject } from '../lib/views.ts';
import { HttpError } from '../lib/write-commit.ts';
import { safeDecode } from './http.ts';
import { board, specIndex } from './runtime.ts';
import { boardCard, cardIdOf } from './access.ts';
import { shownSpecState } from './card-view.ts';

/** One read. `member`: the human whose login session the request carries, null for none. */
export interface ReadRequest { req: http.IncomingMessage; res: http.ServerResponse; url: URL; member: string | null }
/** Answers one route; `m` is the route's path match. A thrown HttpError is the reply too (server.ts onRequest). */
export type ReadHandler = (r: ReadRequest, m: RegExpExecArray) => unknown;

/** The board's card of a path segment; 400 when it is no card id, 404 when there is none. */
export const cardOf = (segment: string): Task => boardCard(cardIdOf(segment));
/** The project id of a path segment; 404 when the board has no such project. */
export function projectOf(segment: string): string {
  const app = safeDecode(segment);
  assertProject(board, app);
  return app;
}

/** ?name=a,b as a list; null when it is absent or empty. */
export function listParam(q: URLSearchParams, name: string): string[] | null {
  const v = q.get(name);
  return v ? v.split(',').map((s) => s.trim()).filter(Boolean) : null;
}
/** ?name=1|0|true|false; null when absent, 400 for anything else. */
export function flagParam(q: URLSearchParams, name: string): boolean | null {
  const v = q.get(name);
  if (v !== null && !['0', '1', 'true', 'false'].includes(v)) throw new HttpError(400, `${name} must be 1 or 0`);
  return v === null ? null : v === '1' || v === 'true';
}
/** ?status=a,b, each one of `known`; null when absent. */
export function statusParam(q: URLSearchParams, known: readonly string[]): string[] | null {
  const want = listParam(q, 'status');
  if (want && !want.every((s) => known.includes(s))) throw new HttpError(400, `status must be ${known.join('|')}`);
  return want;
}
/** Refuses a ?goal= that names a goal this board does not have (400, with the ones it has). */
export function knownGoals(q: URLSearchParams): void {
  const goals = goalIdsOf(board), bad = unknownGoals(q, goals);
  if (bad.length) throw new HttpError(400, `unknown goal ${bad.join(', ')}`, { goals });
}
/** A card's spec state and author as committed, for the ready lists. */
export function specFactsOf(t: Task) {
  const facts = specIndex.facts.get(t.id);
  return { spec_state: shownSpecState(t.id), spec_by: facts?.spec_by ?? null };
}
