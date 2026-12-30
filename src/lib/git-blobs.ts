// Many blobs (`<sha>` or `<rev>:<path>`) in ONE git process (`cat-file --batch`), not one process per file.
import { execFileSync } from 'node:child_process';

/** Each spec -> its text; null for one that is missing (an added or deleted file, the root commit's parent) or no blob. */
export function readBlobs(repo: string, specs: string[], timeoutMs: number): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const uniq = [...new Set(specs)].filter((x) => !/[\r\n]/.test(x));
  if (!uniq.length) return out;
  const buf = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input: uniq.join('\n') + '\n', maxBuffer: 512 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL' });
  let pos = 0;
  for (const spec of uniq) {
    const nl = buf.indexOf(10, pos);
    const header = buf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!m) { out.set(spec, null); continue; } // "<spec> missing"
    const size = Number(m[2]);
    out.set(spec, m[1] === 'blob' ? buf.subarray(pos, pos + size).toString('utf8') : null);
    pos += size + 1;
  }
  return out;
}
