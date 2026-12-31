// What this browser remembers (localStorage), safe when storage is off. The only place that touches localStorage in the app.
/** @param {string} k */
export function stored(k) { try { return localStorage.getItem(k); } catch { return null; } }
/** @param {string} k @param {string} v */
export function store(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode: keep it for this page only */ } }
/** @param {string} k */
function forget(k) { try { localStorage.removeItem(k); } catch { /* no storage: nothing to remove */ } }
/** View state saved under the 1.0.0 key names (gb.*) moves to dasks.* once, so nobody loses their scope and folds. */
for (const k of ['expanded', 'scope', 'mode']) {
  const old = stored(`gb.${k}`);
  if (old === null) continue;
  if (stored(`dasks.${k}`) === null) store(`dasks.${k}`, old);
  forget(`gb.${k}`);
}
