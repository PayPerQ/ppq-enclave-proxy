/**
 * Models that exactly one upstream can serve — and what to answer when the
 * enclave cannot serve them.
 *
 * Every direct candidate is an optimisation with OpenRouter behind it: when
 * one is skipped or fails, the loop in server.mjs moves on and OpenRouter
 * answers by the slower road. That encodes "anything we cannot serve direct,
 * OpenRouter can serve", and Venice is the provider for which it is false.
 * No `venice/*` id has an OpenRouter twin, so the fallback posts an id
 * OpenRouter has never heard of and the user reads back
 *
 *     venice/venice-uncensored-1-2 is not a valid model ID
 *
 * — a sentence that says the model does not exist, about a model that does,
 * for a request that failed for an unrelated reason (too many images, an
 * unsupported image type, `logit_bias`, a missing key).
 *
 * This module answers instead. It is a port of horse-power's
 * services/directProviders/directOnly.ts, narrowed to what the enclave can
 * know: a skip reason from the candidate builder, or the status of an attempt
 * that failed. The messages are hp's, so the two routes say the same thing.
 *
 * No upstream provider is ever named in a string the caller sees. They asked
 * for a PPQ model id; the answer talks about that id and what to do next.
 *
 * Pure: no I/O, no clock. Nothing here is logged or retained; the only
 * request-derived values in a message are the model id and a field NAME,
 * both returned to the caller who sent them.
 */

/**
 * Namespaces with no OpenRouter twin. The enclave holds no catalog, so this is
 * stated rather than derived — the same list, for the same reason, as the
 * family binding in upstreamBinding.mjs. Keep in sync with hp
 * directOnly.ts DIRECT_ONLY_SEEDS.
 */
export const DIRECT_ONLY_NAMESPACES = Object.freeze([
  Object.freeze({ prefix: 'venice/', provider: 'venice' }),
  // Abliteration AI's namespace (horse-power #1371).
  Object.freeze({ prefix: 'abliteration/', provider: 'abliteration' }),
]);

/**
 * Exact model ids with MORE than their namespace's one upstream. Judged
 * before the namespace list, and by equality, never by prefix: only the ids
 * named here are widened, and anything that merely starts like one keeps its
 * namespace's single upstream.
 *
 * Four Abliteration AI models are also hosted by Venice and have two
 * upstreams: Abliteration AI, then Venice behind it (horse-power #1371,
 * #1693, abliterationSeed.ts). `providers` is the order they are tried in. Each is
 * listed under both of its ids: the `abliteration/` id it is published under,
 * and the `venice/` id it was first published under, which hp still accepts
 * as an alias and a client may still send (for arlen-1, the id Venice
 * discovery listed it under, `venice/arlen-1`). Keep in step with
 * upstreamBinding.mjs MODEL_BINDINGS.
 */
const ABLITERATION_THEN_VENICE = Object.freeze({
  provider: 'abliteration',
  providers: Object.freeze(['abliteration', 'venice']),
});
export const DIRECT_ONLY_MODELS = Object.freeze({
  'abliteration/abliterated-model-large-flash': ABLITERATION_THEN_VENICE,
  'abliteration/abliterated-model-large-flash-v2': ABLITERATION_THEN_VENICE,
  'abliteration/abliterated-model-large-v2': ABLITERATION_THEN_VENICE,
  'abliteration/arlen-1': ABLITERATION_THEN_VENICE,
  'venice/abliteration-abliterated-model-large-flash': ABLITERATION_THEN_VENICE,
  'venice/abliteration-abliterated-model-large-flash-v2': ABLITERATION_THEN_VENICE,
  'venice/abliteration-abliterated-model-large-v2': ABLITERATION_THEN_VENICE,
  'venice/arlen-1': ABLITERATION_THEN_VENICE,
});

/**
 * The providers that may serve a direct-only model, in the order they are
 * tried: a namespace's `providers` when it names several, else its one
 * `provider` (every other namespace, and a tier hp declared).
 */
export function directOnlyProviders(target) {
  if (!target) return [];
  return Array.isArray(target.providers) && target.providers.length > 0 ? [...target.providers] : [target.provider];
}

/**
 * The namespace `model` belongs to, or undefined when it is not direct-only.
 * Matched the way the family binding matches (upstreamBinding.mjs): case-
 * folded, a leading `~` (OpenRouter's alias prefix) stripped — so `Venice/x`
 * or `~venice/x` cannot slip past the namespace onto the OpenRouter terminal
 * (CodeRabbit, hp #1220). The caller's spelling is still what the refusal
 * echoes; only the match is normalised.
 */
export function directOnlyNamespaceFor(model) {
  if (typeof model !== 'string' || model.length === 0) return undefined;
  const normalized = model.toLowerCase().replace(/^~/, '');
  if (Object.hasOwn(DIRECT_ONLY_MODELS, normalized)) return DIRECT_ONLY_MODELS[normalized];
  return DIRECT_ONLY_NAMESPACES.find((ns) => normalized.startsWith(ns.prefix));
}

/** True when falling back to OpenRouter for this model would produce a lie. */
export function isDirectOnlyModel(model) {
  return directOnlyNamespaceFor(model) !== undefined;
}

/**
 * A provider name as hp spells them (`fireworks`, `venice`, …). A declared
 * target naming anything else — OpenRouter above all, which would make the
 * terminal both the fallback and "the one upstream" — is ignored.
 */
const DECLARED_PROVIDER_RE = /^[a-z][a-z0-9_-]{1,31}$/;

/**
 * The direct-only target for this request: the namespace list above, else
 * what hp's /authorize declared beside the candidate list as
 * `direct_only: { provider }` (horse-power #1220).
 *
 * The second source exists because not every direct-only model has a
 * namespace. A derived twin such as `deepseek-v4.1-flash-1017-ultrafast` is a
 * serving TIER that exists only as a Fireworks router: its base slug is an
 * ordinary OpenRouter model, so the terminal would not even error — it would
 * serve the standard tier at the standard rate under the premium name, which
 * is worse than "not a valid model ID". The enclave holds no catalog and
 * cannot know which bare ids are such twins; hp does, and says so.
 *
 * The list is a FLOOR, not a default: hp's answer is taken on top of it and
 * can only add a refusal, never switch a namespace off. A malformed
 * declaration (not an object, a provider that is not a plain token, or
 * `openrouter`) is ignored, so an hp bug degrades to today's behaviour.
 */
export function directOnlyFor(model, declared) {
  const ns = directOnlyNamespaceFor(model);
  if (ns) return ns;
  const provider = declared && typeof declared === 'object' ? declared.provider : undefined;
  if (typeof provider !== 'string' || !DECLARED_PROVIDER_RE.test(provider) || provider === 'openrouter') {
    return undefined;
  }
  return { provider };
}

export const DIRECT_ONLY_UNSUPPORTED_CODE = 'direct_only_model_unsupported_request';
export const DIRECT_ONLY_UNAVAILABLE_CODE = 'direct_only_model_unavailable';
export const DIRECT_ONLY_RATE_LIMITED_CODE = 'direct_only_model_rate_limited';
export const DIRECT_ONLY_UPSTREAM_CODE = 'direct_only_model_upstream_error';
export const DIRECT_ONLY_NOT_FOUND_CODE = 'model_not_found';

const unavailable = (model) => ({
  status: 503,
  type: 'api_error',
  code: DIRECT_ONLY_UNAVAILABLE_CODE,
  message: `The model "${model}" is temporarily unavailable. Please try again shortly.`,
});
const notFound = (model) => ({
  status: 404,
  type: 'invalid_request_error',
  code: DIRECT_ONLY_NOT_FOUND_CODE,
  message: `The model "${model}" does not exist or is not available to your account.`,
});
const rateLimited = (model) => ({
  status: 429,
  type: 'rate_limit_error',
  code: DIRECT_ONLY_RATE_LIMITED_CODE,
  message: `The model "${model}" is rate limited right now. Please retry in a few seconds.`,
});
const upstreamError = (model) => ({
  status: 502,
  type: 'api_error',
  code: DIRECT_ONLY_UPSTREAM_CODE,
  message: `The model "${model}" could not be served because of an upstream error. Please try again; if it persists, contact support.`,
});
const unsupported = (message) => ({
  status: 400,
  type: 'invalid_request_error',
  code: DIRECT_ONLY_UNSUPPORTED_CODE,
  message,
});

/**
 * Skip reasons that mean "real model, not reachable from here right now":
 * no tunnel or key provisioned, a family/host pairing the binding refused,
 * a row hp disabled. A retry may succeed; nothing about the request is wrong.
 */
const UNAVAILABLE_REASONS = new Set(['no_tunnel_or_key', 'upstream_not_bound_to_family', 'model_disabled']);

/**
 * Skip reasons that mean the caller asked for something this model cannot do,
 * with the sentence that says so. `ctx` carries what the candidate states
 * about the row. Mirror of hp directOnly.ts REASON_TABLE.
 */
const UNSUPPORTED_MESSAGES = {
  web_search_requires_openrouter: (m) =>
    `The model "${m}" does not support web search. Retry without the web search plugin or tool, or choose a model that supports it.`,
  zdr_requested: (m) =>
    `The model "${m}" does not support zero data retention. Retry without "provider.zdr", or choose a model that supports it.`,
  or_routing_suffix: (m) =>
    `The model "${m}" does not support routing suffixes. Request the model id without the ":" suffix.`,
  unsupported_field: (m, field) =>
    field
      ? `The request field "${field}" is not supported by the model "${m}". Remove it and retry.`
      : `The request contains a field the model "${m}" does not support. Remove it and retry.`,
  unsupported_message_field: (m) =>
    `A message in this request carries a field the model "${m}" does not support. Remove it and retry.`,
  // Two answers, because "remove the image" is wrong advice on a row that
  // takes images: there the skip means a format or transport this route
  // cannot carry (heic, gif, a remote URL, a file part, an oversized image).
  non_text_content: (m, _field, ctx) =>
    ctx.supportsImages
      ? `The model "${m}" accepts text and PNG, JPEG or WebP images sent as base64 data URLs. Remove other attachments, remote image URLs or oversized images and retry.`
      : `The model "${m}" accepts text-only messages. Remove image or file content from the conversation and retry.`,
  // The limit is the one the request was actually held to (upstreams.mjs puts
  // it in the skip), so the sentence cannot disagree with the refusal.
  too_many_images: (m, field, ctx) => {
    const max = Number.parseInt(field, 10);
    // Abliteration AI counts images across the whole request, not per message.
    if (ctx.provider === 'abliteration' && Number.isInteger(max) && max >= 0) {
      return `The model "${m}" accepts at most ${max} image${max === 1 ? '' : 's'} per request, counted across the whole conversation. Remove earlier images and retry.`;
    }
    return Number.isInteger(max) && max >= 0
      ? `The model "${m}" accepts at most ${max} image${max === 1 ? '' : 's'} per message. Send fewer images in one message and retry.`
      : `The model "${m}" accepts fewer images per message than this request sent. Send fewer images in one message and retry.`;
  },
  tools_unsupported_by_model: (m) =>
    `The model "${m}" does not support tool calling. Retry without "tools", or choose a model that supports it.`,
  response_format_unsupported: (m) =>
    `The model "${m}" does not support the requested "response_format". Retry without it, or choose a model that supports it.`,
  malformed_messages: (m) =>
    `The "messages" array is not valid for the model "${m}". Each message needs a role and text content.`,
  endpoint_not_chat_completions: (m) => `The model "${m}" is only available on the chat completions endpoint.`,
  // Enclave-only (no hp counterpart): the dialect relay has no direct path
  // for this provider, so a direct-only model cannot be served on it.
  endpoint_not_served_direct: (m) => `The model "${m}" is not available on this endpoint.`,
  unmappable_field: (m, field) =>
    field
      ? `The request field "${field}" is not supported by the model "${m}". Remove it and retry.`
      : `The request contains an option the model "${m}" cannot be served with. Remove it and retry.`,
};

/**
 * A field name is caller text. It is echoed only when it looks like one, so a
 * hostile key cannot put markup or a paragraph into our error message.
 */
const FIELD_NAME_RE = /^[A-Za-z0-9_.\-]{1,64}$/;

/**
 * WHY one provider could not serve the request, as a token for the error
 * report (errorReport.mjs `reason`) and, where one was named, the request
 * field it was about. The refusal's status and sentence say what the caller
 * is told; this says what happened, which the status alone does not: a 400
 * is a field the model does not take, a safety refusal, too many images, a
 * search the route cannot run, and so on. Content-free: a closed vocabulary
 * plus a field NAME that already passed FIELD_NAME_RE.
 *
 * Follows classifyForProvider branch for branch, so the reason always
 * describes the answer that was given.
 *
 * @returns {{reason: string, field?: string}}
 */
export function refusalReasonForProvider({ provider, skipped, failed }) {
  const own = (failed || []).filter((f) => f.provider === provider);
  const failure = own.find((f) => f.kind === 'content_policy') ?? own[0];
  if (failure) {
    const s = failure.status;
    if (s === 429) return { reason: 'UPSTREAM_RATE_LIMITED' };
    if (failure.kind === 'content_policy') return { reason: 'CONTENT_POLICY' };
    if (failure.kind === 'too_many_images') return { reason: 'UPSTREAM_TOO_MANY_IMAGES' };
    if (failure.kind === 'unsupported_media') return { reason: 'UPSTREAM_UNSUPPORTED_MEDIA' };
    if (s === 400 || s === 404 || s === 422) return { reason: 'UPSTREAM_REJECTED_REQUEST' };
    if (s === 401 || s === 403) return { reason: 'UPSTREAM_REJECTED_KEY' };
    return { reason: Number.isInteger(s) && s > 0 ? 'UPSTREAM_ERROR_STATUS' : 'UPSTREAM_NO_ANSWER' };
  }
  const skip = (skipped || []).find((s) => s.provider === provider);
  if (!skip) return { reason: 'NOT_OFFERED' };
  // The skip's own name, in the report's token shape. One this build does not
  // know still reports, as itself, when it is shaped like a token.
  const token = typeof skip.reason === 'string' ? skip.reason.toUpperCase() : '';
  const reason = REPORT_REASON_RE.test(token) ? token : 'SKIPPED';
  const field =
    FIELD_NAMING_SKIPS.has(skip.reason) && typeof skip.field === 'string' && FIELD_NAME_RE.test(skip.field)
      ? skip.field
      : undefined;
  return field ? { reason, field } : { reason };
}

/**
 * Skip reasons whose `field` NAMES something in the request. Other skips use
 * the same slot for a value, which also passes the shape check and must not
 * be reported as a field: `too_many_images` puts the image limit there, a
 * binding violation the upstream host. Explicit, so a new skip reports no
 * field until someone decides its field is a name (CodeRabbit on #510).
 */
const FIELD_NAMING_SKIPS = new Set(['unmappable_field', 'unsupported_field', 'unsupported_message_field', 'non_text_content']);

/** The shape errorReport.mjs accepts for `reason`. */
const REPORT_REASON_RE = /^[A-Z][A-Z0-9_]{1,40}$/;

/** One provider's outcome, judged alone. See classifyDirectOnlyRefusal. */
function classifyForProvider({ model, provider, skipped, failed, supportsImages }) {
  // A provider can appear more than once in hp's list (normalizeCandidates
  // does not deduplicate direct candidates), so it can have several failures.
  // A safety refusal among them is the one that answers: it must not be
  // hidden behind an earlier 5xx from the same provider (CodeRabbit on #496).
  const own = (failed || []).filter((f) => f.provider === provider);
  const failure = own.find((f) => f.kind === 'content_policy') ?? own[0];
  if (failure) {
    const s = failure.status;
    if (s === 429) return rateLimited(model);
    // What the provider's own error envelope said the failure was about,
    // when the candidate loop read it (directFailureBody.mjs; Abliteration AI
    // only). Its platform safety filter answers a match 403
    // `policy_violation`: the caller's content, not our credential, so "try
    // again shortly" would invite a retry that can only be refused again. A
    // 403 WITHOUT that kind (a permission problem on our key, an envelope
    // that did not parse) falls through to the status rules below and reads
    // as the outage it is. Mirror of hp directOnly.ts.
    if (failure.kind === 'content_policy') {
      return unsupported(
        `The request was declined by the safety policy that applies to the model "${model}". Change the request and retry.`,
      );
    }
    // A caller's image the provider refused after our own checks passed it.
    if (failure.kind === 'too_many_images') {
      return unsupported(
        `The model "${model}" accepts fewer images than this request sent. Send fewer images and retry.`,
      );
    }
    if (failure.kind === 'unsupported_media') {
      return unsupported(
        `The model "${model}" could not read an image in this request. Send PNG, JPEG or WebP images as base64 data URLs and retry.`,
      );
    }
    // Ours, not the caller's: the allowlist drifted (400/422) or the wire
    // model id is wrong (404). Loud and not worth retrying.
    if (s === 400 || s === 404 || s === 422) return upstreamError(model);
    // 401/403 is OUR key being rejected — an outage from the caller's side —
    // and everything else is the upstream being down or slow.
    return unavailable(model);
  }

  const skip = (skipped || []).find((s) => s.provider === provider);
  // hp offered no candidate for this provider at all: it is off, or the id is
  // not published. Neither clears on a retry.
  if (!skip) return notFound(model);

  if (UNAVAILABLE_REASONS.has(skip.reason)) return unavailable(model);
  if (skip.reason === 'model_not_in_catalog') return notFound(model);

  const message = UNSUPPORTED_MESSAGES[skip.reason];
  // A reason this table does not know: say the request cannot be served
  // rather than invent advice, and never fall through to OpenRouter.
  if (!message) return unsupported(`The model "${model}" cannot be served for this request.`);
  const field = typeof skip.field === 'string' && FIELD_NAME_RE.test(skip.field) ? skip.field : undefined;
  return unsupported(message(model, field, { supportsImages: supportsImages === true, provider }));
}

/**
 * Which answer wins when a model has several upstreams and none served it.
 * Most retryable first: an upstream that was down or busy means a retry may
 * succeed even if another upstream could never take the request, so "try
 * again" beats "change your request". A 400 is the answer only when no
 * upstream gave a better one, and a 404 only when nothing was even offered.
 */
const STATUS_PRIORITY = [503, 429, 502, 400, 404];

/**
 * What to answer for a direct-only model the enclave could not serve.
 *
 * `provider` names the model's one upstream; `providers` names several, in
 * the order they were tried (directOnlyProviders). With several, each is
 * judged on its own outcome exactly as a single one is, and the answers are
 * combined by STATUS_PRIORITY; among equals the FIRST provider's answer is
 * given, since that is the upstream the model is sourced from.
 *
 * One outcome is not combined at all: a provider's safety filter refusing the
 * caller's content (`kind: 'content_policy'` on its failure). That is the
 * answer whatever another upstream did or would have done; the candidate loop
 * does not send the same content to the next upstream either.
 *
 * `skipped` / `failed` are the lists the candidate loop already keeps. A skip
 * means the attempt was never made; a failure means it was made and the
 * upstream said no.
 *
 * @param {{model: string, provider?: string, providers?: string[],
 *          skipped: Array<{provider:string,reason:string,field?:string}>,
 *          failed: Array<{provider:string,status?:number,kind?:string}>, supportsImages?: boolean}} input
 * @returns {{status:number,type:string,code:string,message:string}}
 */
export function classifyDirectOnlyRefusal(input) {
  return pickDirectOnlyAnswer(input).refusal;
}

/**
 * WHY classifyDirectOnlyRefusal answered as it did, for the error report:
 * the reason token, and the request field when one was named, of the SAME
 * provider whose answer was given. Kept beside the refusal rather than on it:
 * the refusal object is what the caller is answered with, and horse-power's
 * conformance tests hold it equal to hp's own, field for field.
 *
 * @returns {{reason: string, field?: string}}
 */
export function directOnlyRefusalReason(input) {
  return pickDirectOnlyAnswer({ model: '', ...input }).why;
}

/** Each provider's answer and why, and the one that wins (STATUS_PRIORITY). */
function pickDirectOnlyAnswer({ model, provider, providers, skipped, failed, supportsImages }) {
  const list = Array.isArray(providers) && providers.length > 0 ? providers : [provider];
  const answers = list.map((p) => ({
    provider: p,
    refusal: classifyForProvider({ model, provider: p, skipped, failed, supportsImages }),
    why: refusalReasonForProvider({ provider: p, skipped, failed }),
  }));
  const policy = answers.find((a) =>
    (failed || []).some((f) => f.provider === a.provider && f.kind === 'content_policy'),
  );
  if (policy) return policy;
  for (const status of STATUS_PRIORITY) {
    const hit = answers.find((a) => a.refusal.status === status);
    if (hit) return hit;
  }
  return answers[0];
}
