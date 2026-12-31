/**
 * Content-free failure reports to horse-power.
 *
 * WHY THIS EXISTS
 * ---------------
 * `log()` in this file's sibling is content-free and has ~19 call sites, but it
 * writes to a console nobody can read: `nitro-cli console` requires
 * `--debug-mode`, which zeroes PCR0 and would make every pinned client reject
 * the enclave. And `/enclave/settle` only fires after a successful stream, so
 * every early return here left no trace on PPQ's side at all. The only signal
 * was the browser's own Sentry report — which meant API callers were invisible.
 *
 * WHY AN ENUM AND NOT A MESSAGE
 * -----------------------------
 * This is the one component that sees prompts in the clear, and the whole point
 * of it is that PayPerQ never does. Upstream providers routinely quote request
 * content back inside error bodies — a 400 can echo the offending message, a
 * moderation refusal can quote the prompt. Forwarding provider strings would be
 * a content leak wearing a debugging hat, and it would leak exactly the requests
 * that went wrong, which are the ones most likely to be sensitive.
 *
 * So callers pick from a fixed vocabulary. `e.message` must never reach this
 * module; it belongs in `log()`, which stays inside the enclave.
 *
 * DRIFT HAZARD: mirrored in horse-power services/enclaveErrorCodes.ts, which
 * rejects codes it does not know. Additions must land there FIRST — this build
 * is pinned and rebuilt independently, so a code hp has not seen yet would be
 * reported and dropped.
 */

import { sanitizeTrace } from './trace.mjs';
import { moderationReport } from './moderation/run.mjs';
import { reasonCategory, reasonLabel, reasonParam } from './upstreamErrorReason.mjs';

export const ERROR_CODES = Object.freeze({
  /** Sealed request could not be opened or parsed (EHBP header with no body). */
  REQUEST_UNREADABLE: 'request_unreadable',
  /**
   * Enclave-local model validation rejected the request before any spend.
   *
   * Split by REASON rather than reporting the offending slug: at this point the
   * model string came straight out of the decrypted body and nothing has proved
   * it is a catalog value, so echoing it would put caller-controlled text into
   * our logs. The reason is also the more useful signal — "someone pointed a
   * private/* model at the wrong endpoint" beats seeing the slug.
   */
  MODEL_REJECTED: 'model_rejected',
  MODEL_REJECTED_NOT_STRING: 'model_rejected_not_string',
  MODEL_REJECTED_SMART_ROUTING: 'model_rejected_smart_routing',
  MODEL_REJECTED_PRIVATE_PATH: 'model_rejected_private_path',
  /** Payload transform threw (provider directive, cache_control shaping, ...). */
  TRANSFORM_FAILED: 'transform_failed',
  /** Every candidate upstream failed; nothing was served. */
  UPSTREAM_UNREACHABLE: 'upstream_unreachable',
  /** An upstream accepted, then broke mid-stream. User saw a truncated answer. */
  STREAM_FAILED: 'stream_failed',
  /** horse-power refused the request at /authorize. */
  AUTHORIZE_REJECTED: 'authorize_rejected',
  /**
   * A free-model alias arrived without hp's `is_free` directive, so the enclave
   * refused rather than serve it on the paid path. See the guard in server.mjs.
   */
  FREE_MODEL_UNAUTHORIZED: 'free_model_unauthorized',
  /** An upstream answered, but with a 4xx/5xx that we passed through. */
  UPSTREAM_ERROR_STATUS: 'upstream_error_status',
  /** Anything the handler did not anticipate. Code only — never the message. */
  INTERNAL_ERROR: 'internal_error',
  /** The transparent proxy could not reach horse-power for a non-chat route. */
  PASSTHROUGH_UNREACHABLE: 'passthrough_unreachable',
  /** The client closed the connection before the stream finished. */
  CLIENT_ABORT: 'client_abort',
  /** /enclave/authorize could not be reached at all (socket/TLS/connect error). */
  AUTHORIZE_UNREACHABLE: 'authorize_unreachable',
  /** /enclave/authorize accepted the connection but did not answer in time. */
  AUTHORIZE_TIMEOUT: 'authorize_timeout',
  /**
   * The settle queue gave up on a settlement: hp answered 400/401 (a retry can
   * never succeed), every retry failed, or the queue overflowed. Revenue is
   * lost until reconciled; this is the only signal that it happened.
   */
  SETTLE_FAILED_PERMANENT: 'settle_failed_permanent',
  /**
   * A decisions upstream answered 2xx but the body was not JSON or carried no
   * `usage.cost`. The answer was passed through and the settle went out at $0
   * with the decisions cost_source, so the only sign that a served answer was
   * not priced is this report (decisions.mjs / server.mjs decisionsRequest).
   */
  DECISIONS_USAGE_MISSING: 'decisions_usage_missing',
  /**
   * A /v1/messages upstream answered 2xx but the answer carried no usage (no
   * `message_start`/`message_delta` usage on a stream, no `usage` on a JSON
   * body). The answer went out and the settle was built from the enclave's
   * own count of delivered output (messages.mjs), so this report is the only
   * sign that a served answer was not priced by the upstream (#275).
   */
  MESSAGES_USAGE_MISSING: 'messages_usage_missing',
  /** Its /v1/responses twin (#280): a served Responses answer with no usage. */
  RESPONSES_USAGE_MISSING: 'responses_usage_missing',
  /**
   * A Tinfoil router answered 2xx with no usage line (header or trailer), so
   * nothing attested which model produced the counts (#210). The relay settles
   * nothing; the Class B path settles the body's counts, which hp bills
   * fail-closed. Either way an answer went out that nothing priced properly.
   */
  TINFOIL_USAGE_MISSING: 'tinfoil_usage_missing',
  /**
   * Tinfoil's attestation bundle could not be fetched or did not verify, so a
   * private/* request the enclave was asked to seal was refused. Its own code
   * because it means "the private path is down", not "this request was not
   * eligible" — and a private request has no fallback to hide it behind.
   */
  TINFOIL_ATTESTATION_FAILED: 'tinfoil_attestation_failed',
  /**
   * `pii_redaction: true` could not be honoured because the PII detector
   * failed (or is not configured), so the request was refused with 503 and
   * nothing was sent upstream. `reason` is the detector's closed-vocabulary
   * failure (piiFailureReason); the text it was asked about never appears.
   */
  PII_DETECTOR_FAILED: 'pii_detector_failed',
  /**
   * Lab moderation (horse-power ADR 0005): a policy in `enforce` and the
   * moderator scored the request at or over one of its thresholds, so it was
   * refused before any upstream. The report carries the verdict as
   * `moderation` (moderation/run.mjs): scores and closed tokens, never text.
   */
  MODERATION_BLOCKED: 'moderation_blocked',
});

/**
 * The report `reason` for a PII detector failure: the DetectorError reason
 * (pii/detector.mjs) as an uppercase token, `ATTESTATION` when the detector's
 * attestation could not be fetched or did not verify (pii/attestedDetector.mjs),
 * `NOT_CONFIGURED` when there is no detector, `OTHER` for anything unexpected.
 * Never a message.
 */
export function piiFailureReason(e) {
  const known = new Set(['timeout', 'aborted', 'http_status', 'network', 'bad_response', 'unknown_label', 'bad_config', 'not_configured', 'attestation']);
  const r = typeof e?.reason === 'string' ? e.reason : '';
  return known.has(r) ? r.toUpperCase() : 'OTHER';
}

/**
 * Classify why resolveModel refused, without touching the offending value.
 * Mirrors the throw sites in routing.mjs; an unrecognised message degrades to
 * the generic code rather than being forwarded.
 */
export function classifyModelRejection(message) {
  const m = typeof message === 'string' ? message : '';
  if (m.includes('must be a string')) return ERROR_CODES.MODEL_REJECTED_NOT_STRING;
  if (m.includes('Smart-routing')) return ERROR_CODES.MODEL_REJECTED_SMART_ROUTING;
  if (m.includes('Tinfoil path')) return ERROR_CODES.MODEL_REJECTED_PRIVATE_PATH;
  return ERROR_CODES.MODEL_REJECTED;
}

const CODES = new Set(Object.values(ERROR_CODES));

/**
 * Catalog identifiers only — the shape a slug has and a sentence does not.
 *
 * Bounded IN the pattern, and validated against the FULL string. Truncating
 * first and validating the stub would accept a 500-character value whose first
 * 96 characters happen to be slug-shaped, which is a strictly more permissive
 * boundary than "this looks like a model id". No real catalog slug is anywhere
 * near 96 characters, so rejecting overlength costs nothing legitimate.
 */
const LABEL_RE = /^[a-zA-Z0-9._:/@-]{1,96}$/;

function label(value) {
  if (typeof value !== 'string') return undefined;
  return LABEL_RE.test(value) ? value : undefined;
}

/**
 * Request ids, but ONLY ones this enclave generated.
 *
 * `requestId` in server.mjs falls back to the caller's `x-request-id` header,
 * so it is caller-controlled and must not be echoed into our logs and Sentry
 * tags. Matching the generated shape keeps correlation working for our own ids
 * and silently drops anyone else's.
 */
const ENCLAVE_REQUEST_ID_RE = /^enc-\d{10,}-[a-z0-9]{1,12}$/;

/** An errno / Node error code (ECONNRESET, ERR_TLS_CERT_ALTNAME_INVALID) or one of passthrough.mjs's own tokens. */
const REASON_RE = /^[A-Z][A-Z0-9_]{1,40}$/;
/** `request_unreadable` reasons this build sends; hp's UNREADABLE_REASONS is the full list. */
const UNREADABLE_REASONS = new Set(['too_large', 'bad_json', 'not_initialised']);
/** A request field name: the shape directOnly.mjs echoes in a refusal. */
const FIELD_RE = /^[A-Za-z0-9_.\-]{1,64}$/;

/**
 * The per-request settlement id this enclave mints with randomUUID(). Lets the
 * receiver key a failure report and the request's settle (if any) to the same
 * request. Full-string match: anything else is dropped, never truncated.
 */
const SETTLE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function enclaveRequestId(value) {
  if (typeof value !== 'string') return undefined;
  return ENCLAVE_REQUEST_ID_RE.test(value) ? value : undefined;
}

/**
 * Build the wire body for a failure report, or null if the code is unknown.
 *
 * Pure and exported so the containment property is testable without a socket:
 * whatever a caller passes, only allowlisted fields in an allowlisted shape can
 * come out the other side.
 */
export function buildErrorReport(code, fields = {}) {
  if (!CODES.has(code)) return null;
  // Not a bare Number(): Number(null) is 0, which is finite, so a missing status
  // would be reported as `upstream_status: 0` — a status code that does not
  // exist, arriving as though it were observed.
  const rawStatus = fields.upstream_status;
  const status =
    typeof rawStatus === 'number'
      ? rawStatus
      : typeof rawStatus === 'string' && rawStatus.trim() !== ''
        ? Number(rawStatus)
        : NaN;
  const body = { code };
  const request_id = enclaveRequestId(fields.request_id);
  const credit_id = label(fields.credit_id);
  const model = label(fields.model);
  const provider = label(fields.provider);
  const query_source = label(fields.query_source);
  if (request_id) body.request_id = request_id;
  if (credit_id) body.credit_id = credit_id;
  if (model) body.model = model;
  if (provider) body.provider = provider;
  if (query_source) body.query_source = query_source;
  // Settle correlation. `settle_id` is the request's own settlement id;
  // `terminal` is true only when the report is the request's FINAL failure (no
  // further candidate, no settle for it) — a strict boolean, so a stringly
  // "true" can never promote a report. `api_key_id` is the id /authorize
  // returned, identifier-shaped like the other labels.
  if (typeof fields.settle_id === 'string' && SETTLE_ID_RE.test(fields.settle_id)) {
    body.settle_id = fields.settle_id;
  }
  if (typeof fields.terminal === 'boolean') body.terminal = fields.terminal;
  const api_key_id = label(fields.api_key_id);
  if (api_key_id) body.api_key_id = api_key_id;
  if (Number.isFinite(status) && status > 0) body.upstream_status = status;
  // Pass-through hop failures (passthrough.mjs): the errno-style reason, whether
  // the socket was a pooled one, and how many attempts were made. Tokens and
  // small integers only — the message that produced them never leaves.
  if (typeof fields.reason === 'string' && REASON_RE.test(fields.reason)) body.reason = fields.reason;
  // Why a body could not be read (requestBody.mjs unreadableReason): closed set.
  if (code === ERROR_CODES.REQUEST_UNREADABLE && UNREADABLE_REASONS.has(fields.reason)) body.reason = fields.reason;
  // The request field a refusal was about (directOnly.mjs
  // refusalReasonForProvider): a NAME, shaped like one, never a value.
  if (typeof fields.field === 'string' && FIELD_RE.test(fields.field)) body.field = fields.field;
  // What an upstream's error envelope said its 4xx was about, when it was
  // read (upstreamErrorReason.mjs): the provider's own error code and type,
  // identifier-shaped, and the request field it named, rebuilt from a closed
  // vocabulary of field names. Never the message, which can quote the request.
  if (typeof fields.upstream_code === 'string' && FIELD_RE.test(fields.upstream_code)) body.upstream_code = fields.upstream_code;
  const upstreamType = reasonLabel(fields.upstream_type);
  if (upstreamType) body.upstream_type = upstreamType;
  const upstreamParam = reasonParam(fields.upstream_param);
  if (upstreamParam) body.upstream_param = upstreamParam;
  const upstreamCategory = reasonCategory(fields.upstream_category);
  if (upstreamCategory) body.upstream_category = upstreamCategory;
  if (typeof fields.reused_socket === 'boolean') body.reused_socket = fields.reused_socket;
  if (Number.isInteger(fields.attempts) && fields.attempts >= 1 && fields.attempts <= 9) body.attempts = fields.attempts;
  // Detector calls this request spent with no settle to bill them:
  // a small count only, so their unbilled cost can be summed over time.
  if (Number.isInteger(fields.pii_redaction_calls) && fields.pii_redaction_calls >= 1 && fields.pii_redaction_calls <= 10_000) {
    body.pii_redaction_calls = fields.pii_redaction_calls;
    // The input tokens those calls were metered at (the detector's billing
    // receipt), so the unbilled spend is a dollar figure, not a call count.
    // Only beside a call count: tokens with no call are not a thing.
    const tokens = fields.pii_redaction_input_tokens;
    if (Number.isInteger(tokens) && tokens >= 0 && tokens <= 10_000_000) body.pii_redaction_input_tokens = tokens;
  }
  // The moderation verdict (moderation/run.mjs), rebuilt member by member
  // here rather than trusted: numbers, booleans and closed tokens only.
  const moderation = moderationReport(fields.moderation);
  if (moderation) body.moderation = moderation;
  // The request trace (trace.mjs), when the failure happened late enough for
  // one to exist. Re-sanitized here rather than trusted: this function is the
  // containment boundary for the whole report, so it does not rely on the
  // caller having built the trace through the recorder.
  if (fields.trace) {
    const trace = sanitizeTrace(fields.trace);
    if (trace) body.trace = trace;
  }
  return body;
}

/**
 * Report fields for a handler that threw somewhere no branch anticipated.
 *
 * The handler fills `ctx` as each value comes to exist: `requestId` and
 * `settleId` on entry, the billed account (`creditId`, `apiKeyId`), `model`
 * and `querySource` once /authorize has answered, and `settleStarted` the
 * moment the request begins to settle. So the report names the account only
 * when one was authorized, and is final (`terminal: true`) exactly when the
 * throw came before any settle — a request that already settled is described
 * by its settle. buildErrorReport still bounds every field.
 */
export function handlerFailureFields(ctx = {}, trace) {
  return {
    request_id: ctx.requestId,
    settle_id: ctx.settleId,
    credit_id: ctx.creditId,
    api_key_id: ctx.apiKeyId,
    model: ctx.model,
    query_source: ctx.querySource,
    terminal: !ctx.settleStarted,
    trace,
  };
}

/**
 * A settle-only failure code: the request failed after the upstream answered
 * and was billed — the enclave could not seal the decisions answer back to the
 * client — so it settles with this `failure_code` instead of filing a report.
 * Deliberately NOT in ERROR_CODES: /enclave/error only accepts the codes above,
 * and this one never travels there.
 */
export const RESPONSE_SEAL_FAILED = 'response_seal_failed';
