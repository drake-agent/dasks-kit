// What every write handler shares: the request as the dispatcher (task-writes.ts) passes it on, the checks most card
// routes start with, and the reply that carries a card.
import http from 'node:http';
import { type Body, versionOf } from '../lib/bodies.ts';
import { type Task } from '../lib/schema.ts';
import { HttpError } from '../lib/write-commit.ts';
import { rawActor, setWarningHeader } from './access.ts';
import { publicTask } from './card-view.ts';
import { send } from './http.ts';
import { pageReply } from './page-reply.ts';

/** One accepted write: origin, token scope and run fence are checked (writes.ts), the body is a JSON object. */
export interface WriteRequest { req: http.IncomingMessage; res: http.ServerResponse; actor: string; body: Body }
/** Answers one route; `m` is the route's path match. A thrown HttpError is the reply too (server.ts onRequest). */
export type WriteHandler = (w: WriteRequest, m: RegExpExecArray) => unknown;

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
  return send(res, status, pageReply('POST /api/tasks/:id', warnings.length ? { ...publicTask(t), warnings } : publicTask(t)));
}
