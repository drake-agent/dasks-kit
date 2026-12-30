// What every write handler shares: the request as the dispatcher (task-writes.ts) passes it on, the checks most card
// routes start with, and the reply that carries a card.
import http from 'node:http';
import { type Body, versionOf } from '../lib/bodies.ts';
import { type Task } from '../lib/schema.ts';
import { HttpError } from '../lib/write.ts';
import { rawActor, setWarningHeader, taskOrThrow } from './access.ts';
import { safeDecode, send } from './http.ts';
import { board, publicTask } from './runtime.ts';

/** One accepted write: origin, token scope and run fence are checked (writes.ts), the body is a JSON object. */
export interface WriteRequest { req: http.IncomingMessage; res: http.ServerResponse; actor: string; body: Body }
/** Answers one route; `m` is the route's path match. A thrown HttpError is the reply too (server.ts onRequest). */
export type WriteHandler = (w: WriteRequest, m: RegExpExecArray) => unknown;

/** The card id of a path segment; 400 when it is not one. */
export function cardIdOf(segment: string): string {
  const id = safeDecode(segment);
  taskOrThrow(id);
  return id;
}
/** The board's card of that id; 404 when there is none. */
export function boardCard(id: string): Task {
  const card = board.tasks.find((t) => t.id === id);
  if (!card) throw new HttpError(404, 'not found');
  return card;
}
/** The writer the request names itself; 400 when it names none (`what`: the write, as the error says it). */
export function namedWriter(req: http.IncomingMessage, what: string): string {
  const who = rawActor(req);
  if (!who) throw new HttpError(400, `${what} must name its writer (X-Dasks-Actor)`);
  return who;
}
/** Split the optional expected_version off a body. */
export function versioned(body: Body): { expectedVersion: number | undefined; fields: Body } {
  const { expected_version, ...fields } = body;
  return { expectedVersion: versionOf(expected_version), fields };
}
/** The written card as the board serves it, with the write's warnings (header and field) when it has any. */
export function sendCard(res: http.ServerResponse, status: number, t: Task, warnings: string[]) {
  setWarningHeader(warnings, res);
  return send(res, status, warnings.length ? { ...publicTask(t), warnings } : publicTask(t));
}
