import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(import.meta.dirname, '../public');
const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8');
export const appScripts = [...html.matchAll(/<script src="\/(app(?:-[\w-]+)?\.js)" defer><\/script>/g)]
  .map(([, name]) => ({ name, source: fs.readFileSync(path.join(dir, name), 'utf8') }));
export const appSource = appScripts.map(({ source }) => source).join('\n');
