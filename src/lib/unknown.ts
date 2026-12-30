// Reading values whose type nobody vouches for: whatever was thrown, and JSON or YAML from a file, a process or the network.

/** A value with keys: an object that is no list. Its fields are still unknown. */
export type Fields = Record<string, unknown>;
export const isFields = (v: unknown): v is Fields => typeof v === 'object' && v !== null && !Array.isArray(v);
/** The value's fields; none when it has no keys, so a missing or malformed value reads as an empty one. */
export const fieldsOf = (v: unknown): Fields => (isFields(v) ? v : {});
/** The entries of a list; none when the value is no list. */
export const listOf = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
/** JSON.parse, its result as unknown as it is. */
export const parseJson = (text: string): unknown => JSON.parse(text);

const fieldOf = (e: unknown, name: string): unknown => (typeof e === 'object' && e !== null ? Reflect.get(e, name) : undefined);
/** What a thrown value says: an error's message, else the value as text. */
export function messageOf(e: unknown): string {
  const message = fieldOf(e, 'message');
  return typeof message === 'string' ? message : String(e);
}
/** The code of a system or child-process error (ENOENT, ETIMEDOUT); undefined when it has none. */
export function codeOf(e: unknown): string | undefined {
  const code = fieldOf(e, 'code');
  return typeof code === 'string' ? code : undefined;
}
/** The number in `status` (an HTTP status, a child's exit code); undefined when there is none. */
export function statusOf(e: unknown): number | undefined {
  const status = fieldOf(e, 'status');
  return typeof status === 'number' ? status : undefined;
}
/** What a failed child process wrote to stderr; '' when the error carries none. */
export const stderrOf = (e: unknown): string => String(fieldOf(e, 'stderr') ?? '');
/** What a failed child process said: its stderr, else its stdout, else the error's message. */
export const outputOf = (e: unknown): string => (stderrOf(e) || String(fieldOf(e, 'stdout') || messageOf(e))).trim();
