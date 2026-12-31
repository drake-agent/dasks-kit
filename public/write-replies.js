// Whether the board's answer to a write shows that this very write was made: a proxy or a cache can answer 200 with anything, an
// earlier answer too. The one place for these rules, for the board page and /asks. Pure: no DOM, no requests, no state, no imports.
/** @import { Board, CardEdit, CardReply, Reply, SlackSync } from './board-types.ts' */
/** A card as an answer has it, whatever its fields hold.
 *  @typedef {{ [K in keyof CardReply]?: unknown }} AnyCard */
/** The version a write was made at; 0 when the card had none yet.
 *  @typedef {number | string | undefined} Version */
/** @param {unknown} s */
const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
/** Whether `card`, the board's answer to a write of card `id` at `version`, is that card after a change: each one makes a
 *  new version.
 *  @type {(card: AnyCard, id: string) => card is AnyCard & { version: number }} */
const versioned = (card, id) => card.id === id && Number.isSafeInteger(card.version) && Number(card.version) >= 0;
/** @type {(card: AnyCard, id: string, version: Version) => boolean} */
const isNewer = (card, id, version) => versioned(card, id) && card.version > Number(version ?? 0);
/** What a card write sends beside the fields it sets. */
const NOT_FIELDS = ['expected_version', 'if_status', 'reopen', 'note'];
/** Whether `card`, the board's answer to an edit of card `id` at `version`, shows the fields `sent`: a newer version with these
 *  values, or this version when it had them all and there was nothing to change. The board keeps the text as it was typed, and
 *  names a cleared field too, as '': one that is missing says nothing. Only
 *  a card that closes may be stored otherwise: its lane goes, and one that is still to be checked where it runs waits in
 *  review for that instead of being done (src/lib/card-update.ts).
 *  @param {AnyCard} card @param {string} id @param {Version} version @param {CardEdit} sent */
export function showsEdit(card, id, version, sent) {
  const same = versioned(card, id) && card.version === (version ?? 0) && !sent.note;
  if (!same && !isNewer(card, id, version)) return false;
  const waits = sent.status === 'done' && card.status === 'review' && card.lane === 'live-check';
  const closed = waits || ((sent.status === 'done' || sent.status === 'cancelled') && card.status === sent.status && card.lane === 'none');
  return Object.entries(sent).every(([k, v]) => NOT_FIELDS.includes(k) || Reflect.get(card, k) === v || (k === 'status' && waits) || (k === 'lane' && closed));
}
/** Whether `card`, the board's answer to a comment on card `id` at `version`, shows it: a newer version whose notes hold
 *  "- <time> <who>: <note>". The board writes a note on one line and cuts that line at 500 characters.
 *  @param {AnyCard} card @param {string} id @param {Version} version @param {string} note */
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
/** Whether `project`, the board's answer to a proposal, is the one `sent`: its id, title, purpose and repository.
 *  @param {Reply<'POST /api/projects'>['project']} project @param {{ id: string, title: string, why: string, repo?: string }} sent */
export const showsProposal = (project, sent) => oneLine(project.id) === oneLine(sent.id) && oneLine(project.title) === oneLine(sent.title)
  && oneLine(project.why) === oneLine(sent.why) && oneLine(project.repo) === oneLine(sent.repo);
/** Whether `sync`, the board's answer to a request for a Slack channel, is of that project and channel. One that was asked
 *  for before comes back as it stands.
 *  @param {Pick<SlackSync, 'project_id' | 'slack_channel'>} sync @param {Pick<SlackSync, 'project_id' | 'slack_channel'>} sent */
export const showsSync = (sync, sent) => sync.project_id === sent.project_id && sync.slack_channel === sent.slack_channel;
/** Whether `project`, the board's answer to approving or archiving it at `version`, is that project after it: each decision makes
 *  the next version, so an answer to an earlier one does not count. Where it stands now is contracts.js' to check.
 *  @param {Reply<'POST /api/projects/x/approve'>['project']} project @param {string} id @param {number} version */
export const showsDecided = (project, id, version) => project.id === id && project.version === version + 1;
/** Whether `record`, the board's answer to a request for a token, is of a token for that agent and project ('' for all).
 *  @param {Reply<'POST /api/team/tokens'>['record']} record @param {{ agent: string, project_scope: string }} sent */
export const showsToken = (record, sent) => record.agent_name === sent.agent && record.project_scope === sent.project_scope;
/** Whether `message`, the board's answer to a chat message, is the one just `sent` and not one from before (`last`: the newest
 *  the page had when it was sent). The board trims a message and keeps its line breaks as \n (src/lib/captain.ts).
 *  @param {Reply<'POST /api/captain/chat'>} message @param {string} sent @param {number} last */
export const showsMessage = (message, sent, last) => message.seq > last && message.text === sent.replace(/\r\n?/g, '\n').trim();
/** Whether `answer` is the board's to the very delegation `sent` of card `id`: it names that request, and a run of its card and
 *  provider. The instructions are not compared: the board hides credentials in them and cuts them.
 *  @param {Reply<'POST /api/tasks/x/delegate'>} answer @param {string} id @param {{ client_request_id: string, provider: string }} sent */
export const showsRun = ({ run, client_request_id }, id, sent) => client_request_id === sent.client_request_id && run.card_id === id && run.provider === sent.provider;
/** Whether `card`, the board's answer to lifting the Spec block of card `id` at `version`, shows it lifted: the board always
 *  names the state the spec is in then.
 *  @param {AnyCard} card @param {string} id @param {Version} version */
export const showsUnblocked = (card, id, version) => isNewer(card, id, version) && ['none', 'draft', 'ready'].some((s) => s === card.spec_state);
/** A field of a goal, milestone or north star as the board stores it: the done criteria are trimmed lines, the rest is kept as typed.
 *  @param {string} k @param {unknown} v */
export const norm = (k, v) => (k === 'done_criteria' ? String(v).split('\n').map((x) => x.trim()).filter(Boolean).join('\n') : String(v));
/** Whether `board`, read after the save, has the fields `sent` on its `node`: the answer to that edit is a bare ok, which an old answer
 *  is as well. No when it is older than the board the page had at the save (`since`, by the board's own clock), or does not name a
 *  field: a cleared one is there, and empty.
 *  @param {Pick<Board, 'now'>} board @param {object | null | undefined} node @param {Record<string, string>} sent @param {string} since */
export const showsNode = (board, node, sent, since) => Date.parse(board.now) >= Date.parse(since) && !!node && Object.entries(sent).every(([k, v]) => {
  /** @type {unknown} */
  const has = Reflect.get(node, k);
  return k === 'done_criteria' ? Array.isArray(has) && norm(k, has.join('\n')) === norm(k, v) : typeof has === 'string' && has === norm(k, v);
});
/** Whether `data`, the board's answer to `sent` on the question of `card`, shows this very answer recorded, with the `effect` its
 *  choice names (undefined: none that is known), and the card moved on by it. The board may also say 200 with an earlier answer to
 *  the question, of another choice.
 *  @param {Reply<'POST /api/asks/x/answer'>} answer @param {string} card
 *  @param {{ ask: string, revision: number, choice: string, comment?: string }} sent @param {string | undefined} effect */
export function showsAnswer({ effect: done, ask, task }, card, sent, effect) {
  const got = ask.answer;
  return effect !== undefined && done === effect && ask.id === sent.ask && got.effect === effect && got.choice === sent.choice
    && (got.comment ?? '') === (sent.comment ?? '') && task.id === card && task.version > sent.revision;
}
