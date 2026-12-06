import { importPairs } from './codemap/overlap.ts';
import type { MapView } from './codemap/map.ts';

const WHOLE_REPO = new Set(['', '.', './', '**', './**']);
const RE_META = /[.+^${}()|\\]/g;

export function isBracketRouteSegment(seg: string): boolean {
  if (!seg.startsWith('[') || !seg.endsWith(']')) return false;
  if (/^\[\[\.{3}[A-Za-z0-9_-]+\]\]$/.test(seg) || /^\[\.{3}[A-Za-z0-9_-]+\]$/.test(seg)) return true;
  const inner = seg.slice(1, -1);
  if (!inner) return false;
  if (inner.startsWith('!') || inner.startsWith('^')) return false;
  if (/^(?:[a-z]-[a-z]|[A-Z]-[A-Z]|[0-9]-[0-9]|_)+$/.test(inner)) return false;
  if (inner === 'id' || inner.includes('-') || inner.includes('_') || /[A-Z]/.test(inner) || inner.length >= 3) {
    return /^[A-Za-z][A-Za-z0-9_-]*$/.test(inner);
  }
  return false;
}

export function segmentHasGlob(seg: string): boolean {
  if (/[*?{}]/.test(seg)) return true;
  if (seg.includes('[') && seg.includes(']')) {
    return !isBracketRouteSegment(seg);
  }
  return false;
}

function cleanRel(p: string): string {
  const s = p.trim().replace(/^(\.\/)+/, '').replace(/\/+/g, '/');
  return s.replace(/\\(.)/g, '$1');
}

function compileGlobSegment(seg: string): string {
  let out = '';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const close = seg.indexOf(']', i + 1);
      if (close > i + 1) {
        let body = seg.slice(i + 1, close);
        if (body.startsWith('!')) body = '^' + body.slice(1);
        out += `[${body}]`;
        i = close;
      } else {
        out += '\\[';
      }
    } else {
      out += ch.replace(RE_META, '\\$&');
    }
  }
  return out;
}

function compileGlob(pattern: string): RegExp | null {
  const segs = pattern.split('/');
  const parts: string[] = [];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    if (seg === '**') {
      parts.push('(?:.+/)?');
      continue;
    }
    const compiled = segmentHasGlob(seg)
      ? compileGlobSegment(seg)
      : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    parts.push(compiled + (i < segs.length - 1 ? '/' : ''));
  }
  const src = parts.join('').replace(/\/\(\?:\.\+\/\)\?$/, '(?:/.*)?');
  try {
    return new RegExp(`^${src}$`);
  } catch {
    return null;
  }
}

export function plannedDirCoversFile(planned: string, file: string): boolean {
  const rawPlan = planned.trim();
  const f = cleanRel(file).replace(/\/$/, '');
  if (!rawPlan || !f) return false;
  if (WHOLE_REPO.has(rawPlan)) return true;

  const stripped = rawPlan.match(/^[A-Za-z0-9_.-]+:(.+)$/)?.[1] ?? rawPlan;
  const p = cleanRel(stripped);
  if (WHOLE_REPO.has(p)) return true;

  const isExplicitDir = p.endsWith('/');
  const pNoSlash = p.replace(/\/$/, '');
  const segs = pNoSlash.split('/');
  const hasGlob = segs.some((seg) => seg === '**' || segmentHasGlob(seg));

  if (!hasGlob) {
    if (f === pNoSlash) return true;
    if (f.startsWith(pNoSlash + '/')) return true;
    return isExplicitDir ? f.startsWith(pNoSlash + '/') : false;
  }

  const re = compileGlob(isExplicitDir ? `${pNoSlash}/**` : pNoSlash);
  if (re) return re.test(f);

  if (f === pNoSlash || f.startsWith(pNoSlash + '/')) return true;
  return false;
}

export interface OpenPrEntry {
  number: number;
  url?: string;
  headRefName?: string;
  files: string[];
}

export interface PrOverlapHit {
  pr: number;
  url?: string;
  files: string[];
}

export function openPrOverlap(plannedTouches: readonly string[], openPrs: readonly OpenPrEntry[]): PrOverlapHit[] {
  if (!plannedTouches.length || !openPrs.length) return [];
  const hits: PrOverlapHit[] = [];
  for (const pr of openPrs) {
    const matched: string[] = [];
    for (const file of pr.files) {
      if (plannedTouches.some((plan) => plannedDirCoversFile(plan, file))) {
        matched.push(file);
      }
    }
    if (matched.length) hits.push({ pr: pr.number, ...(pr.url ? { url: pr.url } : {}), files: matched });
  }
  return hits;
}

export interface ActiveTouches {
  card: string;
  touches: string[];
}

export interface ImportHoldReason {
  other: string;
  from: string;
  to: string;
  totalPairs: number;
}

export function activeImportHold(
  touches: readonly string[],
  active: readonly ActiveTouches[],
  view: MapView | null,
): ImportHoldReason | null {
  if (!view || !touches.length || !active.length) return null;
  for (const other of active) {
    if (!other.touches.length) continue;
    const pairs = importPairs([...touches], other.touches, view.map);
    if (pairs.length) {
      return { other: other.card, from: pairs[0][0], to: pairs[0][1], totalPairs: pairs.length };
    }
  }
  return null;
}

export function scheduleWithImportHolds<T extends { id: string; touches: string[] }>(
  candidates: readonly T[],
  active: readonly ActiveTouches[],
  view: MapView | null,
  slots: number,
  holdImportOverlap = true,
): { picked: T[]; held: { item: T; reason: ImportHoldReason }[] } {
  const picked: T[] = [];
  const held: { item: T; reason: ImportHoldReason }[] = [];
  if (slots <= 0) return { picked, held };
  const running: ActiveTouches[] = active.map((a) => ({ card: a.card, touches: [...a.touches] }));
  for (const item of candidates) {
    if (picked.length >= slots) break;
    if (holdImportOverlap && view) {
      const reason = activeImportHold(item.touches, running, view);
      if (reason) {
        held.push({ item, reason });
        continue;
      }
    }
    picked.push(item);
    running.push({ card: item.id, touches: item.touches });
  }
  return { picked, held };
}
