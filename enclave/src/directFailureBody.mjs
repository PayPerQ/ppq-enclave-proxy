/**
 * What a FAILED direct attempt was about, read from the provider's own error
 * envelope, for the one provider where the status alone does not say.
 *
 * A failed direct response is normally drained unread (server.mjs `drain`):
 * the candidate loop moves on and the status is all the refusal needs. For
 * Abliteration AI it is not enough. Its platform safety filter answers a
 * match with 403 `policy_violation`, and 403 is also what a permission
 * problem on our own key would be. The first is the caller's content, answered
 * 400 with nothing to retry; the second is an outage on our side, answered
 * 503. Told apart only by the envelope's `code` / `type`, so the envelope is
 * read: bounded, timed, and reduced to one of a closed set of kinds.
 *
 * WHAT IS AND IS NOT KEPT. An upstream error envelope is provider-authored
 * text about the request, not query content (the same footing as
 * upstreamErrorBody.mjs). Only `error.code` and `error.type` are read, each
 * compared against literals; nothing from the body is logged, traced,
 * settled, returned to the caller or retained. The result is an enum.
 *
 * Mirror of horse-power abliterationAdapter.ts `abliterationContentBail`,
 * which makes the same decision from the same fields.
 *
 * Since upstreamErrorReason.mjs, every direct provider's 4xx envelope is read
 * (with `readFailureBody` below) for what the error was about, as identifiers
 * for the trace and the report. The `kind` decided here is still Abliteration
 * AI's alone, and still the only reading that changes what the caller gets.
 */

/** An error envelope is a few hundred bytes; past this it is not one. */
export const FAILURE_BODY_MAX_BYTES = 16 * 1024;
/** The caller is waiting on a refusal: do not hold it for a slow error body. */
export const FAILURE_BODY_TIMEOUT_MS = 2000;

/** The closed set of kinds a failure can be classified as. */
export const FAILURE_KINDS = Object.freeze(['content_policy', 'too_many_images', 'unsupported_media']);

/** The one provider whose failed bodies are read. */
export const BODY_CLASSIFIED_PROVIDER = 'abliteration';

/**
 * Read a failed response body, bounded in size and time. Resolves with the
 * text, or undefined when the body is over the cap, errors, or does not end
 * in time; in every case the stream is left destroyed or fully consumed, so
 * the socket is released exactly as `drain` would release it. Never rejects.
 *
 * @param {import('node:http').IncomingMessage} upRes
 * @param {{maxBytes?: number, timeoutMs?: number}} [o]
 * @returns {Promise<string|undefined>}
 */
/**
 * A 5xx body is read only to name the error's type, and the next provider is
 * waiting on it: it gets a short wait, not the 4xx one.
 */
export const FAILURE_BODY_5XX_TIMEOUT_MS = 250;

/** readFailureBody options for a failed attempt's status. */
export function failureBodyOptions(status) {
  return Number.isInteger(status) && status >= 500 ? { timeoutMs: FAILURE_BODY_5XX_TIMEOUT_MS } : undefined;
}

export function readFailureBody(upRes, { maxBytes = FAILURE_BODY_MAX_BYTES, timeoutMs = FAILURE_BODY_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const giveUp = () => {
      // An `error` after destroy must not reach an unhandled listener.
      upRes.on('error', () => {});
      upRes.destroy();
      finish(undefined);
    };
    const timer = setTimeout(giveUp, timeoutMs);
    upRes.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) return giveUp();
      chunks.push(chunk);
    });
    upRes.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
    upRes.on('error', () => finish(undefined));
    upRes.on('close', () => finish(undefined));
  });
}

/**
 * The kind of an Abliteration AI failure, or undefined when the status class
 * should decide (a rejected key, a rate limit, a permission 403, an envelope
 * that does not parse).
 *
 * @param {number|undefined} status
 * @param {string|undefined} text the error envelope, as read
 * @returns {'content_policy'|'too_many_images'|'unsupported_media'|undefined}
 */
export function abliterationFailureKind(status, text) {
  return abliterationFailureDetail(status, text).kind;
}

/** An identifier of the provider's error envelope: shaped like one, or nothing. */
const ENVELOPE_LABEL_RE = /^[A-Za-z0-9_.\-]{1,64}$/;
const envelopeLabel = (v) => (typeof v === 'string' && ENVELOPE_LABEL_RE.test(v) ? v : undefined);

/**
 * What an Abliteration AI error envelope says, reduced to identifiers:
 * `kind` (see abliterationFailureKind), and the envelope's own `code` and
 * `param` when each is shaped like an identifier (`unsupported_parameter`,
 * `invalid_sampling_parameter`, `thinking.budget_tokens`). The message never
 * leaves: it can quote the caller's request. They ride the error report so a
 * 400 we forwarded and the provider refused says which parameter it was
 * about, instead of only "400" (three such on 2026-11-30 with no way to tell).
 *
 * @returns {{kind?: string, code?: string, param?: string}}
 */
export function abliterationFailureDetail(status, text) {
  if (!Number.isInteger(status) || status < 400 || status > 499) return {};
  if (typeof text !== 'string' || text.length === 0) return {};
  let err;
  try {
    err = JSON.parse(text)?.error;
  } catch {
    return {};
  }
  if (typeof err !== 'object' || err === null) return {};
  const code = typeof err.code === 'string' ? err.code : undefined;
  const type = typeof err.type === 'string' ? err.type : undefined;
  const labels = {
    ...(envelopeLabel(code) ? { code: envelopeLabel(code) } : {}),
    ...(envelopeLabel(err.param) ? { param: envelopeLabel(err.param) } : {}),
  };
  if (status === 403 && (code === 'policy_violation' || type === 'policy_error' || type === 'moderation_error')) {
    return { kind: 'content_policy', ...labels };
  }
  if (type === 'media_error') {
    return { kind: code === 'media_count_exceeded' ? 'too_many_images' : 'unsupported_media', ...labels };
  }
  return labels;
}

/**
 * Whether a failed attempt's body is worth reading at all: this provider, a
 * 4xx that is not one the status already explains (401 a rejected key, 429 a
 * rate limit). Everything else is drained by the caller as before.
 */
export function shouldClassifyFailureBody(provider, status) {
  return (
    provider === BODY_CLASSIFIED_PROVIDER &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 499 &&
    status !== 401 &&
    status !== 429
  );
}
