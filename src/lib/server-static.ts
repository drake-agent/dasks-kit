import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type http from 'node:http';
import { gzipSync } from 'node:zlib';
import { acceptsGzip, etagMatches } from './task-reads.ts';

export const STATIC: Record<string, string> = {
  '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/i18n.js': 'i18n.js', '/style.css': 'style.css',
  // The board's modules (public/app.js and what it imports; test/ui-modules.test.ts keeps this list complete).
  '/app-actions.js': 'app-actions.js',
  '/app-activity.js': 'app-activity.js',
  '/app-board.js': 'app-board.js',
  '/app-cards.js': 'app-cards.js',
  '/app-conflicts.js': 'app-conflicts.js',
  '/app-drafts.js': 'app-drafts.js',
  '/app-events.js': 'app-events.js',
  '/app-handoff.js': 'app-handoff.js',
  '/app-home.js': 'app-home.js',
  '/app-html.js': 'app-html.js',
  '/app-lang.js': 'app-lang.js',
  '/app-live.js': 'app-live.js',
  '/app-notices.js': 'app-notices.js',
  '/app-panel.js': 'app-panel.js',
  '/app-project.js': 'app-project.js',
  '/app-review.js': 'app-review.js',
  '/app-rows.js': 'app-rows.js',
  '/app-seen.js': 'app-seen.js',
  '/app-session.js': 'app-session.js',
  '/app-shell.js': 'app-shell.js',
  '/app-state.js': 'app-state.js',
  '/app-storage.js': 'app-storage.js',
  '/app-team.js': 'app-team.js',
  '/app-text.js': 'app-text.js',
  '/contracts.js': 'contracts.js', '/kept.js': 'kept.js', '/write-replies.js': 'write-replies.js', // the other pages use them too
  '/chrome.js': 'chrome.js', '/chrome.css': 'chrome.css', '/done-ticker.js': 'done-ticker.js',
  '/manifest.webmanifest': 'manifest.webmanifest', '/icon.svg': 'icon.svg',
  '/asks': 'asks.html', '/asks.js': 'asks.js', '/user-ask.js': 'user-ask.js', '/asks.css': 'asks.css',
  '/theme-boot.js': 'theme-boot.js',
  '/fleet': 'fleet.html', '/fleet.js': 'fleet.js', '/fleet.css': 'fleet.css',
};
export const MIME: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  webmanifest: 'application/manifest+json', svg: 'image/svg+xml', woff2: 'font/woff2', txt: 'text/plain; charset=utf-8',
};
/** The bundled design system (public/ds/): plain names only, no subfolders but fonts/. */
export const DS_FILE_RE = /^\/ds\/((?:fonts\/)?[A-Za-z0-9][A-Za-z0-9.-]*\.(?:css|woff2|txt))$/;

type StaticEntry = { stamp: string; etag: string; data: Buffer; gz: Buffer | null };
const staticCache = new Map<string, StaticEntry>();
const STATIC_CACHE_MAX = 128;
const STATIC_GZIP_MIN = 1024;
const isCompressible = (type: string) => type.startsWith('text/') || type.startsWith('application/json') || type.startsWith('image/svg+xml') || type.startsWith('application/manifest+json');

/** One static file: stat-validated (mtime/ctime/size/ino) in-memory cache with content-hash weak ETag (304) and lazy
 *  level-1 gzip for text assets, or `notFound()` when it cannot be read. */
export function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, type: string, cache: string, security: Record<string, string>, notFound: () => void): void {
  try {
    const s = fs.statSync(file); // not-board: UI files
    if (!s.isFile()) return notFound();
    const stamp = `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}`;
    let entry = staticCache.get(file);
    if (!entry || entry.stamp !== stamp) {
      const data = fs.readFileSync(file); // not-board: UI files
      const etag = `W/"${data.length.toString(36)}-${createHash('sha256').update(data).digest('base64url').slice(0, 16)}"`;
      entry = { stamp, etag, data, gz: null };
      staticCache.delete(file);
      staticCache.set(file, entry);
      while (staticCache.size > STATIC_CACHE_MAX) staticCache.delete(staticCache.keys().next().value as string);
    }
    const compressible = entry.data.length >= STATIC_GZIP_MIN && isCompressible(type);
    const vary = compressible ? { Vary: 'Accept-Encoding' } : {};
    if (etagMatches(req.headers['if-none-match'], entry.etag)) {
      res.writeHead(304, { ETag: entry.etag, 'Cache-Control': cache, ...vary, ...security });
      res.end();
      return;
    }
    const gz = compressible && acceptsGzip(req.headers['accept-encoding']);
    if (gz) {
      entry.gz ??= gzipSync(entry.data, { level: 1 });
      res.writeHead(200, { 'Content-Type': type, 'Content-Encoding': 'gzip', ETag: entry.etag, 'Cache-Control': cache, ...vary, ...security });
      res.end(req.method === 'HEAD' ? undefined : entry.gz);
      return;
    }
    res.writeHead(200, { 'Content-Type': type, ETag: entry.etag, 'Cache-Control': cache, ...vary, ...security });
    res.end(req.method === 'HEAD' ? undefined : entry.data);
  } catch { notFound(); }
}
