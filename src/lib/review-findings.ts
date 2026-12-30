// Reading a reviewer's answer: the findings of a spec review, and those of a code review with what blocks.
import { ALWAYS_BLOCK_TAGS } from './proven-findings.ts';

/** Spec review findings by severity: lines like `- [P1] section ...`, `P0: ...` or `**P1** ...`. Code reviews are read
 *  by readCodeReview. */
export function reviewFindings(text: string): { severity: string; line: string }[] {
  const out: { severity: string; line: string }[] = [];
  for (const l of text.split('\n')) {
    const m = /^\s*(?:[-*]\s*)?(?:\*\*)?\[?(P[0-3])\]?(?:\*\*)?\s*[:\-–]?\s+\S/.exec(l);
    if (m) out.push({ severity: m[1], line: l.trim().slice(0, 400) });
  }
  return out;
}
export const blocking = <F extends { severity: string }>(f: F[]): F[] => f.filter((x) => x.severity === 'P0' || x.severity === 'P1');

const FINDING_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?(?:R\d+\s+)?\[?(P[0-3])\]?(?:\*\*)?(?:\s*\[([A-Za-z -]+)\])?\s*[:\-–]?\s+\S/;
const REPRO_RE = /^\s*(?:[-*]\s*)?repro:\s*\S.*?\s(?:->|→)\s+\S/i;

export interface CodeFinding { severity: string; tag: string; line: string; blocks: boolean }
export interface CodeReview { findings: CodeFinding[]; blockers: CodeFinding[]; followUps: CodeFinding[]; verdict: string; clean: boolean }

/** One code review answer. A finding blocks when a `repro:` line right under it gives a command or input and the wrong
 *  result, or when it is tagged security, data-loss, approval or money. The P level only orders the list. Clean needs
 *  the reviewer's own `VERDICT: clean` and nothing blocking; the last verdict line counts. */
export function readCodeReview(text: string): CodeReview {
  const lines = text.split('\n');
  const findings: CodeFinding[] = [];
  lines.forEach((l, i) => {
    const m = FINDING_RE.exec(l);
    if (!m) return;
    const tag = (m[2] ?? '').trim().toLowerCase().replace(/ /g, '-').replace(/^approval-gate$/, 'approval');
    const repro = REPRO_RE.test(lines[i + 1] ?? '') ? lines[i + 1].trim().replace(/^[-*]\s*/, '').slice(0, 400) : '';
    findings.push({ severity: m[1], tag, line: l.trim().slice(0, 400) + (repro ? `\n  ${repro}` : ''), blocks: !!repro || ALWAYS_BLOCK_TAGS.has(tag) });
  });
  const verdict = [...text.matchAll(/VERDICT:\s*(clean|changes)\b/g)].at(-1)?.[1] ?? '';
  const blockers = findings.filter((f) => f.blocks);
  return { findings, blockers, followUps: findings.filter((f) => !f.blocks), verdict, clean: !blockers.length && verdict === 'clean' };
}
