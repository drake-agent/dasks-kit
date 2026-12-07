// One credential shape list: lessons, card messages, outcome lines and the redactor all know the same vendor keys,
// xAI and Google API keys included. Every sample is built from parts at run time and is obviously fake, so no secret
// scanner reads a whole key in this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksSecret as lessonSecret } from '../src/lib/lessons.ts';
import { looksSecret as messageSecret } from '../src/lib/messages.ts';
import { looksLikeToken } from '../src/lib/outcome.ts';
import { redact } from '../src/lib/redact.ts';
import { hasKeyShape } from '../src/lib/secret-shapes.ts';

const fake = (...parts: string[]) => parts.join('');
const SAMPLES: Record<string, string> = {
  xai: fake('xa', 'i-', 'FAKE', 'fake'.repeat(5), '0000'),
  google: fake('AI', 'za', 'FAKE', 'fake'.repeat(7), '000'),
  gitlab: fake('gl', 'pat-', 'FAKE', 'fake'.repeat(5)),
  huggingface: fake('h', 'f_', 'FAKE', 'fake'.repeat(8)),
  slackApp: fake('xa', 'pp-1-A0123456789-', '1234567890123-', 'fake'.repeat(8)),
};

test('every credential check refuses or masks each shared shape, xAI and Google keys included', () => {
  for (const [name, key] of Object.entries(SAMPLES)) {
    const text = `the call used ${key} and failed`;
    assert.ok(hasKeyShape(text), `${name}: shared list`);
    assert.ok(lessonSecret(text), `${name}: lessons`);
    assert.ok(messageSecret(text), `${name}: messages`);
    assert.ok(looksLikeToken(text), `${name}: outcome lines`);
    assert.ok(!redact(text).includes(key), `${name}: redactor`);
  }
});

test('plain prose is not a key', () => {
  for (const text of ['xai-style naming is fine', 'the AIza prefix is how Google keys start', 'see data/job-outcomes/2026-10-18/RESULT.md']) {
    assert.ok(!hasKeyShape(text), text);
    assert.ok(!lessonSecret(text), text);
  }
});
