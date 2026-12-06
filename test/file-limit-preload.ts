import fs from 'node:fs';

// Holds --test-timeout per test file on every Node version (newer Node applies it per test only).
const flag = process.execArgv.findLast((a) => a.startsWith('--test-timeout='));
const ms = Number(flag?.slice('--test-timeout='.length));

if (ms > 0) {
  setTimeout(() => {
    process.stderr.write(`test timed out after ${ms}ms: whole file ${process.argv[1]}\n`);
    process.exit(1);
  }, ms).unref();
}

// Server times carry this machine's offset; the suite runs in UTC so stamps agree on every machine (a test that is about
// another zone sets its own).
process.env.TZ = 'UTC';
// The installer refuses a Node without its security fixes; the suite must also run on one (node-floor.test.ts tests that).
process.env.DASKS_ALLOW_UNPATCHED_NODE = '1';

// Skip hardware APFS disk flushes in throwaway test repos so parallel workers do not serialize on the disk barrier.
// Still validates the fd (EBADF behaves identically) and leaves fs.fsyncSync patchable for test/atomic-write.test.ts.
if (process.env.DASKS_TEST_REAL_FSYNC !== '1') {
  (fs as { fsyncSync: (fd: number) => void }).fsyncSync = (fd: number) => { fs.fstatSync(fd); };
}
