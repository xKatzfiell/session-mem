// Secret redaction for every output boundary: MCP tool results, worker JSON and handoff Markdown.
// Stored transcripts are never rewritten. Precision over recall: only well-known credential shapes,
// PEM private keys, Authorization headers and key=value pairs whose key names a secret.
//
// Every pattern is linear: literal prefixes, bounded or single-class quantifiers, and a word-start
// lookbehind `(?<![\w-])` so the engine never restarts inside a long word. Keep it that way.

/** `<private>…</private>`, or everything to end of text when the close tag is missing. */
const PRIVATE_BLOCK = /<private>[\s\S]*?(?:<\/private>|$)/gi;

/** PEM private key block; an unterminated block is masked to end of text. */
const PEM_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

/** Token shapes, applied in order. Anthropic before OpenAI because both start with `sk-`. */
const TOKEN_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![\w-])sk-ant-[A-Za-z0-9_-]{20,}/g, 'anthropic'],
  [/(?<![\w-])sk-(?:proj-)?[A-Za-z0-9_-]{32,}/g, 'openai'],
  [/(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g, 'github'],
  [/(?<![\w-])glpat-[A-Za-z0-9_-]{20,}/g, 'gitlab'],
  [/(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, 'aws'],
  [/(?<![\w-])AIza[0-9A-Za-z_-]{35}/g, 'google'],
  [/(?<![\w-])xox[abprs]-[A-Za-z0-9-]{10,}/g, 'slack'],
  [/(?<![\w-])(?:sk|rk)_live_[A-Za-z0-9]{16,}/g, 'stripe'],
  [/(?<![\w-])npm_[A-Za-z0-9]{36,}/g, 'npm'],
  [/(?<![\w-])hf_[A-Za-z0-9]{34,}/g, 'huggingface'],
  [/(?<![\w-])eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{10,}/g, 'jwt'],
];

/** `Authorization: Bearer <token>`: only the token is masked. */
const BEARER = /(authorization\s*:\s*bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;

/** Key names that mark a value as secret. */
const SECRET_KEY = /token|secret|password|passwd|api[_-]?key/i;

/** `"api_key": "value"` (JSON, YAML, code). Only the quoted value is masked. */
const QUOTED_KV = /(?<![\w-])(["']?)([\w-]+)\1(\s*[:=]\s*)(["'])([^"'\s]{6,})\4/g;

/** `API_KEY=value` env style. Bare values must be 16+ chars, so `token=getToken()` stays intact. */
const BARE_KV = /(?<![\w-])([\w-]+)=([^\s"'`;,()]{16,})/g;

const MARK = (kind: string): string => `[redacted:${kind}]`;

/** Returns `text` with private blocks and credentials masked. Pure; never throws on strings. */
export function redact(text: string): string {
  let out = text.replace(PRIVATE_BLOCK, '[private]');
  out = out.replace(PEM_PRIVATE_KEY, MARK('private-key'));
  for (const [pattern, kind] of TOKEN_RULES) out = out.replace(pattern, MARK(kind));
  out = out.replace(BEARER, (_m, prefix: string) => `${prefix}${MARK('bearer')}`);
  out = out.replace(QUOTED_KV, (match, q: string, key: string, sep: string, vq: string, value: string) => {
    if (!SECRET_KEY.test(key) || value.startsWith('[redacted:')) return match;
    return `${q}${key}${q}${sep}${vq}${MARK('secret')}${vq}`;
  });
  out = out.replace(BARE_KV, (match, key: string, value: string) => {
    if (!SECRET_KEY.test(key) || value.startsWith('[redacted:')) return match;
    return `${key}=${MARK('secret')}`;
  });
  return out;
}
