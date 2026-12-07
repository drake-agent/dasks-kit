// The one list of vendor credential shapes. Every credential check reads it: the redactor (redact.ts) masks these,
// and lessons, card messages and outcome lines refuse text that holds one. A check may add its own looser rules on
// top (a `password=` pair, a long opaque run); it never keeps a shorter copy of this list.
const PEM_LABEL = String.raw`[A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----`;

/** GitHub, OpenAI / Anthropic (sk-), xAI, Stripe, GitLab, npm, Hugging Face, Groq, Slack, AWS, JWT, Google API keys,
 *  Dasks agent tokens and PEM private key headers. Non-global: safe for .test(). */
export const KEY_SHAPES: readonly RegExp[] = [
  /gh[pousr]_[A-Za-z0-9_]{20,}/, /github_pat_[A-Za-z0-9_]{20,}/, /(?<![A-Za-z0-9.-])sk-[A-Za-z0-9_-]{20,}/,
  /(?<![A-Za-z0-9.-])xai-[A-Za-z0-9_-]{16,}/, /(?<![A-Za-z0-9])[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /(?<![A-Za-z0-9.-])glpat-[A-Za-z0-9_-]{20,}/, /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/, /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{30,}/,
  /(?<![A-Za-z0-9])gsk_[A-Za-z0-9]{40,}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/, /xapp-\d+-[A-Za-z0-9-]{10,}/, /(?:AKIA|ASIA)[0-9A-Z]{16}/, /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/,
  /AIza[0-9A-Za-z_-]{30,}/, /dsk_[0-9a-f]{8}_[A-Za-z0-9_-]{20,}/i, new RegExp(`-----BEGIN ${PEM_LABEL}`),
];

/** True when `s` holds one of the shapes above. */
export const hasKeyShape = (s: string): boolean => KEY_SHAPES.some((r) => r.test(s));

/** The same shapes with the g flag, for replace(). */
export const keyShapesGlobal = (): RegExp[] => KEY_SHAPES.map((r) => new RegExp(r.source, `${r.flags}g`));
