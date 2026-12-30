// Card text as people read it: log lines folded, links as their text, machine paths cut. Pure: no DOM, no state.
/** Markdown links show their text (a link cut off at the end too). Display only: the stored card is never changed. */
export const readable = (text) => String(text ?? '').replace(/\[([^\]\n]+)\]\((?:[^()\s]|\([^()\s]*\))+\)/g, '$1').replace(/\[([^\]\n]+)\]\([^)\s]*$/, '$1');
/** A whitespace-free path that is not a URL: starts with /, ~/, ./ or ../, or has a / and ends in a file extension. */
const isPathToken = (w) => !/\s/.test(w) && !/^https?:\/\//.test(w) && (/^(?:\/|~\/|\.\.?\/)/.test(w) || (w.includes('/') && /\.[A-Za-z0-9]{1,5}$/.test(w)));
/** A line a machine wrote, not a person: "RESULT …"/"STATUS …"-style words, a lone path or "key: path", an
 *  "$ " command or a timestamp with seconds. A sentence that only mentions a path is not one. */
export function isLogLine(line) {
  // a board note line ("- 2026-01-15 08:18 codex@desktop: RESULT: …") is judged by what comes after its prefix
  const s = String(line ?? '').trim().replace(/^-\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}\s+[^:\s]{1,40}:\s*/, '');
  if (!s) return false;
  const kv = /^https?:\/\//.test(s) ? null : /^[a-z][a-z0-9_-]*:\s*(\S+)$/.exec(s); // a URL is not "key: path"
  return /^(?:RESULT|STATUS|VERDICT|ERROR|FAILED|FAIL|QUEUED|BLOCKED|NEEDS-SPEC|NEEDS-EVIDENCE)\b/.test(s)
    || (kv !== null && isPathToken(kv[1])) || isPathToken(s)
    || s.startsWith('$ ') || /^\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/.test(s);
}
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
/** Whether `card`, the board's answer to a comment on card `id` at `version`, shows it: a newer version whose notes hold
 *  "- <time> <who>: <note>". The board writes a note on one line and cuts that line at 500 characters. */
export function showsNote(card, id, version, note) {
  if (card.id !== id || !(Number(card.version) > Number(version ?? 0))) return false;
  const said = oneLine(note);
  return String(card.body ?? '').split('\n').some((line) => {
    const m = /^- \d{4}-\d{2}-\d{2} \d{2}:\d{2} [^:\s]+: (.+)$/.exec(line.trimEnd());
    if (!m) return false;
    const kept = oneLine(m[1]);
    return kept === said || (line.length >= 500 && said.startsWith(kept.slice(0, -1))); // the cut may split a character
  });
}
/** Whether `project`, the board's answer to a proposal, is the one `sent`: its id, title, purpose and repository. */
export const showsProposal = (project, sent) => !!project && ['id', 'title', 'why', 'repo'].every((k) => oneLine(project[k]) === oneLine(sent[k]));
/** Text without its log lines: { plain (the other lines, trimmed), hidden (how many lines were dropped) }. */
export function foldLog(text) {
  const lines = String(text ?? '').split('\n');
  const kept = lines.filter((l) => !isLogLine(l));
  return { plain: kept.join('\n').trim(), hidden: lines.length - kept.length };
}
/** One line that says what a card is about: its now line (unless it is a log line), else the user's quoted words in its
 *  "## Why" section, else ''. At most 160 characters. */
export function cardLead(x) {
  const now = String(x?.now ?? '').trim();
  let lead = now && x.now_lint !== 'log' && !isLogLine(now) ? now : '';
  if (!lead) {
    const lines = String(x?.body ?? '').split('\n');
    const start = lines.findIndex((l) => l.trimEnd() === '## Why');
    if (start >= 0) {
      const end = lines.findIndex((l, i) => i > start && l.startsWith('## '));
      const why = lines.slice(start + 1, end < 0 ? lines.length : end);
      const from = why.findIndex((l) => l.startsWith('>'));
      if (from >= 0) {
        const to = why.findIndex((l, i) => i > from && !l.startsWith('>'));
        lead = readable(why.slice(from, to < 0 ? why.length : to).map((l) => l.trimEnd().replace(/^> ?/, '')).join(' ')).trim();
      }
    }
  }
  return lead.length > 160 ? `${lead.slice(0, 159)}…` : lead;
}
/** The first line of a card's result once its log lines are folded, else ''. */
export function resultLine(x) {
  return foldLog(x?.result).plain.split('\n')[0].trim();
}
export const firstLine = (s) => String(s || '').split('\n').find((l) => l.trim()) || '';
/** "… PR https://github.com/o/r/pull/12 …" reads as "… PR o/r#12 …" in one-line summaries. */
const shortPrs = (s) => String(s || '').replace(/https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\S*/g, '$1#$2');
/** A result line in people's words: "human (claude): PR owner/repo#86 …" reads "Claude · PR owner/repo#86 …" (the agent
 *  by name). */
export const plainResult = (s) => shortPrs(s).replace(/^((?:human \((?:claude|codex)\):\s*)?)result:\s*/i, '$1').replace(/^human \((claude|codex)\):\s*/i, (_, a) => `${a[0].toUpperCase()}${a.slice(1).toLowerCase()} · `)
  // A result line reads as a sentence: no "result:" label (stripped above, also after the agent name), a machine path shows its last part ("…/x.md"), and a PR ref
  // said twice ("dasks#81 merged dasks#81") is said once.
  .replace(/\S+/g, shortPath).replace(/^(.*\S)\s+(\S+)\s*$/, (all, head, last) => (sameRefBefore(head, last) ? head : all));
/** One word of a result line: a machine path shows its last part ("…/x.md"); a URL (anything with "://") stays whole. */
const shortPath = (w) => (w.includes('://') ? w : w.replace(/(?<![^(['"`])(?:~|\/(?:Users|home|private|tmp|var|opt))\/[^)'"`,]+/g, (m) => `…/${m.split('/').filter(Boolean).pop()}`));
/** The line's last word is a PR ref the line already said, as a whole word (not dasks#810 vs dasks#81, not
 *  other/dasks#81 vs dasks#81). Word by word, so a long line costs one pass. */
const sameRefBefore = (head, last) => /^[\w.-]+#\d+$/.test(last) && head.split(/\s+/).some((w) => bare(w) === last);
/** A word without the brackets and quotes around it and the punctuation after it ("(dasks#81)," → "dasks#81"), in one pass from each end. */
function bare(w) {
  const open = '([{"\'`', close = ')]}"\'`.,;:'; // a leading dot belongs to the name (.github#81 is not github#81)
  let i = 0, j = w.length;
  while (i < j && open.includes(w[i])) i++;
  while (j > i && close.includes(w[j - 1])) j--;
  return w.slice(i, j);
}
