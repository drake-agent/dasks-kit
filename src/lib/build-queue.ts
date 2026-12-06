const HEAVY_TOUCH_RE = /(?:\.swift$|\.xcodeproj(?:\/|$)|\.xcworkspace(?:\/|$)|(?:^|\/)Package\.swift$|(?:^|\/)Dockerfile(?:\.[^/]+)?$|(?:^|\/)docker-compose[^/]*\.ya?ml$)/i;
const HEAVY_NEEDS_RE = /^needs[ \t]*:[ \t]*(\S.*)$/im;
const HEAVY_UI_RE = /^ui[ \t]*:[ \t]*(?:true|yes|1)\b/im;

export interface HeavyCardInput {
  touches?: readonly string[];
  text?: string;
  ui?: boolean;
  needs?: string;
}

export function needsHeader(text: string): string {
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('## ')) break;
    const m = HEAVY_NEEDS_RE.exec(line);
    if (m) {
      const val = m[1].replace(/#.*$/, '').trim();
      if (val && !/^(?:none|-|\[\])$/i.test(val)) return val;
    }
  }
  return '';
}

export function hasUiHeader(text: string): boolean {
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('## ')) break;
    if (HEAVY_UI_RE.test(line)) return true;
  }
  return false;
}

export function isHeavyCard(card: HeavyCardInput): boolean {
  if (card.ui === true) return true;
  if (card.needs && !/^(?:none|-|\[\])$/i.test(card.needs.trim())) return true;
  if (card.text) {
    if (needsHeader(card.text)) return true;
    if (hasUiHeader(card.text)) return true;
  }
  if (card.touches?.some((t) => HEAVY_TOUCH_RE.test(t.trim()))) return true;
  return false;
}
