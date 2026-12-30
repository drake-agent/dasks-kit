// Card handoff (docs/cards.md "Handoff"): what a teammate or agent picking a card up needs to know, computed on read.
//   work_summary   the handoff summary, and whether what it was written against still holds (work-summary.ts)
//   handoff_delta  what changed since the last agent, what still blocks the card, and who is next (handoff-delta.ts)
// This is the door the board's routes and writers use; each part lives in its own module.
export { buildWorkSummary } from './work-summary.ts';
export { buildHandoffDelta, dependencies, MAX_CHANGES } from './handoff-delta.ts';
export { summaryAnchorFile } from './summary-anchor.ts';
export { anchorRelPath, askDecision, readAnchor, readCardFacts } from './handoff-facts.ts';
export { HIDDEN_ROW } from './handoff-log.ts';
export { parseOptionalVersion, sameSha } from './handoff-values.ts';
export type * from './handoff-types.ts';
