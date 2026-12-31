// The server's end of public/contracts.js: what a page reads of an answer is written down there once, and an answer that lacks
// it, or has it as another type, does not compile.
import type { ROUTES } from '../../public/contracts.js';
import type { ShapeOf } from '../../public/board-types.ts';

type Routes = typeof ROUTES;
/** `body` as the answer to `route`. It may say more than the pages read: agents and the CLI read the same routes. */
export const pageReply = <R extends keyof Routes, B extends ShapeOf<Routes[R]>>(_route: R, body: B): B => body;
