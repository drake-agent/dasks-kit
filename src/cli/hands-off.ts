// dasks hands-off on|off|status: flip hands-off mode (src/lib/hands-off.ts) in this board's config.json. Run it on the
// board's Mac. The server reads the switch on each request, so no restart is needed.
import fs from 'node:fs';
import path from 'node:path';
import { boardRoot, configFile } from '../lib/config.ts';
import { codeOf, fieldsOf, isFields, messageOf } from '../lib/unknown.ts';

const [cmd] = process.argv.slice(2);
if (!['on', 'off', 'status'].includes(cmd ?? '')) { console.error('usage: dasks hands-off on | off | status'); process.exit(2); }
const file = configFile(boardRoot());
let cfg: unknown = {};
try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); }
catch (e) { if (codeOf(e) !== 'ENOENT') { console.error(`dasks hands-off: cannot read ${file}: ${messageOf(e)}`); process.exit(1); } }
if (!isFields(cfg)) { console.error(`dasks hands-off: ${file} is not a JSON object`); process.exit(1); }
const was = fieldsOf(cfg.hands_off).enabled === true;
if (cmd === 'status') {
  console.log(`hands-off: ${was ? 'on' : 'off'} (${file})`);
} else {
  const on = cmd === 'on';
  if (on !== was) {
    cfg.hands_off = { ...fieldsOf(cfg.hands_off), enabled: on };
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
    fs.renameSync(tmp, file);
  }
  console.log(`hands-off: ${on ? 'on' : 'off'}${on === was ? ' (unchanged)' : ''} (${file}). No server restart needed: the board reads it on each request.`);
}
