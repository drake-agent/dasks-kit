// Real case: `as any` in a route hid a wrong field name until it failed at run time; strict tsc accepts an explicit any.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SRC = path.resolve(import.meta.dirname, '../src');
/** "file:line" of every `any` type written in the source (the syntax tree, so comments, strings and names do not count). */
function explicitAnys(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true), found: string[] = [];
  const visit = (n: ts.Node): void => {
    if (n.kind === ts.SyntaxKind.AnyKeyword) found.push(`${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

test('the check sees every way to write any, and nothing else', () => {
  for (const bad of ['let a: any;', 'f(x as any);', 'const m = new Map<string, any[]>();', 'type T = { k: any } | null;', 'function f(...a: any): void {}', 'const s = `${(x as any).y}`;']) assert.deepEqual(explicitAnys('x.ts', `\n${bad}`), ['x.ts:2'], bad);
  assert.deepEqual(explicitAnys('x.ts', '// x: any\n/** @type {any} */\nconst any = "as any", s = `: any`, o = { any: 1 }; let u: unknown = o.any;'), []);
});

test('production code in src/ writes no explicit any', () => {
  const files = fs.readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  assert.ok(files.includes('server.ts') && files.some((f) => f.startsWith(`lib${path.sep}`)));
  assert.deepEqual(files.flatMap((f) => explicitAnys(`src/${f}`, fs.readFileSync(path.join(SRC, f), 'utf8'))), []);
});
