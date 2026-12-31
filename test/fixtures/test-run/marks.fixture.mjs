// One test of each kind, for the counts of scripts/test-run.ts (test/test-run.test.ts).
import { describe, test } from 'node:test';
test('passes', () => {});
test('skipped', { skip: 'not here' }, () => { throw new Error('never runs'); });
test('to do', { todo: true }, () => { throw new Error('expected'); });
describe('a suite', () => { test('inside', () => {}); });
