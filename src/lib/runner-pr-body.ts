// The text of a runner's draft PR: the summary, open findings and the `## Follow-ups` section a later run replaces.

/** The `## Follow-ups` section of a PR body, one list item per finding. */
export function followUpSection(lines: string[]): string {
  return ['## Follow-ups', '', ...lines.map((l) => `- ${l.replace(/^[-*]\s+/, '').replace(/\n\s*/g, ' ')}`)].join('\n');
}

/** A PR body with its `## Follow-ups` section replaced, or added at the end. */
export function withFollowUps(body: string, lines: string[]): string {
  const section = followUpSection(lines);
  const at = body.search(/^## Follow-ups[ \t]*$/m);
  if (at < 0) return `${body.trimEnd()}\n\n${section}\n`;
  const rest = body.slice(at + 1);
  const next = rest.search(/^## /m);
  return `${body.slice(0, at)}${section}\n${next < 0 ? '' : `\n${rest.slice(next)}`}`;
}

/** The PR body with these follow-ups, or null when the body already says exactly that (trailing whitespace aside: `gh`
 *  prints the body with a newline): an unchanged PR costs no edit call. */
export function followUpsEdit(body: string, lines: string[]): string | null {
  const next = withFollowUps(body, lines);
  return next.trimEnd() === body.trimEnd() ? null : next;
}

/** The line, unseen on the page, by which a run knows the PR it opened. It names no run of the board. */
const markLine = (mark: string) => `<!-- dasks-runner-pr: ${mark} -->`;
export const isMarked = (body: string, mark: string): boolean => body.includes(markLine(mark));
/** Did a runner write this body for the card, in this run or an earlier one? */
export const isRunnerBody = (body: string, card: string): boolean => body.replaceAll('\r\n', '\n').includes(`Card: ${card} (Dasks)\nReview: `);

/** A runner PR's body: open findings first when any are left, follow-ups in their own section. `mark`: of the run that opens it. */
export function prBody(o: { summary: string; card: string; note: string; open: string[]; blocked: boolean; followUps: string[]; skipped?: string[]; actor: string; mark?: string }): string {
  const open = o.open.length ? [o.blocked ? 'Not clean after the last review pass; this PR stays a draft. Open findings:' : 'Findings still to check:', ...o.open.map((l) => '  ' + l), ''] : [];
  return [...open, o.summary, '', `Card: ${o.card} (Dasks)`, `Review: ${o.note}.`, ...(o.mark ? [markLine(o.mark)] : []), '',
    ...(o.followUps.length ? [followUpSection(o.followUps), ''] : []),
    ...(o.skipped?.length ? ['Not done, skipped for you to do:', ...o.skipped.map((s) => `- ${s}`), ''] : []),
    `Opened by the Dasks runner (${o.actor}) as a draft. Merging is the user's call.`].join('\n');
}
