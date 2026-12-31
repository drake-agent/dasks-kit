// Whether the board's answer to a write shows that this very write was made: a proxy or a cache can answer 200 with anything, an
// earlier answer too. The one place for these rules, for the board page and /asks. Pure: no DOM, no requests, no state, no imports.
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
/** Whether `card`, the board's answer to a write of card `id` at `version`, is that card after a change: each one makes a
 *  new version. */
const versioned = (card, id) => card.id === id && Number.isSafeInteger(card.version) && card.version >= 0;
const isNewer = (card, id, version) => versioned(card, id) && card.version > (version ?? 0);
/** What a card write sends beside the fields it sets. */
const NOT_FIELDS = ['expected_version', 'if_status', 'reopen', 'note'];
/** Whether `card`, the board's answer to an edit of card `id` at `version`, shows the fields `sent`: a newer version with these
 *  values, or this version when it had them all and there was nothing to change. The board keeps the text as it was typed, and
 *  names a cleared field too, as '': one that is missing says nothing. Only
 *  a card that closes may be stored otherwise: its lane goes, and one that is still to be checked where it runs waits in
 *  review for that instead of being done (src/lib/card-update.ts). */
export function showsEdit(card, id, version, sent) {
  const same = versioned(card, id) && card.version === (version ?? 0) && !sent.note;
  if (!same && !isNewer(card, id, version)) return false;
  const waits = sent.status === 'done' && card.status === 'review' && card.lane === 'live-check';
  const closed = waits || (['done', 'cancelled'].includes(sent.status) && card.status === sent.status && card.lane === 'none');
  return Object.keys(sent).every((k) => NOT_FIELDS.includes(k) || card[k] === sent[k] || (k === 'status' && waits) || (k === 'lane' && closed));
}
/** Whether `card`, the board's answer to a comment on card `id` at `version`, shows it: a newer version whose notes hold
 *  "- <time> <who>: <note>". The board writes a note on one line and cuts that line at 500 characters. */
export function showsNote(card, id, version, note) {
  if (!isNewer(card, id, version)) return false;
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
const named = (v) => typeof v === 'string' && v.trim() !== '';
/** Whether `sync`, the board's answer to a request for a Slack channel, is of that project and channel. One that was asked
 *  for before comes back as it stands. */
export const showsSync = (sync, sent) => named(sync?.id) && sync.project_id === sent.project_id && sync.slack_channel === sent.slack_channel;
/** Whether `answer` is the board's to the very delegation `sent` of card `id`: it names that request, and a run of its card and
 *  provider. The instructions are not compared: the board hides credentials in them and cuts them. */
export const showsRun = ({ run, client_request_id }, id, sent) => client_request_id === sent.client_request_id && named(run?.id) && run.card_id === id && run.provider === sent.provider;
/** Whether `card`, the board's answer to lifting the Spec block of card `id` at `version`, shows it lifted: the board always
 *  names the state the spec is in then. */
export const showsUnblocked = (card, id, version) => isNewer(card, id, version) && ['none', 'draft', 'ready'].includes(card.spec_state);
/** A field of a goal, milestone or north star as the board stores it: the done criteria are trimmed lines, the rest is kept as typed. */
export const norm = (k, v) => (k === 'done_criteria' ? String(v).split('\n').map((x) => x.trim()).filter(Boolean).join('\n') : String(v));
/** Whether `board`, read after the save, has the fields `sent` on its `node`: the answer to that edit is a bare ok, which an old answer
 *  is as well. No when it is older than the board the page had at the save (`since`, by the board's own clock), or does not name a
 *  field: a cleared one is there, and empty. */
export const showsNode = (board, node, sent, since) => Date.parse(board.now) >= Date.parse(since) && Object.entries(sent).every(([k, v]) =>
  (k === 'done_criteria' ? Array.isArray(node[k]) && norm(k, node[k].join('\n')) === norm(k, v) : typeof node[k] === 'string' && node[k] === norm(k, v)));
/** Whether `data`, the board's answer to `sent` on the question of `card`, shows this very answer recorded, with the `effect` its
 *  choice names (undefined: none that is known), and the card moved on by it. The board may also say 200 with an earlier answer to
 *  the question, of another choice. */
export function showsAnswer({ effect: done, ask, task }, card, sent, effect) {
  const got = ask?.answer, version = typeof task?.version === 'string' && /^\d+$/.test(task.version) ? Number(task.version) : task?.version;
  return effect !== undefined && done === effect && ask?.id === sent.ask && got?.effect === effect && got.choice === sent.choice
    && (got.comment ?? '') === (sent.comment ?? '') && task?.id === card && Number.isSafeInteger(version) && version > sent.revision;
}
