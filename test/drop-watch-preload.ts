// Loaded with `node --import` into a board server under test: fs.watch still returns a watcher, but it never reports an
// event, the way macOS FSEvents drops them on a busy machine.
import fs from 'node:fs';
import { EventEmitter } from 'node:events';

(fs as any).watch = () => Object.assign(new EventEmitter(), { close() {}, ref() { return this; }, unref() { return this; } });
