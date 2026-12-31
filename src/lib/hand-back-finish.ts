// What a hand-back sends to finish the card: the runner's own words for each field, less the fields the team edited meanwhile
// (src/lib/hand-back-fields.ts says which). It reads and writes nothing itself.
import { TOOL_NAME, type Tool } from './agent-command.ts';
import { type HandBackFields } from './hand-back-fields.ts';
import { samePr } from './pr-status.ts';
import { REVIEW_PASSES } from './review-runs.ts';
import { type PrFate } from './runner-prs.ts';
import { MAX_SUMMARY_LINE } from './schema.ts';
import { FIELD_CAPS } from './task-fields.ts';
import { oneLine } from './write-commit.ts';

/** What the runner has to hand back. `blocked`: the review stopped at the pass limit; `skipped`: steps left for a person;
 *  `fate`: what somebody did with the PR meanwhile. */
export interface HandBackWork { card: string; tool: Tool; pr: string; title: string; summary: string; reviewNote: string; open: string[]; blocked: boolean; skipped: number; fate?: PrFate; hasRethinks: boolean }

/** What the person does next. `link`: the PR the card links once it is in review, '' for none. */
function nextStep({ pr, blocked, skipped, fate, hasRethinks }: HandBackWork, link: string): string {
  const left = skipped ? `Do the ${skipped} step(s) the runner skipped (the card's HUMAN-STEP notes and the PR body). ` : '';
  if (link === '') return `${left}Read the runner's draft PR ${pr}, which this card no longer links: link it here, or close it`;
  if (!samePr(link, pr)) return `${left}Compare the runner's draft PR ${pr} with the PR this card links, and close the one you do not need`;
  if (!blocked && fate === 'merged') return `${left}Check that the merged PR has all of this card, then mark it done`;
  if (!blocked && fate === 'closed') return `${left}Reopen the PR, or say on the card what to build instead and send it back`;
  if (!blocked) return `${left}Read the PR and its checks; merge it or ask for changes`;
  if (hasRethinks) return `Nothing while a rethink card takes it over (the runner's message on this card names it); with none, read the open findings in the PR body, fix the spec or the design, then unblock the card`;
  return 'Read the open findings in the PR body, fix the spec or the design, then unblock the card';
}

/** The body of the finish. `kept`: the fields that stay as the team has them, '' for one they cleared. */
export function finishBody(work: HandBackWork, kept: Partial<HandBackFields>): Record<string, string> {
  const { card, pr, title, summary, reviewNote, open, blocked, skipped, fate } = work, tool = TOOL_NAME[work.tool], link = kept.pr ?? pr;
  const ours: HandBackFields = {
    pr, result: `runner (${work.tool}): PR ${pr}`,
    pr_summary: samePr(link, pr) ? `Draft PR for ${card}: ${summary}` : `The card was linked to this PR while the runner handed back its own draft PR ${pr}`,
    summary: [`Runner build by ${tool}: ${summary}`, `Review: ${reviewNote}`, `Draft PR: ${pr}`, ...(skipped ? [`Not done: ${skipped} skipped step(s) wait for you`] : [])].map((l) => oneLine(l, MAX_SUMMARY_LINE)).join('\n'),
    what: `${fate ? `The runner's PR for this card was ${fate} meanwhile` : 'A draft PR for this card is open'}: ${title}`,
    why: `The runner built the card with ${tool}; ${oneLine(reviewNote, 200)}`,
    do: nextStep(work, link),
    rec: fate === 'merged' ? 'Read the merged diff: it went in before the runner handed it back' : blocked ? `Do not merge: the review is not clean after ${REVIEW_PASSES} passes and gets no third pass` : fate === 'closed' ? 'Find out why the PR was closed before anything is built again' : open.length ? 'Check the findings listed in the PR body before merging' : 'Merge when the checks are green and the diff looks right',
    after: `After the merge, mark the card done (dask done ${card} --pr <url>)`,
  };
  // What the board would refuse as too long is cut here; the PR's body has it whole. (It cuts the context and the note itself.)
  for (const k of ['result', 'pr_summary'] as const) ours[k] = oneLine(ours[k], FIELD_CAPS[k]);
  const names = Object.entries(kept).map(([k, v]) => (v === '' ? `${k} (cleared)` : k));
  const sent = Object.entries(ours).filter(([k]) => !(k in kept) && !(k === 'pr_summary' && link === ''));
  return {
    status: 'review', ...Object.fromEntries(sent), result: kept.result || ours.result, // a finish always takes a result: an edited one is sent back as it is
    note: names.length ? `The runner's draft PR is ${pr}. Kept as edited meanwhile: ${names.join(', ')}. ${reviewNote}` : reviewNote,
  };
}
