/**
 * Why an upstream answered 4xx, as identifiers and nothing else.
 *
 * WHY THIS EXISTS
 * ---------------
 * A report or a trace said `azure:400` and `openrouter 400` and stopped
 * there. Whether the provider refused `max_tokens`, a `reasoning.effort`
 * value or a tool schema was in the error body, which was drained unread (a
 * failed direct attempt) or passed to the caller and to nobody else (the
 * terminal answer). So one caller could fail every request for a week on a
 * model that serves everyone else, and nothing PayPerQ records said which
 * field was at fault: nothing to tell the caller, and no way to see that a
 * translation of ours was the cause.
 *
 * WHAT IS READ, AND WHAT NEVER IS
 * -------------------------------
 * A provider's error envelope has a prose `message` and a few machine
 * fields. The message routinely quotes the request ("Invalid value: 'my
 * secret'…"), so it is never read here, never copied and never searched.
 * Only three machine fields are taken, each reduced before it is returned:
 *
 *  - `code` and `type`: the provider's own enumerations
 *    (`unsupported_parameter`, `invalid_request_error`,
 *    `context_length_exceeded`). Kept only when the whole value is a short
 *    identifier: no spaces, no quotes, at most 64 characters. A sentence
 *    cannot pass.
 *  - `param`: which request field the error is about. A provider writes it
 *    as a path (`messages[2].content`, `tools[0].function.parameters`), and a
 *    path can run into names the CALLER chose (a JSON-schema property, a
 *    metadata key), which are request content. So the path is rebuilt from a
 *    closed vocabulary of request-field names: indexes are dropped, and the
 *    path stops at the first segment that is not in the vocabulary, marked
 *    `_other`. Every character of the result comes from the list below.
 *
 * OpenRouter wraps the provider's own envelope as text in
 * `error.metadata.raw`; its outer `code` is the HTTP status again. That inner
 * envelope is parsed, when it is JSON, and read by the same rules.
 *
 * Pure: no I/O, no clock, never throws. Nothing here is logged or retained.
 */

/** An error envelope is a few hundred bytes; past this it is not parsed. */
export const REASON_BODY_MAX_CHARS = 64 * 1024;

/** How long a report waits for a terminal error body before going without a reason. */
export const REASON_BODY_WAIT_MS = 2000;

const LABEL_RE = /^[A-Za-z][A-Za-z0-9_.\-]{1,63}$/;

/** A provider's error code or type: identifier-shaped, or nothing. */
export function reasonLabel(value) {
  return typeof value === 'string' && LABEL_RE.test(value) ? value : undefined;
}

/**
 * Request-field names a `param` may be built from: the members of the chat
 * completions, Responses and Messages request bodies. Names of things a
 * caller defines (tool names, schema properties, metadata keys) are not
 * here and cannot be: they are the caller's text.
 */
export const PARAM_VOCABULARY = Object.freeze(new Set([
  // top level, chat completions
  'model', 'messages', 'stream', 'stream_options', 'include_usage', 'temperature', 'top_p', 'top_k', 'min_p',
  'top_a', 'max_tokens', 'max_completion_tokens', 'stop', 'n', 'seed', 'frequency_penalty', 'presence_penalty',
  'repetition_penalty', 'logprobs', 'top_logprobs', 'logit_bias', 'response_format', 'tools', 'tool_choice',
  'parallel_tool_calls', 'reasoning_effort', 'reasoning', 'verbosity', 'user', 'metadata', 'modalities', 'audio',
  'prediction', 'service_tier', 'store', 'safety_identifier', 'prompt_cache_key', 'web_search_options', 'plugins',
  'provider', 'transforms', 'functions', 'function_call',
  // top level, Responses
  'input', 'instructions', 'max_output_tokens', 'max_tool_calls', 'text', 'include', 'truncation',
  'previous_response_id', 'conversation', 'background', 'prompt', 'client_metadata',
  // top level, Messages
  'system', 'stop_sequences', 'thinking', 'output_config', 'context_management', 'max_tokens_to_sample',
  // inside a message, a content part, a tool or a format
  'role', 'content', 'name', 'type', 'tool_calls', 'tool_call_id', 'function', 'arguments', 'id', 'call_id',
  'refusal', 'image_url', 'url', 'detail', 'input_audio', 'data', 'format', 'file', 'file_data', 'file_id',
  'filename', 'input_image', 'input_text', 'input_file', 'output_text', 'output', 'source', 'media_type',
  'cache_control', 'ttl', 'tool_use', 'tool_result', 'tool_use_id', 'is_error', 'signature', 'summary',
  'encrypted_content', 'description', 'parameters', 'strict', 'input_schema', 'json_schema', 'schema',
  'effort', 'budget_tokens', 'enabled', 'exclude', 'mode', 'voice', 'allowed_tools', 'disable_parallel_tool_use',
  'search_context_size', 'user_location', 'max_uses', 'display', 'citations', 'annotations', 'reasoning_details',
  'reasoning_content', 'status', 'required', 'properties', 'items', 'enum', 'additionalProperties',
]));

/**
 * Members whose own members are named by the CALLER, not by the API: a JSON
 * schema's `properties`, the two metadata maps, `logit_bias` (token ids), a
 * tool call's `arguments`, and a tool-use block's `input`. The path stops at
 * one of these whatever follows, because the next segment is the caller's
 * text even when it happens to spell a field name (`properties.reasoning`).
 * `input` is the Responses API's own top-level member, so it is caller-keyed
 * only below the top level.
 */
export const CALLER_KEYED_MEMBERS = Object.freeze(new Set(['properties', 'metadata', 'client_metadata', 'logit_bias', 'arguments']));
const CALLER_KEYED_BELOW_TOP = Object.freeze(new Set(['input']));

/** Marks a path cut at a segment outside the vocabulary, or below a caller-keyed member. */
export const PARAM_OTHER = '_other';
const PARAM_MAX_SEGMENTS = 6;
const PARAM_MAX_INPUT_CHARS = 256;

/**
 * A provider's `param`, rebuilt from PARAM_VOCABULARY: `messages[2].content`
 * becomes `messages.content`, `tools[0].function.parameters.properties.ssn`
 * becomes `tools.function.parameters.properties._other`, and a value that
 * starts outside the vocabulary becomes `_other`. Anything below a
 * caller-keyed member (CALLER_KEYED_MEMBERS) is cut the same way, in the
 * vocabulary or not. Undefined when there is no param. Idempotent, so a
 * boundary may apply it again to a value it was handed.
 *
 * What this does and does not promise: every segment of the result is a word
 * from the fixed list, never the caller's spelling of anything else. A name
 * the caller chose can still appear only if it is itself one of those words
 * AND sits where this function does not know the names are the caller's.
 */
export function reasonParam(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > PARAM_MAX_INPUT_CHARS) return undefined;
  // `a[0].b`, `a.[0].b` and `a.0.b` all name the same member.
  const segments = value
    .replace(/\[[^\]]{0,24}\]/g, '.')
    .split('.')
    .filter((s) => s !== '' && !/^\d+$/.test(s));
  if (segments.length === 0) return undefined;
  const out = [];
  for (const segment of segments) {
    if (out.length >= PARAM_MAX_SEGMENTS) break;
    // `_other` only ever ends a path this function built; keeping it as the
    // end is what makes a second pass a no-op.
    if (!PARAM_VOCABULARY.has(segment)) {
      out.push(PARAM_OTHER);
      break;
    }
    const callerKeyed = CALLER_KEYED_MEMBERS.has(segment) || (out.length > 0 && CALLER_KEYED_BELOW_TOP.has(segment));
    out.push(segment);
    if (callerKeyed) {
      if (out.length < segments.length) out.push(PARAM_OTHER);
      break;
    }
  }
  return out.join('.');
}

const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The machine fields of one error object. Never its message. */
function labelsOf(err) {
  if (!isPlainObject(err)) return {};
  // Google's envelope names its enumeration `status` (`INVALID_ARGUMENT`) and
  // puts the HTTP status in `code`.
  const code = reasonLabel(err.code) ?? reasonLabel(err.status);
  const type = reasonLabel(err.type);
  const param = reasonParam(err.param);
  return { ...(code ? { code } : {}), ...(type ? { type } : {}), ...(param ? { param } : {}) };
}

/** The error object of a parsed body: `{error: {...}}`, Google's `[{error}]`, or the body itself. */
function errorObjectOf(parsed) {
  const body = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isPlainObject(body)) return undefined;
  if (isPlainObject(body.error)) return body.error;
  // A bare envelope (`{code, type, param, message}`), as some gateways send.
  return body;
}

function parse(text) {
  if (typeof text !== 'string' || text.length === 0 || text.length > REASON_BODY_MAX_CHARS) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * What an upstream's error body says the failure was about:
 * `{ code?, type?, param? }`, each absent when the body does not carry it in
 * an acceptable shape. `{}` for a body that is not JSON, is too large, or is
 * not an error envelope.
 *
 * @param {string|undefined} text the error body, as read
 * @returns {{code?: string, type?: string, param?: string}}
 */
export function upstreamErrorReason(text) {
  const err = errorObjectOf(parse(text));
  if (!err) return {};
  const outer = labelsOf(err);
  // OpenRouter: the provider's own envelope, as text or already an object.
  const raw = isPlainObject(err.metadata) ? err.metadata.raw : undefined;
  const innerErr = isPlainObject(raw) ? errorObjectOf(raw) : errorObjectOf(parse(raw));
  const inner = innerErr ? labelsOf(innerErr) : {};
  // The provider's word over the gateway's, member by member.
  return { ...outer, ...inner };
}

/**
 * Upstreams whose errors stay status-only. Tinfoil serves the `private/*`
 * models: its answers arrive sealed, the enclave opens them, and nothing from
 * inside one is reported beyond what the usage line already carries. An error
 * envelope's identifiers are not content, but a private request is the one
 * place where "nothing more leaves" is the whole promise, so it is kept.
 */
export const STATUS_ONLY_PROVIDERS = Object.freeze(['tinfoil']);
const STATUS_ONLY = new Set(STATUS_ONLY_PROVIDERS);

/**
 * Whether an upstream's error body is read for a reason: a 4xx the status
 * alone does not already explain (401 a rejected key, 429 a rate limit),
 * from a provider that is not status-only. The provider must be named:
 * without one, nothing is read.
 */
export function shouldReadErrorReason(status, provider) {
  if (typeof provider !== 'string' || provider === '' || STATUS_ONLY.has(provider)) return false;
  return Number.isInteger(status) && status >= 400 && status <= 499 && status !== 401 && status !== 429;
}

/** `{code, type, param}` as the members a failed-candidate entry carries, already reduced. */
export function reasonFields(reason) {
  const code = reasonLabel(reason?.code);
  const type = reasonLabel(reason?.type);
  const param = reasonParam(reason?.param);
  return { ...(code ? { code } : {}), ...(type ? { type } : {}), ...(param ? { param } : {}) };
}

/** The same, as error-report fields. */
export function reasonReportFields(reason) {
  const r = reasonFields(reason);
  return {
    ...(r.code ? { upstream_code: r.code } : {}),
    ...(r.type ? { upstream_type: r.type } : {}),
    ...(r.param ? { upstream_param: r.param } : {}),
  };
}
