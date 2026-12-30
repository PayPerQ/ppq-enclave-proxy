/**
 * What a failed upstream attempt's response HEADERS say about it, as bounded
 * values: the provider's id for the request, how long it asked the caller to
 * wait, and which of its rate limits was spent.
 *
 * A trace said `anthropic 429` and nothing more: not which limit (requests,
 * input tokens, output tokens), not for how long, and nothing a provider's
 * support could look the request up by. All three are in the response
 * headers, which carry nothing of the request.
 *
 * Nothing is read for a status-only provider (upstreamErrorReason.mjs).
 *
 * Pure: no I/O, never throws.
 */
import { STATUS_ONLY_PROVIDERS } from './upstreamErrorReason.mjs';

const STATUS_ONLY = new Set(STATUS_ONLY_PROVIDERS);

/** A provider's request id: an opaque token, or nothing. */
const REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:\-]{7,95}$/;
/** Where providers put it, in the order tried. */
const REQUEST_ID_HEADERS = Object.freeze(['request-id', 'x-request-id', 'apim-request-id', 'x-amzn-requestid']);

export function upstreamRequestId(value) {
  return typeof value === 'string' && REQUEST_ID_RE.test(value) ? value : undefined;
}

/** A day; a larger `retry-after` is not a wait, it is a date or a mistake. */
export const RETRY_AFTER_MAX_S = 86_400;

/** Whole seconds, 0..RETRY_AFTER_MAX_S, or nothing. An HTTP-date form is not read. */
export function retryAfterSeconds(value) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d{1,6}(?:\.\d{1,3})?$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < 0) return undefined;
  const s = Math.ceil(n);
  return s <= RETRY_AFTER_MAX_S ? s : undefined;
}

/**
 * The rate limits a 429 can name, and the header that says how much of each
 * is left (Anthropic's `anthropic-ratelimit-*-remaining`). The first one at
 * zero is the one that was spent.
 */
export const RATE_LIMIT_KINDS = Object.freeze(['requests', 'input_tokens', 'output_tokens', 'tokens']);
const KIND_SET = new Set(RATE_LIMIT_KINDS);
const REMAINING_HEADERS = Object.freeze([
  ['requests', 'anthropic-ratelimit-requests-remaining'],
  ['input_tokens', 'anthropic-ratelimit-input-tokens-remaining'],
  ['output_tokens', 'anthropic-ratelimit-output-tokens-remaining'],
  ['tokens', 'anthropic-ratelimit-tokens-remaining'],
]);

export function rateLimitKind(value) {
  return typeof value === 'string' && KIND_SET.has(value) ? value : undefined;
}

const one = (v) => (Array.isArray(v) ? v[0] : v);

/**
 * `{ request_id?, retry_after?, limit? }` from a failed attempt's response
 * headers. `retry_after` and `limit` only on a 429.
 *
 * @param {Record<string, string|string[]|undefined>|undefined} headers lowercased names, as node gives them
 * @param {number|undefined} status
 * @param {string|undefined} provider must be named; nothing is read without one
 */
export function failureHeaderFields(headers, status, provider) {
  if (typeof provider !== 'string' || provider === '' || STATUS_ONLY.has(provider)) return {};
  if (typeof headers !== 'object' || headers === null) return {};
  const out = {};
  for (const name of REQUEST_ID_HEADERS) {
    const id = upstreamRequestId(one(headers[name]));
    if (id) {
      out.request_id = id;
      break;
    }
  }
  if (status === 429) {
    const wait = retryAfterSeconds(one(headers['retry-after']));
    if (wait !== undefined) out.retry_after = wait;
    for (const [kind, name] of REMAINING_HEADERS) {
      if (one(headers[name]) === '0') {
        out.limit = kind;
        break;
      }
    }
  }
  return out;
}

/**
 * The same three members of a failed-candidate entry, reduced again at a
 * boundary: nothing for a status-only provider, the wait and the limit only
 * on a 429.
 */
export function failureHeaderMembers(f) {
  if (typeof f?.provider !== 'string' || STATUS_ONLY.has(f.provider)) return {};
  const requestId = upstreamRequestId(f.request_id);
  const is429 = f.status === 429;
  const wait = is429 ? retryAfterSeconds(f.retry_after) : undefined;
  const limit = is429 ? rateLimitKind(f.limit) : undefined;
  return {
    ...(requestId ? { request_id: requestId } : {}),
    ...(wait !== undefined ? { retry_after: wait } : {}),
    ...(limit ? { limit } : {}),
  };
}
