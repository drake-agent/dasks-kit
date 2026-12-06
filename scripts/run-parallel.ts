// Runs commands concurrently, streaming the last command live while buffering side commands so output never interleaves.
// Usage: node scripts/run-parallel.ts <cmd1> [<cmd2> ...]
import { spawn } from 'node:child_process';

const cmds = process.argv.slice(2);
if (cmds.length === 0) {
  process.stderr.write('usage: node scripts/run-parallel.ts <cmd>...\n');
  process.exit(2);
}

const primary = cmds[cmds.length - 1];
const sides = cmds.slice(0, -1);

function runBuffered(cmd: string): Promise<{ cmd: string; code: number; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ cmd, code: code ?? 1, out }));
  });
}

function runStreaming(cmd: string): Promise<number> {
  return new Promise((resolve) => {
    const p = spawn(cmd, { shell: true, stdio: 'inherit' });
    p.on('close', (code) => resolve(code ?? 1));
  });
}

const sidePromises = sides.map(runBuffered);
const primaryCode = await runStreaming(primary);
const sideResults = await Promise.all(sidePromises);

let exitCode = primaryCode;
for (const r of sideResults) {
  if (r.out) process.stderr.write(r.out);
  if (r.code !== 0 && exitCode === 0) exitCode = r.code;
}
process.exit(exitCode);
