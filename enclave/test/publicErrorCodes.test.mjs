// Freshness guard for the client-visible error codes the enclave emits.
//
// The public error catalog documents every `error.code` a client can receive.
// This test fails when the enclave starts emitting a code that is not listed
// below, and when a listed code is no longer emitted, so the catalog can be
// updated in the same change.
//
// It reads the source as text and never imports it. It lives in test/ only:
// test/ is not copied into the image, so this guard leaves PCR0 unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

/**
 * Codes a client can see in an error body or stream error event, as
 * `public` (stable, safe to branch on) or `meaning-only` (documented by what
 * it means, not as a contract).
 */
const CLIENT_CODES = Object.freeze({
  balance_backoff: 'public',
  provider_account_error: 'public',
  upstream_error: 'public',
  moderation_blocked: 'public',
  model_not_found: 'public',
  invalid_model: 'public',
  missing_encryption: 'public',
  direct_only_model_unsupported_request: 'public',
  direct_only_model_unavailable: 'public',
  direct_only_model_rate_limited: 'public',
  direct_only_model_upstream_error: 'public',
  pii_redaction_invalid: 'public',
  pii_redaction_unavailable: 'public',
  pii_redaction_unsupported_model: 'public',
  pii_redaction_unsupported_state: 'public',
  pii_redaction_unsupported_endpoint: 'public',
  pii_redaction_insufficient_balance: 'public',
  cyber_policy: 'meaning-only',
});

const CODE_SHAPE = /^[a-z][a-z0-9_]*$/;

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (p.endsWith('.mjs')) out.push(p);
  }
  return out.sort();
}

/** Body of a frozen collection `NAME = Object.freeze({…})` / `([…])`, or ''. */
function frozenBody(text, name) {
  const m = text.match(new RegExp(`\\bconst ${name}\\s*=\\s*Object\\.freeze\\(\\s*([[{])`));
  if (!m) return '';
  const close = m[1] === '{' ? '}' : ']';
  const start = m.index + m[0].length;
  const end = text.indexOf(close, start);
  return end === -1 ? '' : text.slice(start, end);
}

const QUOTED = /['"]([a-z][a-z0-9_]*)['"]/g;

/**
 * String codes the source emits:
 * - `code: 'literal'` properties (error bodies, stream error events);
 * - `const SOMETHING_CODE = 'literal'` (this codebase's named codes);
 * - values of the client-facing code collections `PII_ERRORS` and
 *   `LAB_REFUSAL_CODES`. `ERROR_CODES` (errorReport.mjs) is the enclave's
 *   telemetry to hp, never a client body, so it is not read.
 */
/**
 * Source with comments blanked, so a code named only in a comment does not
 * count as emitted. Walks string and template literals so `//` inside a
 * string (a URL) is kept.
 */
export function stripComments(text) {
  let out = '';
  for (let i = 0; i < text.length; ) {
    const c = text[i];
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < text.length && text[j] !== c) j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      const j = text.indexOf('\n', i);
      i = j === -1 ? text.length : j;
    } else if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      i = j === -1 ? text.length : j + 2;
      out += ' ';
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

export function emittedCodes(source) {
  const text = stripComments(source);
  const codes = new Set();
  for (const m of text.matchAll(/\bcode\s*:\s*['"]([^'"]+)['"]/g)) if (CODE_SHAPE.test(m[1])) codes.add(m[1]);
  for (const m of text.matchAll(/\bconst [A-Z0-9_]*CODE[A-Z0-9_]*\s*=\s*['"]([^'"]+)['"]/g)) {
    if (CODE_SHAPE.test(m[1])) codes.add(m[1]);
  }
  for (const name of ['PII_ERRORS', 'LAB_REFUSAL_CODES']) {
    for (const m of frozenBody(text, name).matchAll(QUOTED)) codes.add(m[1]);
  }
  return codes;
}

function emittedInSrc() {
  const all = new Set();
  for (const f of sourceFiles(SRC)) for (const c of emittedCodes(readFileSync(f, 'utf8'))) all.add(c);
  return all;
}

test('every client-visible code the enclave emits is listed', () => {
  const emitted = emittedInSrc();
  const unlisted = [...emitted].filter((c) => !Object.hasOwn(CLIENT_CODES, c)).sort();
  // A new code goes into CLIENT_CODES here and into the public error catalog.
  assert.deepEqual(unlisted, []);
});

test('every listed code is still emitted', () => {
  const emitted = emittedInSrc();
  const stale = Object.keys(CLIENT_CODES).filter((c) => !emitted.has(c)).sort();
  assert.deepEqual(stale, []);
});

test('emittedCodes finds literals, named constants and the code collections', () => {
  const src = `
    sendJson(res, 400, { error: { message: 'm', code: 'zz_literal' } });
    export const ZZ_THING_CODE = 'zz_named';
    export const PII_ERRORS = Object.freeze({ A: 'zz_pii' });
    export const LAB_REFUSAL_CODES = Object.freeze(['zz_lab']);
    export const ERROR_CODES = Object.freeze({ T: 'zz_telemetry' });
    const numeric = { error: { message: 'm', code: 502 } };`;
  assert.deepEqual([...emittedCodes(src)].sort(), ['zz_lab', 'zz_literal', 'zz_named', 'zz_pii']);
});

test('a code named only in a comment is not emitted; strings keep their //', () => {
  const src = `
    // error.code: 'zz_line_comment'
    /* sendJson(res, 400, { error: { code: 'zz_block' } }); */
    const url = 'https://example.test/x'; sendJson(res, 400, { error: { code: 'zz_real' } });`;
  assert.deepEqual([...emittedCodes(src)], ['zz_real']);
});

test('inherited object keys are not treated as listed codes', () => {
  assert.equal(Object.hasOwn(CLIENT_CODES, 'constructor'), false);
});
