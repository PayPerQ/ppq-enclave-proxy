/**
 * Direct-provider eligibility gate — a faithful port of horse-power
 * services/directProviders/eligibility.ts.
 *
 * WHY THIS LIVES IN THE ENCLAVE (unlike the rest of the direct-provider
 * subsystem, which stays in hp): the decision depends on the DECRYPTED request
 * body (top-level fields, per-message fields, content shape) that hp never sees.
 * So the *catalog/policy* stays in hp (it builds the upstream candidate list at
 * /authorize) and this *content* gate runs here on the plaintext payload.
 *
 * PURE by design: no env, no fetch, no logging, and it never mutates the payload.
 * Allowlist, not denylist: an unknown field bails to OpenRouter (the safe
 * status quo) rather than 422-ing a direct provider. A failed/ineligible direct
 * attempt always falls back to OpenRouter, so being wrong here is at worst a
 * missed optimization, never a hard failure.
 *
 * DRIFT HAZARD: keep behaviourally identical to eligibility.ts (guarded by hp's
 * conformance test). isFree + isRowEnabled are inlined (hp imports them).
 */

/** hp models.service.ts isFree — exact-slug list. */
export function isFree(model) {
  return model === 'ppq/free' || model === 'openrouter/free';
}

/**
 * True when a free alias reached us WITHOUT hp's `is_free` directive, in which
 * case the enclave must refuse instead of serving it on the paid path.
 *
 * hp initialises `resolved_model = model` and overwrites it only on success, so
 * a resolution failure returns the raw slug alongside `is_free: false` — and the
 * enclave cannot tell that apart from a successful resolution, since both are
 * non-empty strings. `openrouter/free` is a real OpenRouter slug, so such a
 * request WOULD be served, with no applyFreeModelStrip: any `web` plugin the
 * caller attached survives and PPQ buys it on a request that must cost $0.
 *
 * Pure so it can be tested without standing up the server; the caller turns a
 * true into a 400, which sends the client back to the normal path.
 */
export function refusesUnauthorizedFree(model, authIsFree) {
  return isFree(model) && authIsFree !== true;
}
/** hp directProviders/types.ts isRowEnabled — admin override wins. */
function isRowEnabled(row) {
  return row.enabledOverride ?? row.enabled;
}

// Fields copied verbatim into the direct-provider request body (OpenAI dialect).
// Deliberately absent: OpenRouter's `reasoning` object (translated, see
// canonicalizeReasoningObject) and its `usage` accounting flag (unhonored, see
// UNHONORED_CLIENT_FIELDS).
export const ALLOWED_FIELDS = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'top_k',
  'min_p',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'n',
  'seed',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'logprobs',
  'top_logprobs',
  'logit_bias',
  'response_format',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'reasoning_effort',
  'user',
]);

// Fields copied verbatim on the Anthropic `/messages` dialect (Phase 2 upstreams).
export const ALLOWED_MESSAGES_FIELDS = new Set([
  'model',
  'messages',
  'system',
  'stream',
  'max_tokens',
  'temperature',
  'top_p',
  'top_k',
  'stop_sequences',
  'tools',
  'tool_choice',
  'metadata',
  'thinking',
  'context_management',
  'output_config',
]);

// PPQ-internal / already-consumed fields: not forwarded, but NOT a bail reason.
export const IGNORED_FIELDS = new Set([
  'query_source',
  'session_id',
  'chat_id',
  'tool_id',
  'zdr',
  'search_mode',
  'credit_id',
  'api_key',
  // PPQ-internal, never forwarded upstream. `plugins` rides on EVERY chat
  // request from the web app (it arrives as [] when no search was asked for)
  // and `data_source` is vestigial on this path — between them they
  // disqualified 100% of UI traffic from the direct providers. Ignoring
  // `plugins` is safe because requestsWebSearch() runs BEFORE the allowlist
  // sweep, so a `web` plugin still forces the OpenRouter fallback.
  'plugins',
  'data_source',
]);

// Third-party client fields we honor on NEITHER path, so they must not cost
// the direct route: dropping them changes nothing the caller receives.
// `store` (no retrieval surface exists), OpenAI's `prompt_cache_key` cache
// HINT and its camelCase Vercel-AI-SDK spelling (prefix caching happens on
// the prompt itself), and two client-internal knobs. Mirror of hp
// eligibility.ts UNHONORED_CLIENT_FIELDS (#861) — landed there 2026-09-02;
// until this mirror every opencode/codex request through the enclave bailed
// `unsupported_field store` to OpenRouter. Deliberately NOT `thinking` or
// `service_tier` (dropping either would change the answer or the tier).
/**
 * Direct providers for whose rows `thinking`, sent on the chat dialect, is
 * taken off the caller's hands instead of refused.
 *
 * Everywhere else `thinking` on chat bails to OpenRouter, which carries it to
 * a model that honours it. These providers' models exist on no other route
 * (directOnly.mjs), so the bail was a refusal: one API customer's client sent
 * it on every request for `abliteration/abliterated-model-large-v2` and was
 * refused 20,732 times in a day (2026-11-26).
 *
 * What happens to it is the provider's business (upstreams.mjs):
 *  - Abliteration AI HONOURS a subset, probed 2026-11-26 on all three models:
 *    a boolean, or an object with ONLY `type: "enabled" | "disabled"`
 *    (`disabled` reported 0 reasoning tokens on all three; on Large V2 the
 *    provider documents it as lowest effort with the trace hidden, not a
 *    true off). `budget_tokens` and
 *    `type: "adaptive"` answer 400. So it is forwarded reduced to that subset
 *    (abliterationThinking), never as received.
 *  - Venice: dropped, as the /v1/messages translation does for its models.
 * Mirror of hp eligibility.ts CHAT_THINKING_ABSORBED_PROVIDERS.
 */
export const CHAT_THINKING_ABSORBED_PROVIDERS = new Set(['venice', 'abliteration']);

/** The three values Anthropic documents for `thinking.type`. */
const THINKING_TYPES = new Set(['enabled', 'disabled', 'adaptive']);

/**
 * Whether `thinking` on a chat request for this row is absorbed: the row's
 * provider is one of the above and the value is Anthropic's object in one of
 * its documented types, or, for Abliteration AI, the boolean its API also
 * takes. Anything else under that name (a string, an unknown type) is still
 * an unsupported field, named to the caller.
 */
export function absorbsChatThinking(row, value) {
  if (!row || !CHAT_THINKING_ABSORBED_PROVIDERS.has(row.provider)) return false;
  if (typeof value === 'boolean') return row.provider === 'abliteration';
  return typeof value === 'object' && value !== null && !Array.isArray(value) && THINKING_TYPES.has(value.type);
}

export const UNHONORED_CLIENT_FIELDS = new Set([
  'store',
  'prompt_cache_key',
  'promptCacheKey',
  // OpenAI's cache-RETENTION hint — same posture as prompt_cache_key (hp #997).
  'prompt_cache_retention',
  // OpenRouter's usage-accounting request flag (`usage: {include: true}`):
  // asks OpenRouter to put token counts on the response. The direct path
  // pins `stream_options.include_usage` and returns usage on every
  // response regardless, so the caller receives exactly what it asked for
  // without the field. 14.2k bails/wk on the Foundry-mirrored models, 10k
  // from one client (hp #1139). Mirror of hp eligibility.ts.
  'usage',
  // Ollama-client fields (`options`, `keep_alive`, `think`, `num_gpu`) and a
  // client-internal `source_ip`, sent by tools that speak Ollama's dialect
  // to an OpenAI-compatible endpoint. OpenRouter ignores every one of them
  // (undocumented parameters are dropped), so the direct path dropping them
  // changes nothing the caller receives. ~1.1k bails/wk (hp #1139 phase 3).
  'options',
  'keep_alive',
  'think',
  'num_gpu',
  'source_ip',
  'compact_model',
  'inheritProjectContext',
  // A literal `extra_body` key. The OpenAI Python SDK's `extra_body` option
  // is merged into the body client-side and never reaches the wire; the JS
  // SDK has no such option, so code ported from Python sends it as a
  // top-level key. OpenRouter ignores it (verified 2026-11-11: a bogus
  // `provider.only` pin inside `extra_body` is served normally while the
  // same pin at top level is refused), so dropping it changes nothing the
  // caller receives. Its members are NOT unwrapped — that would honor what
  // OpenRouter does not. 11.7k bails/wk, all on Gemini rows, 2 API callers
  // (#425). Mirror of hp eligibility.ts (hp #1247).
  'extra_body',
]);

// Keys permitted on each chat-completions messages[] entry. `reasoning_content`
// is allowed (Fireworks accepts it, prefix-caches on it). `reasoning` (the
// OpenRouter response echo agentic clients stamp on assistant turns) and
// `reasoning_details` are admitted but never forwarded verbatim:
// projectAllowedFields renames a string `reasoning` to `reasoning_content` on
// Fireworks rows and DROPS it elsewhere; a `reasoning_details` array replays
// its text entries as `reasoning_content` on Fireworks rows (#256) and is
// dropped elsewhere. A non-string `reasoning` still bails. Mirror of hp
// eligibility.ts.
export const ALLOWED_MESSAGE_FIELDS = new Set([
  'role',
  'content',
  'name',
  'tool_calls',
  'tool_call_id',
  'reasoning_content',
  'reasoning',
  'reasoning_details',
  // Message-level Anthropic cache breakpoints (opencode ≥1.18). Ephemeral
  // shape only; projection keeps them for anthropic rows (the translator
  // attaches to the last translated block) and strips them elsewhere.
  // Mirror of hp eligibility.ts.
  'cache_control',
  // Moonshot's chain-of-thought id, echoed back on assistant turns by
  // clients that replay Kimi responses verbatim. No provider on the direct
  // path consumes it (Fireworks 400s on unknown message members), so it is
  // admitted here and DROPPED at projection for every row — the same
  // documented-drop posture as `reasoning`. Chat dialect only: the
  // /messages allowlist (ALLOWED_MESSAGES_MESSAGE_FIELDS) is untouched and
  // keeps bailing it. 2.2k bails/wk (hp #1139). Mirror of hp eligibility.ts.
  'cot_id',
]);

// Anthropic `safeguards`: an array of objects, each naming its `type`.
export function isSafeguardsArray(value) {
  return (
    Array.isArray(value) &&
    value.every((s) => s !== null && typeof s === 'object' && !Array.isArray(s) && typeof s.type === 'string' && s.type !== '')
  );
}

// Two shapes Claude Code sends on /v1/messages (2.1.x, captured 2026-12-03),
// each enabled by an `anthropic-beta` and answered 400 without it, by
// Anthropic and through Respan alike:
//  - a message-level `output_config` (beta `per-turn-control-*`): the output
//    settings for the turns after that message, on a mid-conversation
//    `system` message;
//  - a `tool_addition` content block (beta `mid-conversation-tool-changes-*`
//    or `inline-tools-*`): a tool made available from that point on.
// Admitted here for a provider on Anthropic's own wire only, where the
// projection sends `messages` as is. The gate does not see headers: the
// Messages relay skips the candidate when the beta is missing (messages.mjs).
// Any other provider has neither and keeps bailing.
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A `tool_addition` block: a `tool` object naming its `type`. */
function isToolAdditionBlock(block) {
  if (!isPlainObject(block.tool) || typeof block.tool.type !== 'string' || block.tool.type === '') return false;
  return block.cache_control === undefined || isEphemeralCacheControl(block.cache_control);
}

/** True when any message carries its own `output_config`. */
export function hasMessageOutputConfig(messages) {
  return Array.isArray(messages) && messages.some((m) => isPlainObject(m) && m.output_config !== undefined);
}

/** True when any message content holds a `tool_addition` block. */
export function hasToolAdditionBlock(messages) {
  return (
    Array.isArray(messages) &&
    messages.some((m) => Array.isArray(m?.content) && m.content.some((b) => b?.type === 'tool_addition'))
  );
}

// The only cache_control shape Anthropic documents: {type:'ephemeral'},
// optionally with ttl '5m'/'1h'. Anything else keeps bailing.
export function isEphemeralCacheControl(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const key of Object.keys(value)) {
    if (key !== 'type' && key !== 'ttl') return false;
  }
  if (value.type !== 'ephemeral') return false;
  if (value.ttl !== undefined && value.ttl !== '5m' && value.ttl !== '1h') return false;
  return true;
}

// The members OpenRouter documents on its `reasoning` config object. An
// unrecognized member is a knob we cannot honor — bail, OpenRouter serves it.
const REASONING_OBJECT_MEMBERS = new Set(['effort', 'max_tokens', 'exclude', 'enabled']);

/**
 * Translate OpenRouter's `reasoning` object into the canonical
 * `reasoning_effort` every provider path already speaks. Byte-parity port of
 * hp's canonicalizeReasoningObject (eligibility.ts) — see the design doc
 * "Reasoning Canonicalization" (2026-09-03) for the decision log: effort wins
 * over max_tokens and the legacy field; budgets bucket low/medium/high
 * (capped — xhigh is Anthropic-only); enabled:true alone means 'medium';
 * enabled:false BAILS (honoring an explicit "off" wrongly is worse than
 * routing to OpenRouter) unless `allowOff` (the row's hp-sent `reasoning_off`
 * flag), where a bare enabled:false becomes effort 'none'; exclude is consumed
 * (direct paths never stream reasoning content regardless).
 */
export function canonicalizeReasoningObject(reasoning, opts = {}) {
  if (reasoning === null || typeof reasoning !== 'object' || Array.isArray(reasoning)) {
    return { bailMember: 'reasoning' };
  }
  for (const key of Object.keys(reasoning)) {
    if (!REASONING_OBJECT_MEMBERS.has(key)) return { bailMember: `reasoning.${key}` };
  }
  if (reasoning.enabled !== undefined && typeof reasoning.enabled !== 'boolean') {
    return { bailMember: 'reasoning.enabled' };
  }
  if (reasoning.exclude !== undefined && typeof reasoning.exclude !== 'boolean') {
    return { bailMember: 'reasoning.exclude' };
  }
  if (reasoning.enabled === false) {
    if (opts.allowOff === true && reasoning.effort === undefined && reasoning.max_tokens === undefined) {
      return { effort: 'none' };
    }
    return { bailMember: 'reasoning.enabled' };
  }
  if (reasoning.effort !== undefined) {
    if (typeof reasoning.effort !== 'string' || reasoning.effort === '') {
      return { bailMember: 'reasoning.effort' };
    }
    return { effort: reasoning.effort };
  }
  if (reasoning.max_tokens !== undefined) {
    // OpenRouter's contract is a positive INTEGER token budget — a fractional
    // value is an invalid shape to bail on, not one to helpfully round.
    if (!Number.isInteger(reasoning.max_tokens) || reasoning.max_tokens <= 0) {
      return { bailMember: 'reasoning.max_tokens' };
    }
    if (reasoning.max_tokens <= 2048) return { effort: 'low' };
    if (reasoning.max_tokens <= 8192) return { effort: 'medium' };
    return { effort: 'high' };
  }
  if (reasoning.enabled === true) return { effort: 'medium' };
  // `{}` or `{exclude: bool}` alone: nothing to configure — consumed.
  return {};
}

// Gemini safety categories/thresholds the compat surface documents. Bounded
// so an unknown value bails (named) rather than 400ing. Mirror of hp.
const SAFETY_CATEGORIES = new Set([
  'HARM_CATEGORY_HATE_SPEECH',
  'HARM_CATEGORY_DANGEROUS_CONTENT',
  'HARM_CATEGORY_HARASSMENT',
  'HARM_CATEGORY_SEXUALLY_EXPLICIT',
  'HARM_CATEGORY_CIVIC_INTEGRITY',
]);
const SAFETY_THRESHOLDS = new Set([
  'BLOCK_NONE',
  'BLOCK_ONLY_HIGH',
  'BLOCK_MEDIUM_AND_ABOVE',
  'BLOCK_LOW_AND_ABOVE',
  'HARM_BLOCK_THRESHOLD_UNSPECIFIED',
  'OFF',
]);

// Validate a top-level `safety_settings` array (Vertex compat). Returns the
// unhonorable member, or undefined when the array is wire-valid. Vertex was
// live-probed 2026-09-08: it accepts AND honors this shape. Mirror of hp.
export function validateSafetySettings(value) {
  if (!Array.isArray(value) || value.length === 0) return { bailMember: 'safety_settings' };
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { bailMember: 'safety_settings' };
    }
    for (const key of Object.keys(entry)) {
      if (key !== 'category' && key !== 'threshold' && key !== 'method') {
        return { bailMember: `safety_settings.${key}` };
      }
    }
    if (!SAFETY_CATEGORIES.has(entry.category)) return { bailMember: 'safety_settings.category' };
    if (!SAFETY_THRESHOLDS.has(entry.threshold)) return { bailMember: 'safety_settings.threshold' };
  }
  return {};
}

// Keys permitted on a `/messages` messages[] entry (Anthropic shape: role + content).
export const ALLOWED_MESSAGES_MESSAGE_FIELDS = new Set(['role', 'content']);

const ELIGIBLE = { eligible: true };

function bail(reason, offendingField) {
  return offendingField ? { eligible: false, reason, offendingField } : { eligible: false, reason };
}

/** Models with PPQ-specific routing semantics that only OpenRouter can serve. */
function isRouterModel(model) {
  return model === 'openrouter/auto' || model === 'auto' || model.startsWith('autorouter/');
}

/**
 * True when the request asks for web search in either encoding OpenRouter accepts:
 * the `web` plugin, or the `openrouter:web_search` server tool. Both are executed
 * by OpenRouter only; a direct provider silently ignores them, so a web-search
 * request must route to OpenRouter. Pure — inspects only plugins/tools shape.
 */
function requestsWebSearch(payload) {
  const plugins = payload?.plugins;
  if (Array.isArray(plugins) && plugins.some((p) => p?.id === 'web')) return true;
  const tools = payload?.tools;
  // BOTH wire forms: `web_search` is PPQ's provider-neutral public tool type
  // (frontend #2524) and is what the app emits for Auto mode today;
  // `openrouter:web_search` is the legacy shape still in stored conversations.
  // Matching only the legacy one let every Auto-mode search through to a direct
  // provider, which drops the tool and answers with no results and NO error.
  if (Array.isArray(tools) && tools.some(isWebSearchServerTool)) {
    return true;
  }
  return false;
}

/**
 * True for the web-search SERVER TOOL in either wire form: `web_search`, PPQ's
 * provider-neutral public type, and the legacy `openrouter:web_search` that
 * stored conversations still replay. Mirror of hp eligibility.ts.
 */
export function isWebSearchServerTool(tool) {
  return tool?.type === 'web_search' || tool?.type === 'openrouter:web_search';
}

/**
 * Anthropic's dated web-search shorthand (`web_search_20250305`). It carries
 * `max_uses` / `allowed_domains` / `blocked_domains`, which a mode flag has
 * nowhere to put. Mirror of hp services/webSearchTools.ts.
 */
function isAnthropicDatedWebSearchTool(tool) {
  return typeof tool?.type === 'string' && /^web_search_\d{8}$/.test(tool.type);
}

/**
 * Whether THIS row's provider runs the search itself AND the request encodes
 * it in a form that provider understands, so it may stay on the direct route
 * instead of being forced onto OpenRouter. Mirror of hp eligibility.ts
 * `servesWebSearchNatively`.
 *
 * Row-gated: the question is about the upstream we would call. Shape-gated
 * too: Venice's native surface is a mode flag
 * (`venice_parameters.enable_web_search`), which the `web` plugin and the
 * web-search server tool map onto. Anthropic's dated tool is a different
 * thing under the same name; exempting it would silently discard a caller's
 * explicit limits and still bill the searches they were meant to cap.
 */
export function servesWebSearchNatively(row, payload) {
  if (!row || !WEB_SEARCH_DIRECT_PROVIDERS.has(row.provider)) return false;
  const tools = payload?.tools;
  if (Array.isArray(tools) && tools.some(isAnthropicDatedWebSearchTool)) return false;
  return true;
}

// Ceilings for image data URIs, in characters (≈ bytes for base64 ASCII):
// per image, and for the SUM across the payload — the aggregate is what
// actually protects Vertex's 20MB request ceiling (three individually-valid
// 7MB images would sail past a per-image check and fail upstream). Kept
// identical to horse-power services/directProviders/eligibility.ts.
const MAX_IMAGE_DATA_URI_CHARS = 7 * 1024 * 1024;
const MAX_TOTAL_IMAGE_DATA_URI_CHARS = 14 * 1024 * 1024;

// Media types cleared for the direct path — Gemini's documented image input
// set. A data URI outside it (URL-encoded svg markup, say) or without the
// `;base64,` marker would 400 upstream for client input. Probe-pending like
// every launch allowlist; kept identical to hp.
const IMAGE_DATA_URI_PREFIX_RE = /^data:image\/(png|jpeg|webp|heic|heif);base64,/;

// Fireworks' stack (Fireworks direct and Fireworks on Foundry) has no
// translator boundary to narrow media at, so the gate narrows for it: png,
// jpeg and webp accepted on kimi-k3 (probed 2026-10-26, hp #1139); heic and
// heif refused by Fireworks' image preprocessor. Mirror of hp.
const FIREWORKS_IMAGE_MEDIA_TYPES = new Set(['png', 'jpeg', 'webp']);

/** The media subtype of a cleared data-URI image part (`png`, `jpeg`, …). */
function dataImageMediaType(part) {
  const m = IMAGE_DATA_URI_PREFIX_RE.exec(part?.image_url?.url ?? '');
  return m ? m[1] : undefined;
}

/**
 * An `image_url` part the direct path may carry: a base64 `data:image/…` URI
 * of a cleared media type, within the per-image ceiling. DELIBERATELY not
 * https URLs — OpenRouter fetches and inlines remote images itself, and the
 * enclave must not grow an image fetcher; remote-URL image requests fall
 * through to the OpenRouter candidate.
 */
function isDataImagePart(part) {
  const url = part?.image_url?.url;
  if (
    part?.type !== 'image_url' ||
    typeof url !== 'string' ||
    !IMAGE_DATA_URI_PREFIX_RE.test(url) ||
    url.length > MAX_IMAGE_DATA_URI_CHARS
  ) {
    return false;
  }
  // Canonical payload only — mirror of hp's gate (same rationale there).
  return isCanonicalBase64(url.slice(url.indexOf(';base64,') + ';base64,'.length));
}

/**
 * Reasoning/thinking content-PART types (distinct from the message-level
 * `reasoning`/`reasoning_content` fields, which are allowlisted per-message
 * above). Agentic clients (opencode, via the AI SDK) replay a prior assistant
 * turn's thinking as a `reasoning` content part on every subsequent turn. On
 * the CHAT dialect these are DROPPED, never forwarded — Anthropic replays
 * thinking as SIGNED blocks and its multi-turn norm omits prior thinking, the
 * same posture the translator already takes for the `reasoning_content` field.
 * Tolerating-and-dropping them (assistant turns only) keeps agentic Claude
 * traffic on the direct path instead of a `non_text_content` bail to
 * OpenRouter — the single largest direct-route leak on both surfaces (the
 * 2026-09-10 enclave OR-share audit; live-reproduced on claude-opus-5).
 */
const REASONING_PART_TYPES = new Set([
  'reasoning',
  'thinking',
  'redacted_thinking',
  'redacted_reasoning',
]);
function isDroppableReasoningPart(part) {
  return part !== null && typeof part === 'object' && REASONING_PART_TYPES.has(part.type);
}

/**
 * Does this message content leave at least one block the translator KEEPS? A
 * non-empty text part survives; reasoning parts and empty text blocks are
 * dropped; a string survives iff non-empty; null/absent content produces
 * nothing. Images are user-turn-only, so they never reach the assistant-turn
 * guard that uses this and are deliberately not counted. Checked across ALL
 * content forms — string, array, null/absent — so an empty assistant turn is
 * handled the same whichever shape it arrives in.
 */
function hasSurvivingBlock(content) {
  if (typeof content === 'string') return content !== '';
  if (Array.isArray(content)) {
    return content.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text !== '');
  }
  return false;
}

/** Sum of image data-URI chars in one message's content (0 for non-arrays). */
function imageDataUriChars(content) {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const part of content) {
    if (part?.type === 'image_url' && typeof part?.image_url?.url === 'string') {
      total += part.image_url.url.length;
    }
  }
  return total;
}

/**
 * True when message content is expressible on the direct path: text always;
 * data-URI image parts only when `allowImages` (derived from
 * IMAGE_DIRECT_PROVIDERS + the candidate's supports_image_input + the
 * message role — see the message loop).
 */
function isSupportedChatContent(content, allowImages, allowReasoningParts, imageMediaTypes = null) {
  if (typeof content === 'string') return true;
  if (Array.isArray(content)) {
    return content.every(
      (part) =>
        (part?.type === 'text' && typeof part.text === 'string') ||
        (allowImages &&
          isDataImagePart(part) &&
          (imageMediaTypes === null || imageMediaTypes.has(dataImageMediaType(part)))) ||
        (allowReasoningParts && isDroppableReasoningPart(part)),
    );
  }
  // null/absent content is valid for assistant tool-call turns.
  return content === null || content === undefined;
}

// Media types + size ceiling for a NATIVE Anthropic image block on the
// /messages pass-through. Stricter than the chat gate's data-URI set on
// purpose: this dialect has no translator boundary to bail an unservable
// image, so heic/heif (Vertex-only) and images over Anthropic's 5MB decoded
// cap must bail HERE. Mirror of hp eligibility.ts.
const ANTHROPIC_IMAGE_MEDIA_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const MAX_ANTHROPIC_IMAGE_BYTES = 5 * 1024 * 1024;

// base64 chars → decoded bytes, padding-aware: trailing '=' chars are not
// data, and counting them would reject a valid image at EXACTLY Anthropic's
// 5MB limit. Byte-synced with hp and with anthropic.mjs's twin.
export function base64DecodedBytes(data) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length * 3) / 4 - padding;
}

// Canonical base64: non-empty, complete quartets, padding only where the
// final quartet needs it. Garbage that merely LOOKS base64-ish is never
// servable by ANY provider — admitting it converts a clean bail into an
// upstream 400. Byte-synced with hp. Arithmetic, not a quartet-grouped
// regex: V8 builds a stack frame per repetition of a grouped quantifier and
// a 5MB payload overflows it (RangeError, caught by the aggregate-cap test).
const BASE64_ALPHABET_RE = /^[A-Za-z0-9+/]*$/;
export function isCanonicalBase64(data) {
  if (data === '' || data.length % 4 !== 0) return false;
  const padIdx = data.indexOf('=');
  const pad = padIdx === -1 ? '' : data.slice(padIdx);
  if (pad !== '' && pad !== '=' && pad !== '==') return false;
  return BASE64_ALPHABET_RE.test(padIdx === -1 ? data : data.slice(0, padIdx));
}

function isSupportedAnthropicImageBlock(block) {
  const source = block?.source;
  return (
    source?.type === 'base64' &&
    ANTHROPIC_IMAGE_MEDIA_TYPES.has(source?.media_type) &&
    typeof source?.data === 'string' &&
    isCanonicalBase64(source.data) &&
    base64DecodedBytes(source.data) <= MAX_ANTHROPIC_IMAGE_BYTES
  );
}

/**
 * One block inside a `tool_result`'s content. Text on any row. On Anthropic's
 * own wire, where `messages` is sent as is, also the three other blocks Claude
 * Code puts there (2.1.x, captured 2026-12-04; each answered 200 by Anthropic
 * and through Respan with no beta): an image a tool read, a PDF a tool read,
 * and a `tool_reference` naming a deferred tool a search loaded. The image is
 * also taken by the rows in TOOL_RESULT_IMAGE_PROVIDERS (`toolResultImages`).
 */
function isSupportedToolResultBlock(block, allowImages, anthropicWire, toolResultImages) {
  if (!block || typeof block !== 'object') return false;
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string';
    case 'image':
      return (anthropicWire || toolResultImages) && allowImages && isSupportedAnthropicImageBlock(block);
    case 'document':
      return (
        anthropicWire &&
        block.source?.type === 'base64' &&
        block.source.media_type === 'application/pdf' &&
        typeof block.source.data === 'string' &&
        isCanonicalBase64(block.source.data)
      );
    case 'tool_reference':
      return anthropicWire && typeof block.tool_name === 'string' && block.tool_name !== '';
    default:
      return false;
  }
}

/** One Anthropic content block, validated by its type discriminator. */
function isSupportedAnthropicBlock(block, allowImages, anthropicWire = false, toolResultImages = false) {
  if (!block || typeof block !== 'object') return false;
  switch (block.type) {
    case 'tool_addition':
      return anthropicWire && isToolAdditionBlock(block);
    case 'text':
      return typeof block.text === 'string';
    case 'thinking':
      return typeof block.thinking === 'string';
    case 'redacted_thinking':
      return typeof block.data === 'string';
    case 'tool_use':
      return typeof block.id === 'string' && typeof block.name === 'string';
    case 'tool_result':
      return (
        block.content === undefined ||
        typeof block.content === 'string' ||
        (Array.isArray(block.content) &&
          block.content.every((b) => isSupportedToolResultBlock(b, allowImages, anthropicWire, toolResultImages)))
      );
    case 'image':
      // Native base64 image blocks, admitted only where the row-aware gate
      // said so — same admission the chat dialect runs.
      return allowImages && isSupportedAnthropicImageBlock(block);
    default:
      return false;
  }
}

/** True when `/messages` content is within the supported Anthropic block vocabulary. */
function isSupportedAnthropicContent(content, allowImages, anthropicWire = false, toolResultImages = false) {
  if (typeof content === 'string') return true;
  if (Array.isArray(content)) {
    return content.length > 0 && content.every((b) => isSupportedAnthropicBlock(b, allowImages, anthropicWire, toolResultImages));
  }
  return false;
}

/** Sum of base64 image-source chars in one /messages content array, tool results included (0 for non-arrays). */
function anthropicImageBlockChars(content) {
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (block?.type === 'image' && typeof block?.source?.data === 'string') {
      total += block.source.data.length;
    } else if (block?.type === 'tool_result') {
      total += anthropicImageBlockChars(block.content);
    }
  }
  return total;
}

/** The top-level `system` field: string, or an array of text blocks. */
function isSupportedAnthropicSystem(system) {
  if (system === undefined) return true;
  if (typeof system === 'string') return true;
  if (Array.isArray(system)) {
    return system.every((b) => b?.type === 'text' && typeof b.text === 'string');
  }
  return false;
}

/**
 * Direct providers whose inference endpoints are zero-data-retention, so a
 * `provider.zdr === true` request (the Private-models UI) may be served direct
 * instead of bailing to OpenRouter's ZDR endpoint routing. Default closed —
 * add a provider only with a documented retention guarantee. Keep in sync with
 * horse-power services/directProviders/types.ts ZDR_DIRECT_PROVIDERS.
 *
 * Venice: "Zero data retention, contract-enforced" only for models its catalog
 * marks `privacy: "private"` (https://docs.venice.ai/overview/privacy). Models
 * it marks "anonymized" are proxied to a third party that can see the prompt.
 * Membership here is therefore a ceiling, not a guarantee: see isZdrRow.
 *
 * It was missing here while hp had it, and that drift is not cosmetic: the
 * web app sends `provider: { zdr: true }` on EVERY Venice turn, so the gate
 * below bailed each one to OpenRouter — which is told to ignore Venice
 * (routing.mjs) and cannot serve a `venice/*` id at all. A Venice chat that
 * reached the enclave therefore always ended in a 400, with a working Venice
 * upstream sitting unused (2026-10-01, PPQdotAI#2826).
 */
export const ZDR_DIRECT_PROVIDERS = new Set([
  'fireworks',
  'venice',
  // Fireworks on Microsoft Foundry: Azure's modified abuse monitoring and
  // modified guardrails exemptions were approved for the ppq-foundry
  // resource on 2026-09-16 (the written guarantee the earlier exclusion
  // asked for), and Microsoft confirmed the exemption covers every model
  // sold by Azure, Fireworks included. Decided 2026-10-26 (hp #1139): a
  // `provider.zdr` request now prefers the Foundry row (credits) over the
  // Fireworks row behind it. Mirror of hp types.ts.
  'foundry',
  // Azure OpenAI deployments on the same ppq-foundry resource: the same
  // exemption, which covers models sold by Azure.
  'azure',
  // Fireworks Spot (fireworksSpot.mjs): the same account, host and models as
  // `fireworks`, and the same zero data retention (Fireworks, in writing,
  // 2026-12-14). Mirror of hp types.ts.
  'fireworks-spot',
]);

/**
 * True when a ZDR request may be served by this row. The provider must be in
 * ZDR_DIRECT_PROVIDERS, and when hp states the row's own retention on the
 * candidate (`zdr`, copied by candidateToRow) only a literal `true` counts: a
 * provider can serve some models without zero data retention. An absent flag
 * is an hp that predates it, and the provider set decides alone. Mirror of hp
 * types.ts isZdrRow.
 */
export function isZdrRow(row) {
  if (!row || !ZDR_DIRECT_PROVIDERS.has(row.provider)) return false;
  return 'zdr' in row ? row.zdr === true : true;
}

/**
 * Direct providers that speak Fireworks' wire dialect: `reasoning_content`
 * on the way out (mirrored into `reasoning` for the client), assistant-turn
 * reasoning replayed under that name on the way in, and the
 * `x-session-affinity` prompt-cache hint. `foundry` is Fireworks' own
 * inference stack sold through Microsoft Foundry (Azure): the same models,
 * the same response shape (probed 2026-10-08), a different host and bill.
 *
 * `foundry` is also in ZDR_DIRECT_PROVIDERS above since 2026-10-26 (the
 * abuse-monitoring exemption is the written guarantee; see the note there).
 *
 * `fireworks-spot` is Fireworks itself at its Spot tier (fireworksSpot.mjs):
 * the same host, key and wire. It shares the `x-session-affinity` key with the
 * Standard candidate behind it, which is what lets a fallback keep the cache.
 */
export const FIREWORKS_WIRE_PROVIDERS = new Set(['fireworks', 'foundry', 'fireworks-spot']);

/**
 * Direct providers that speak Anthropic's Messages API (`api_style:
 * 'anthropic'`), so the rules written for that wire hold for each of them:
 * message-level `cache_control` and assistant reasoning parts are kept for
 * the translator, and /v1/messages is sent as is. `respan` is Respan's
 * gateway serving the same Claude models on the same wire (horse-power
 * #1462). `vertex-claude` is Vertex's Anthropic publisher endpoint
 * (horse-power #1758, vertexClaude.mjs). Mirror of hp types.ts
 * ANTHROPIC_WIRE_PROVIDERS.
 */
export const ANTHROPIC_WIRE_PROVIDERS = new Set(['anthropic', 'respan', 'vertex-claude']);

/**
 * Direct providers whose /v1/messages takes an image block inside a
 * `tool_result`, besides the Anthropic-wire rows above. Fireworks, Standard
 * and Spot: png, jpeg and webp, alone or beside text, read by the model and
 * counted as input tokens (probed 2026-12-19 on kimi-k3p1-pro). A PDF there
 * is answered 400, so `document` stays with the Anthropic wire. Row-gated
 * like every image. Mirror of hp types.ts.
 */
export const TOOL_RESULT_IMAGE_PROVIDERS = new Set(['fireworks', 'fireworks-spot']);

/**
 * Direct providers that serve Claude on a chat-completions wire carrying
 * Anthropic's `cache_control` marks and signed `reasoning_details`
 * (horse-power #1571): both are kept for these rows, and assistant reasoning
 * content parts are admitted and dropped by the provider's shaping
 * (upstreams.mjs). Mirror of hp types.ts CLAUDE_CHAT_WIRE_PROVIDERS.
 */
export const CLAUDE_CHAT_WIRE_PROVIDERS = new Set(['venice-claude']);

/** The `format` of a Claude thinking block in `reasoning_details`. */
export const CLAUDE_REASONING_DETAILS_FORMAT = 'anthropic-claude-v1';

/**
 * The signed Claude thinking entries of a `reasoning_details` array, rebuilt
 * with only the members the wire reads, or undefined when there are none. An
 * unsigned entry or another format is another route's echo. Mirror of hp
 * eligibility.ts.
 */
export function claudeReasoningDetails(details) {
  if (!Array.isArray(details)) return undefined;
  const out = [];
  for (const entry of details) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      entry.type !== 'reasoning.text' ||
      entry.format !== CLAUDE_REASONING_DETAILS_FORMAT ||
      typeof entry.signature !== 'string' ||
      entry.signature === ''
    ) {
      continue;
    }
    out.push({
      type: 'reasoning.text',
      text: typeof entry.text === 'string' ? entry.text : '',
      signature: entry.signature,
      format: CLAUDE_REASONING_DETAILS_FORMAT,
      index: out.length,
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Direct providers OpenRouter routes to under `provider.data_collection:
 * 'deny'` (verified per provider with an `only` pin, 2026-11-12), so the
 * direct row may absorb that member (#436). A ZDR row qualifies without being
 * listed. Default closed. Mirror of hp types.ts.
 */
export const DATA_COLLECTION_DENY_PROVIDERS = new Set([
  'fireworks',
  'vertex',
  'anthropic',
  'bedrock',
  'openai',
  'azure',
]);

/**
 * Direct providers whose adapters may be handed IMAGE input — data-URI
 * `image_url` parts. Default-closed like ZDR_DIRECT_PROVIDERS: a provider
 * absent here keeps bailing image content to the OpenRouter candidate, and
 * one may be added only after probing its image handling end-to-end. Keep in
 * sync with horse-power services/directProviders/types.ts
 * IMAGE_DIRECT_PROVIDERS.
 *
 * Bedrock added 2026-09-10 (hp: same day): probed on every seeded model —
 * the mantle Responses API takes `input_image` data URIs and counts them as
 * ordinary input tokens. bedrock.mjs narrows the media set to OpenAI's
 * (no heic/heif) at its own boundary, the anthropic.mjs pattern.
 */
export const IMAGE_DIRECT_PROVIDERS = new Set([
  'vertex',
  'anthropic',
  // Respan (horse-power #1462): the same Messages wire and image blocks as
  // the row above. Row-gated. Mirror of hp.
  'respan',
  // Claude on Vertex (horse-power #1758): the same wire and image blocks
  // (probed 2026-12-29). Row-gated. Mirror of hp.
  'vertex-claude',
  'bedrock',
  'venice',
  // Claude on Venice's chat wire (horse-power #1571). Row-gated; upstreams.mjs
  // holds the media set and the per-message cap. Mirror of hp.
  'venice-claude',
  // Abliteration AI (horse-power #1371): png, jpeg and webp data URIs accepted
  // on both vision rows, billed as input tokens (probed 2026-11-23). Row-gated;
  // upstreams.mjs holds the 4-images-per-request cap. Mirror of hp.
  'abliteration',
  // Fireworks and Fireworks on Foundry: the catalog rows carry
  // `supportsImageInput` from Fireworks' own catalog, and both hosts
  // accepted `image_url` data-URI parts on kimi-k3, glm-5p3-flash and
  // deepseek-v4p1-flash (probed 2026-10-26, hp #1139). Admission stays
  // row-gated and under the per-image and aggregate caps. Mirror of hp.
  'fireworks',
  'foundry',
  // Fireworks Spot: the same host and models as `fireworks`; image parts
  // accepted on both dialects (probed 2026-12-19). Mirror of hp.
  'fireworks-spot',
  // OpenAI first-party (horse-power #1156): the same chat→Responses
  // translation Bedrock uses maps `image_url` data URIs to `input_image`
  // items; probed 2026-10-27 on gpt-5.5 and gpt-6-astra (200, billed as
  // input). Row-gated on `supportsImageInput` from OpenRouter modality data.
  'openai',
  // Azure OpenAI on ppq-foundry: the same translation; `input_image` data
  // URIs probed 2026-11-24.
  'azure',
]);

/**
 * Direct providers that run web search on their OWN surface, so a web-search
 * request for one of their rows stays direct instead of being forced onto
 * OpenRouter. Default-closed like the sets above: every other provider drops
 * the tool and answers from the model's weights with no error. Keep in sync
 * with horse-power services/directProviders/types.ts
 * WEB_SEARCH_DIRECT_PROVIDERS.
 *
 * Venice: `venice_parameters.enable_web_search`, real citations (hp probe,
 * 2026-09-10). Its models exist on no other route, so the OpenRouter bail was
 * never a fallback for them — it handed OpenRouter a `venice/*` id it cannot
 * serve. upstreams.mjs owns the translation; this set only decides whether
 * the request may reach it.
 *
 * It is not free: Venice adds a flat per-search charge. The enclave reports
 * the searches that actually ran on the settle (`web_search_calls`, counted
 * from the citations Venice returns — see veniceCitations.mjs) and hp prices
 * them. A provider must not join this set without that accounting.
 *
 * Abliteration AI: `web_search_options` on chat completions. The model
 * decides how many searches to run and there is no way to cap them on this
 * surface; each is charged, and the count is reported in
 * `usage.server_tool_use.web_search_requests` (probed 2026-11-25, streamed
 * and not). That count rides the settle as `web_search_calls` (cost.mjs).
 */
export const WEB_SEARCH_DIRECT_PROVIDERS = new Set(['venice', 'abliteration']);

/**
 * Direct providers that honor OpenAI's top-level chat `verbosity`
 * (`low | medium | high`). Bedrock only: its mantle Responses API takes it as
 * `text.verbosity` (probed 2026-09-28 on gpt-6-luna — accepted, echoed back,
 * and the output length follows it; bedrock.mjs does the mapping). Every other
 * provider keeps bailing `unsupported_field verbosity`: Fireworks 400s unknown
 * fields, and dropping it would change the answer. Keep in sync with
 * horse-power services/directProviders/types.ts VERBOSITY_DIRECT_PROVIDERS.
 */
// OpenAI first-party (horse-power #1156) rides the same translator
// (`text.verbosity`); probed 2026-10-27 on gpt-5.5 and gpt-6-astra. Azure
// OpenAI the same (probed 2026-11-24).
export const VERBOSITY_DIRECT_PROVIDERS = new Set(['bedrock', 'openai', 'azure']);
const VERBOSITY_VALUES = new Set(['low', 'medium', 'high']);

/**
 * How OpenRouter's `provider.ignore` EXCLUSION list may name each direct
 * provider — its slug (`amazon-bedrock`) or display name (`Amazon Bedrock`),
 * compared after normalizeOrProviderRef. Deliberately generous: an extra
 * spelling here only makes a matching `ignore` entry keep the request on
 * OpenRouter, which is the safe direction. Never used for a pin: see
 * OPENROUTER_PROVIDER_PIN_REFS. Mirror of hp eligibility.ts.
 */
const OPENROUTER_PROVIDER_REFS = {
  fireworks: ['fireworks'],
  bedrock: ['amazon-bedrock', 'bedrock'],
  anthropic: ['anthropic'],
  vertex: ['google-vertex', 'google', 'vertex'],
  venice: ['venice'],
  // Fireworks' stack on Azure: a caller pinning `fireworks` is served by the
  // same inference, and one ignoring `azure` (or `microsoft`) is kept off it.
  foundry: ['foundry', 'fireworks', 'azure', 'microsoft'],
  // OpenAI first-party (horse-power #1156): OpenRouter's slug for the same endpoint.
  openai: ['openai'],
  // Azure OpenAI on ppq-foundry: OpenRouter's Azure provider slug.
  azure: ['azure', 'microsoft'],
  // Not an OpenRouter provider; listed so an `ignore` naming it keeps off it.
  abliteration: ['abliteration', 'abliteration-ai'],
  // Respan's gateway pinned to Anthropic first-party (horse-power #1462): a
  // caller ignoring `anthropic` is kept off it too.
  respan: ['respan', 'anthropic'],
  // Claude on Venice (horse-power #1571): a caller ignoring `venice` or
  // `anthropic` is kept off it.
  'venice-claude': ['venice-claude', 'venice', 'anthropic'],
  // Fireworks at its Spot tier: a caller ignoring `fireworks` is kept off it.
  'fireworks-spot': ['fireworks-spot', 'fireworks'],
  // Claude on Vertex (horse-power #1758): the `vertex` row's names. Not
  // `anthropic`: OpenRouter serves a caller ignoring Anthropic from Vertex.
  'vertex-claude': ['vertex-claude', 'google-vertex', 'google', 'vertex'],
};

/**
 * How OpenRouter's `provider.order` / `provider.only` PIN may name each direct
 * provider so that the direct row counts as the pinned provider. Narrower than
 * OPENROUTER_PROVIDER_REFS by design: an alias here sends traffic direct, so
 * only the slug OpenRouter itself routes to that provider under qualifies.
 * `azure`/`microsoft` are OpenRouter's Azure OpenAI provider and `google` is
 * Google AI Studio — callers pinning those are not asking for our Foundry
 * (Fireworks) or Vertex rows, and keep bailing to OpenRouter where the pin is
 * enforced. An `azure` row (Azure OpenAI on ppq-foundry) is that provider.
 * Mirror of hp eligibility.ts.
 */
const OPENROUTER_PROVIDER_PIN_REFS = {
  fireworks: ['fireworks'],
  bedrock: ['amazon-bedrock', 'bedrock'],
  anthropic: ['anthropic'],
  vertex: ['google-vertex', 'vertex'],
  venice: ['venice'],
  // Fireworks' stack on Azure: a caller pinning `fireworks` is served by the
  // same inference (`foundry` is not an OpenRouter provider; harmless).
  foundry: ['fireworks', 'foundry'],
  // OpenAI first-party (horse-power #1156). This is also how hp's own
  // OpenAI-family preference (hp #1111: `order: ['openai']`,
  // `ignore: ['amazon-bedrock']`) is absorbed by the row instead of bailing
  // every OpenAI request back to OpenRouter.
  openai: ['openai'],
  // Azure OpenAI on ppq-foundry IS what OpenRouter's `azure` provider serves.
  azure: ['azure'],
  abliteration: ['abliteration', 'abliteration-ai'],
  // Respan's gateway pinned to Anthropic first-party (horse-power #1462): the
  // same inference a pin on `anthropic` asks for, as a Foundry row is for
  // `fireworks`. The Claude preference routing.mjs sets (`order:
  // ['anthropic', ...]`) is judged here too, so without the alias no Claude
  // request would reach this row.
  respan: ['respan', 'anthropic'],
  // Not an alias for `anthropic`: a pin on Anthropic goes to the next row.
  'venice-claude': ['venice-claude'],
  // Fireworks at its Spot tier is the inference a pin on `fireworks` asks for.
  'fireworks-spot': ['fireworks', 'fireworks-spot'],
  // Claude on Vertex (horse-power #1758) is what OpenRouter's `google-vertex`
  // serves for a Claude model. Not an alias for `anthropic`.
  'vertex-claude': ['google-vertex', 'vertex', 'vertex-claude'],
};

/**
 * Pin names a row answers to only because it is a GATEWAY in front of that
 * provider. An `order` naming the provider is a preference and the gateway
 * serves it; an `only` is a restriction on who may see the request, and a
 * gateway is one more party than the caller listed. So `only: ['anthropic']`
 * is not the respan row: the anthropic row serves it. `only: ['respan']` is.
 * Mirror of hp eligibility.ts.
 */
const GATEWAY_ALIASES = { respan: ['anthropic'] };

/**
 * Providers an `order` may name AHEAD of the row's own and still be this
 * row's: the ones whose rows are tried before it for the same model. The
 * caller's `order: ['anthropic', 'google-vertex']` asks for Anthropic first
 * and Vertex second, and the Vertex Claude row sits behind the Anthropic row,
 * so by the time it is judged the first choice has had its turn. For every
 * other row the first entry must name the row. Mirror of hp eligibility.ts.
 */
const ORDER_PREDECESSORS = { 'vertex-claude': ['anthropic'] };

/** True when `order` reaches an entry naming the row past nothing but its predecessors. */
function orderNamesRow(order, row, pinsRow) {
  const ahead = ORDER_PREDECESSORS[row.provider] ?? [];
  for (const entry of order) {
    if (pinsRow(entry)) return true;
    if (!ahead.includes(normalizeOrProviderRef(entry))) return false;
  }
  return false;
}

/** Lowercase, drop an endpoint variant (`fireworks/fast` → `fireworks`), spaces → dashes. */
function normalizeOrProviderRef(ref) {
  return ref.trim().toLowerCase().split('/')[0].replace(/\s+/g, '-');
}

/** A caller's provider list longer than this is not a preference list; bail. */
const MAX_PROVIDER_LIST_ENTRIES = 64;

function isProviderList(v) {
  return Array.isArray(v) && v.length <= MAX_PROVIDER_LIST_ENTRIES && v.every((e) => typeof e === 'string');
}

/**
 * True when `provider` carries nothing the direct row fails to honor, so the
 * direct path may absorb it (it is never forwarded: `provider` is not
 * allowlisted, so projectAllowedFields drops it). The members that qualify:
 *
 *  - `zdr: true` — the Private-models UI's shape (PPQdotAI chatColumnRequest.ts);
 *    the ZDR check in evaluateDirectEligibility has already verified the row
 *    is ZDR (isZdrRow).
 *  - `ignore: [...]` — an EXCLUSION list, honored when it does not name the
 *    row's provider (hp #969). Serving from a provider the caller did not
 *    exclude is exactly what OpenRouter would be free to do. An entry naming
 *    the row's provider keeps the request on OpenRouter, where the list is
 *    enforced. This member was absorbed by hp since 2026-09-28 but not here,
 *    so every such request through the enclave still bailed (hp #1139).
 *  - `order: [...]` whose FIRST entry names the row's provider, and
 *    `only: [...]` with AN entry that does (hp #1139 phase 3, hp #1740): the
 *    caller asked OpenRouter for this provider first, or for a set of
 *    providers this one belongs to (an allow-list: OpenRouter may serve from
 *    any member), and the direct row IS that provider (for `only`, the
 *    provider itself and not a gateway in front of it: GATEWAY_ALIASES),
 *    judged on the NARROW pin table
 *    (OPENROUTER_PROVIDER_PIN_REFS: a Foundry row counts as Fireworks, never
 *    as `azure`). `allow_fallbacks` (boolean) is absorbed only
 *    beside one of them: on the direct path a failed attempt moves to the next
 *    candidate and finally to OpenRouter, where the pin — never mutated on the
 *    fallback body — is enforced as the caller wrote it.
 *  - `data_collection: 'allow'` (the default) anywhere; `'deny'` on a ZDR row
 *    or a DATA_COLLECTION_DENY_PROVIDERS row (#436).
 *
 *  - `require_parameters: false` — OpenRouter's default; the direct row
 *    honors it trivially (hp #1339). `true` still bails: it limits OpenRouter
 *    to providers that support every parameter, while the direct path drops
 *    non-allowlisted fields.
 *
 * Anything else (sort/max_price/require_parameters: true/...) is a routing
 * directive the row cannot honor and still bails. Mirror of hp eligibility.ts.
 */
function isAbsorbableProviderObject(p, row) {
  return unabsorbableProviderMember(p, row) === undefined;
}

/**
 * Direct providers whose models have ONE route: no OpenRouter twin to bail
 * to (directOnly.mjs). For their rows a bail is a refusal, so two things
 * differ from every other row:
 *
 *  - OpenRouter's routing PREFERENCES are absorbed, because with one route
 *    there is nothing to choose between: `sort`, `allow_fallbacks`, and an
 *    `order` whoever it names. One API customer's client sent such an
 *    object on every request for `abliteration/abliterated-model-large-v2`
 *    and was refused 3,911 times in a day (2026-11-30).
 *    NOT `require_parameters: true`: it asks that no parameter be silently
 *    dropped, and these rows do drop some (`safety_settings` off Vertex, the
 *    unhonoured client fields, `thinking` on a Venice row), so absorbing it
 *    would promise what the route does not do (CodeRabbit on #524 / hp
 *    #1438). It stays refused, by name.
 *  - What is still refused is refused by MEMBER (`provider.max_price`), so
 *    the caller reads what to remove and the report says what it was.
 *
 * Still refused on these rows, as everywhere: a privacy requirement the row
 * does not meet (`zdr`, `data_collection: "deny"`), an `only` or an `ignore`
 * that excludes the row's provider, and any constraint this route cannot
 * promise (`require_parameters: true`, `max_price`, `quantizations`,
 * anything unknown).
 * Mirror of hp eligibility.ts SINGLE_ROUTE_PROVIDERS.
 */
export const SINGLE_ROUTE_PROVIDERS = new Set(['venice', 'abliteration']);

/**
 * A pin on a Vertex REGION (`google-vertex/us-east5`) is not a pin on the
 * Vertex row: the row is served from the global endpoint only
 * (upstreamBinding.mjs), and `provider` is never forwarded, so the region
 * would be dropped silently. `google-vertex` and `google-vertex/global` are
 * this row. The same holds for the Claude row on Vertex. Other providers'
 * suffixes are endpoint variants (`fireworks/fast`) and stay as they were.
 * Mirror of hp eligibility.ts.
 */
function namesUnservedRegion(entry, row) {
  if (row.provider !== 'vertex' && row.provider !== 'vertex-claude') return false;
  const suffix = entry.trim().toLowerCase().split('/')[1];
  return !!suffix && suffix !== 'global';
}

/**
 * The member of a caller's `provider` object the direct row cannot honour,
 * or undefined when the whole object is absorbed. `''` when no one member is
 * at fault (not an object, or empty). See isAbsorbableProviderObject for the
 * rules every row shares and SINGLE_ROUTE_PROVIDERS for the ones only a
 * single-route row has.
 */
export function unabsorbableProviderMember(p, row) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return '';
  const keys = Object.keys(p);
  if (keys.length === 0) return '';
  const singleRoute = !!row && SINGLE_ROUTE_PROVIDERS.has(row.provider);
  const pinned = 'order' in p || 'only' in p;
  for (const key of keys) {
    if (key === 'zdr' && p.zdr === true) continue;
    if (key === 'ignore' || key === 'order' || key === 'only') continue;
    if (key === 'allow_fallbacks' && (pinned || singleRoute) && typeof p.allow_fallbacks === 'boolean') continue;
    if (key === 'data_collection' && isHonoredDataCollection(p.data_collection, row)) continue;
    if (key === 'require_parameters' && p.require_parameters === false) continue;
    if (key === 'sort' && singleRoute) continue;
    return key;
  }
  if (!('ignore' in p) && !pinned) return undefined;
  if (!row) return '';
  const excluded = new Set(OPENROUTER_PROVIDER_REFS[row.provider] ?? []);
  const pins = new Set(OPENROUTER_PROVIDER_PIN_REFS[row.provider] ?? []);
  if (excluded.size === 0 || pins.size === 0) return '';
  const excludesRow = (entry) => excluded.has(normalizeOrProviderRef(entry));
  const pinsRow = (entry) => pins.has(normalizeOrProviderRef(entry)) && !namesUnservedRegion(entry, row);
  // `only` is a restriction on WHO may serve the request, so a gateway's
  // alias for the provider behind it does not satisfy it (GATEWAY_ALIASES).
  const gatewayAliases = GATEWAY_ALIASES[row.provider] ?? [];
  const permitsRow = (entry) => pinsRow(entry) && !gatewayAliases.includes(normalizeOrProviderRef(entry));
  if ('ignore' in p && (!isProviderList(p.ignore) || p.ignore.some(excludesRow))) return 'ignore';
  // An `order` is a preference: on a single-route row it is absorbed whoever
  // it names, as long as it is a list. Elsewhere its first entry must name
  // the row's provider, or follow only providers tried ahead of the row
  // (ORDER_PREDECESSORS).
  if ('order' in p && (!isProviderList(p.order) || p.order.length === 0 || (!singleRoute && !orderNamesRow(p.order, row, pinsRow)))) return 'order';
  if ('only' in p && (!isProviderList(p.only) || p.only.length === 0 || !p.only.some(permitsRow))) return 'only';
  return undefined;
}

/**
 * The field a refused `provider` object is reported under: the member at
 * fault for a single-route row (`provider.max_price`), plain `provider` for
 * every other row, whose bail goes to OpenRouter and whose analytics key on
 * that name. Member names are caller text, so one is named only when the
 * whole field is shaped like a field name (directOnly.mjs FIELD_NAME_RE, the
 * report's check): a name that is too long or oddly shaped is NOT cut down
 * to fit, which would tell the caller to remove a field that is not in the
 * request (CodeRabbit on #524). It is reported as plain `provider`.
 */
export function providerBailField(p, row) {
  if (!row || !SINGLE_ROUTE_PROVIDERS.has(row.provider)) return 'provider';
  const member = unabsorbableProviderMember(p, row);
  const field = member ? `provider.${member}` : 'provider';
  return /^[A-Za-z0-9_.\-]{1,64}$/.test(field) ? field : 'provider';
}

/** Mirror of hp eligibility.ts. Any value other than allow/deny bails. */
function isHonoredDataCollection(value, row) {
  if (value === 'allow') return true;
  if (value !== 'deny' || !row) return false;
  return isZdrRow(row) || DATA_COLLECTION_DENY_PROVIDERS.has(row.provider);
}

/**
 * `text`/`json_object`/absent pass everywhere. `json_schema` passes only on a
 * Fireworks-stack row (FIREWORKS_WIRE_PROVIDERS): both Fireworks and the
 * Foundry deployments returned schema-conforming JSON for a strict
 * `json_schema` on kimi-k3 and glm-5.3-flash (probed 2026-10-26, hp #1139
 * phase 3), and the body is forwarded verbatim (`response_format` is
 * allowlisted). Other rows keep bailing: strict-conformance behaviour differs
 * per provider and OpenRouter normalizes it. Mirror of hp eligibility.ts.
 */
function isSupportedResponseFormat(rf, row) {
  if (rf === undefined) return true;
  if (!rf || typeof rf !== 'object') return false;
  const type = rf.type;
  if (type === 'text' || type === 'json_object') return true;
  return (
    type === 'json_schema' &&
    !!row &&
    FIREWORKS_WIRE_PROVIDERS.has(row.provider) &&
    !!rf.json_schema &&
    typeof rf.json_schema === 'object' &&
    !Array.isArray(rf.json_schema)
  );
}

/**
 * Decide whether a chat request may go to a direct provider. `row` is the
 * catalog projection for payload.model (or undefined). Never mutates payload.
 */
export function evaluateDirectEligibility({ payload, path, modelSuffixes, row }) {
  // The Responses dialect has its own vocabulary (hp #981 / #1156); judged
  // first so a row that cannot speak it reports endpoint_not_chat_completions
  // exactly as before.
  if (path === '/responses') {
    return evaluateResponsesEligibility(payload, modelSuffixes, row);
  }
  if (path !== '/chat/completions' && path !== '/messages') {
    return bail('endpoint_not_chat_completions');
  }
  const isMessagesDialect = path === '/messages';
  const allowedFields = isMessagesDialect ? ALLOWED_MESSAGES_FIELDS : ALLOWED_FIELDS;

  if (typeof payload?.model !== 'string' || payload.model.length === 0) {
    return bail('model_not_in_catalog');
  }
  if (isFree(payload.model)) {
    return bail('free_model');
  }
  if (isRouterModel(payload.model)) {
    return bail('auto_router_model');
  }
  if (Array.isArray(modelSuffixes) && modelSuffixes.length > 0) {
    return bail('or_routing_suffix');
  }
  // A ZDR request may go direct only when the candidate row is itself
  // zero-data-retention (isZdrRow: provider ceiling + the row's own flag); any
  // other row bails so OpenRouter's router enforces ZDR endpoint selection.
  // Keep byte-in-sync with horse-power eligibility.ts (conformance test).
  if (payload.provider?.zdr === true && !isZdrRow(row)) {
    return bail('zdr_requested');
  }

  // Web search is OpenRouter-native: only OpenRouter executes the `web` plugin
  // and the `openrouter:web_search` server tool. A direct provider (Fireworks)
  // silently drops the tool and answers with NO search results. The plugin form
  // bails via the allowlist sweep below, but the SERVER-TOOL form does not
  // (`tools` is allowlisted; the tools bail fires only when the row lacks tool
  // support) — so a web_search tool on a tool-capable model would reach Fireworks
  // and lose the search. Force OpenRouter for either encoding. Keep byte-in-sync
  // with horse-power services/directProviders/eligibility.ts (conformance test).
  //
  // NOT unconditional: a provider in WEB_SEARCH_DIRECT_PROVIDERS runs the
  // search itself (Venice). Forcing that row to OpenRouter is not the harmless
  // long way round it is for Fireworks — OpenRouter has never heard of a
  // `venice/*` id, so the bail was a failed request, and web search is on by
  // default in the web app.
  if (requestsWebSearch(payload) && !servesWebSearchNatively(row, payload)) {
    return bail('web_search_requires_openrouter');
  }
  // Anthropic's dated web-search tool on such a row: hp reaches the same bail
  // through its third wire form (hp #882), which this port does not carry yet
  // (hp #883). Stated here for the rows this file newly admits, so a dated
  // tool is never forwarded to a provider whose `tools` schema is functions.
  if (
    row &&
    WEB_SEARCH_DIRECT_PROVIDERS.has(row.provider) &&
    Array.isArray(payload.tools) &&
    payload.tools.some(isAnthropicDatedWebSearchTool)
  ) {
    return bail('web_search_requires_openrouter');
  }

  // Allowlist sweep — unknown/OpenRouter-specific keys bail.
  for (const key of Object.keys(payload)) {
    if (allowedFields.has(key) || IGNORED_FIELDS.has(key) || UNHONORED_CLIENT_FIELDS.has(key)) continue;
    if (payload[key] === undefined) continue;
    // OpenRouter's `reasoning` object is TRANSLATED, not copied: validated
    // here (unhonorable knobs bail with the member named), rewritten to
    // `reasoning_effort` by projectAllowedFields. Chat dialect only — the
    // /messages dialect carries Anthropic-native `thinking`.
    if (key === 'reasoning' && !isMessagesDialect) {
      const canon = canonicalizeReasoningObject(payload.reasoning, { allowOff: row?.reasoningOff === true });
      if (canon.bailMember !== undefined) return bail('unmappable_field', canon.bailMember);
      continue;
    }
    // `thinking` sent on the CHAT dialect, for a row that has no other route
    // (absorbsChatThinking). The projection copies only the allowlist, so it
    // is not forwarded as received; the provider's shaping decides what, if
    // anything, goes out in its place. Mirror of hp eligibility.ts.
    if (key === 'thinking' && !isMessagesDialect && absorbsChatThinking(row, payload.thinking)) continue;
    // OpenRouter's legacy `include_reasoning` boolean is `!reasoning.exclude`
    // under an older name: consumed, because the direct paths never stream
    // reasoning content either way. A non-boolean still bails. Mirror of hp
    // eligibility.ts (#997).
    if (key === 'include_reasoning' && !isMessagesDialect && typeof payload.include_reasoning === 'boolean') {
      continue;
    }
    // Gemini `safety_settings`: validated here, forwarded to vertex rows /
    // stripped elsewhere at projection. Chat dialect only. Mirror of hp.
    // OpenAI `verbosity`: admitted only for a row whose provider honors it
    // (VERBOSITY_DIRECT_PROVIDERS), and only in its documented values —
    // projectAllowedFields forwards it for those rows. Any other row keeps
    // the pre-existing `unsupported_field verbosity` bail. Chat dialect only.
    // Mirror of hp eligibility.ts.
    if (key === 'verbosity' && !isMessagesDialect && row && VERBOSITY_DIRECT_PROVIDERS.has(row.provider)) {
      if (!VERBOSITY_VALUES.has(payload.verbosity)) return bail('unmappable_field', 'verbosity');
      continue;
    }
    if (key === 'safety_settings' && !isMessagesDialect) {
      const check = validateSafetySettings(payload.safety_settings);
      if (check.bailMember !== undefined) return bail('unmappable_field', check.bailMember);
      continue;
    }
    // Anthropic `safeguards` (server-side tool-use classifier, beta
    // `dangerous-tool-use-*`): admitted on the /messages dialect in its
    // documented shape. projectAllowedFields drops it (not allowlisted); the
    // Messages relay re-attaches it for an anthropic row when the caller sent
    // the beta (messages.mjs). Any other provider has no such parameter.
    if (key === 'safeguards' && isMessagesDialect) {
      if (!isSafeguardsArray(payload.safeguards)) return bail('unmappable_field', 'safeguards');
      continue;
    }
    // A `provider` the row already honors — `zdr: true`, an `ignore` list
    // that does not name the row's provider, an `order`/`only` that names it
    // — is absorbed and never forwarded (`provider` is not allowlisted). Any
    // other routing directive still bails. See isAbsorbableProviderObject.
    if (key === 'provider' && isAbsorbableProviderObject(payload.provider, row)) continue;
    if (key === 'provider') return bail('unsupported_field', providerBailField(payload.provider, row));
    return bail('unsupported_field', key);
  }

  if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
    return bail('malformed_messages');
  }
  let totalImageDataUriChars = 0;
  for (const message of payload.messages) {
    if (!message || typeof message !== 'object') return bail('malformed_messages');
    const allowedMessageFields = isMessagesDialect
      ? ALLOWED_MESSAGES_MESSAGE_FIELDS
      : ALLOWED_MESSAGE_FIELDS;
    // On Anthropic's own wire a message may carry its own `output_config`
    // and `tool_addition` blocks (see isToolAdditionBlock).
    const anthropicWire = isMessagesDialect && row !== undefined && ANTHROPIC_WIRE_PROVIDERS.has(row.provider);
    const toolResultImages = isMessagesDialect && row !== undefined && TOOL_RESULT_IMAGE_PROVIDERS.has(row.provider);
    for (const key of Object.keys(message)) {
      if (key === 'output_config' && anthropicWire && isPlainObject(message.output_config)) continue;
      if (!allowedMessageFields.has(key)) {
        return bail('unsupported_message_field', key);
      }
    }
    // `reasoning` on a message is admitted only in the exact shape the
    // OpenCode/Vercel-AI-SDK echo actually takes — a STRING on an ASSISTANT
    // turn — and projectAllowedFields renames or drops it. Everything else
    // keeps bailing. Mirror of hp eligibility.ts.
    if (!isMessagesDialect && (message.reasoning !== undefined || message.reasoning_details !== undefined)) {
      if (message.role !== 'assistant') {
        return bail(
          'unsupported_message_field',
          message.reasoning !== undefined ? 'reasoning' : 'reasoning_details',
        );
      }
      if (message.reasoning !== undefined && typeof message.reasoning !== 'string') {
        return bail('unsupported_message_field', 'reasoning');
      }
    }
    // Message-level cache_control: documented ephemeral shape only.
    if (
      !isMessagesDialect &&
      message.cache_control !== undefined &&
      !isEphemeralCacheControl(message.cache_control)
    ) {
      return bail('unsupported_message_field', 'cache_control');
    }
    if (isMessagesDialect) {
      // Same row-aware image admission as the chat branch below; the block
      // validator applies the Anthropic-strict media/size rules (no
      // translator boundary exists on this dialect to bail them later).
      const allowImageBlocks =
        message.role === 'user' &&
        row !== undefined &&
        row.supportsImageInput === true &&
        IMAGE_DIRECT_PROVIDERS.has(row.provider);
      if (!isSupportedAnthropicContent(message.content, allowImageBlocks, anthropicWire, toolResultImages)) {
        return bail('non_text_content');
      }
      // Aggregate cap across the payload, mirroring the chat branch.
      totalImageDataUriChars += anthropicImageBlockChars(message.content);
      if (totalImageDataUriChars > MAX_TOTAL_IMAGE_DATA_URI_CHARS) {
        return bail('non_text_content');
      }
    } else {
      // Image admission peeks at the row (same documented exception as the
      // ZDR check): only a provider in IMAGE_DIRECT_PROVIDERS whose candidate
      // advertises image support may be handed data-URI image parts, and only
      // in USER turns. Kept in behavioral lockstep with horse-power's gate
      // (the hp conformance suite compares the two).
      const allowImages =
        message.role === 'user' &&
        row !== undefined &&
        row.supportsImageInput === true &&
        IMAGE_DIRECT_PROVIDERS.has(row.provider);
      // Prior-turn thinking replayed as a `reasoning` content part is dropped,
      // not disqualifying — but ONLY on the Anthropic seam, the one adapter
      // whose translator drops these parts. Admitting them for a Fireworks or
      // Vertex row would ship an unknown content-part shape to a chat endpoint
      // that speaks the message-level `reasoning_content` field instead, drawing
      // a schema 400 (a burned attempt + a false allowlist-drift alarm) ahead of
      // the clean OpenRouter bail those rows take today. Assistant turns only.
      const allowReasoningParts =
        message.role === 'assistant' &&
        (ANTHROPIC_WIRE_PROVIDERS.has(row?.provider) || CLAUDE_CHAT_WIRE_PROVIDERS.has(row?.provider));
      // Fireworks-stack rows take a narrower media set than the shared
      // validator clears (see FIREWORKS_IMAGE_MEDIA_TYPES).
      const imageMediaTypes =
        allowImages && FIREWORKS_WIRE_PROVIDERS.has(row.provider) ? FIREWORKS_IMAGE_MEDIA_TYPES : null;
      if (!isSupportedChatContent(message.content, allowImages, allowReasoningParts, imageMediaTypes))
        return bail('non_text_content');
      // A block-less assistant turn would be emptied by the translator — it
      // drops reasoning parts AND empty text blocks — which then drops the empty
      // turn and MERGES the surrounding user turns, silently restructuring the
      // conversation the fallback route would send intact. Bail unless a block
      // SURVIVES translation or the turn carries tool_calls. Checked for EVERY
      // content form (string, array, null/absent), so `[reasoning]`,
      // `[reasoning, {text:''}]`, `''`, and `null` are all handled the same
      // (CodeRabbit on #164/#908); the tool_calls exemption keeps the ordinary
      // assistant tool-call turn (content:null + tool_calls) eligible.
      if (
        allowReasoningParts &&
        !hasSurvivingBlock(message.content) &&
        !(Array.isArray(message.tool_calls) && message.tool_calls.length > 0)
      ) {
        return bail('non_text_content');
      }
      // Aggregate cap across the whole payload: each image passed the
      // per-image ceiling above, but their SUM is what the provider's
      // request limit actually constrains.
      totalImageDataUriChars += imageDataUriChars(message.content);
      if (totalImageDataUriChars > MAX_TOTAL_IMAGE_DATA_URI_CHARS) {
        return bail('non_text_content');
      }
    }
  }

  if (isMessagesDialect && !isSupportedAnthropicSystem(payload.system)) {
    return bail('non_text_content');
  }

  if (!isSupportedResponseFormat(payload.response_format, row)) {
    return bail('response_format_unsupported');
  }

  if (!row) {
    return bail('model_not_in_catalog');
  }
  if (!isRowEnabled(row)) {
    return bail('model_disabled');
  }
  // A web-search server tool is NOT a function tool and must not be counted
  // here when the provider serves search natively: upstreams.mjs strips it
  // from the body and re-encodes it as a provider parameter, so the model is
  // never asked to call anything. Counting it would bail a row that declares
  // no tool support but does search straight back to OpenRouter. Mirror of hp.
  // Array-guarded: `tools` is allowlisted but not shape-checked above, so a
  // malformed value (a string, an object) reaches this line. It is left for
  // the upstream to refuse, as on every other row, rather than thrown on here.
  const functionTools =
    Array.isArray(payload.tools) && servesWebSearchNatively(row, payload)
      ? payload.tools.filter((t) => !isWebSearchServerTool(t))
      : payload.tools;
  if (Array.isArray(functionTools) && functionTools.length > 0 && row.supportsTools !== true) {
    return bail('tools_unsupported_by_model');
  }

  return ELIGIBLE;
}

// ---------------------------------------------------------------------------
// The OpenAI Responses dialect (/v1/responses) — hp #981, served direct for
// OpenAI first-party since horse-power #1156. Mirror of horse-power
// services/directProviders/eligibility.ts (the gate) and
// bedrockResponsesPassthrough.ts (the projection); guarded by hp's
// enclaveEligibilityConformance test.
// ---------------------------------------------------------------------------

/**
 * Direct providers that serve the Responses dialect natively, so a Responses
 * request may be forwarded as an allowlisted pass-through. Bedrock's mantle is
 * such a surface too (hp's own path uses it); this relay offers the dialect
 * only to the providers RESPONSES_DIALECT.directProviders names. Keep in sync
 * with horse-power RESPONSES_DIRECT_PROVIDERS.
 */
export const RESPONSES_DIRECT_PROVIDERS = new Set(['bedrock', 'openai', 'azure']);

/**
 * Top-level fields a `/responses` request may carry to a direct row. Same
 * allowlist posture as ALLOWED_FIELDS: a field not listed here (or in
 * IGNORED_FIELDS / UNHONORED_CLIENT_FIELDS) skips the candidate — OpenRouter,
 * the status quo, serves it.
 *
 * Deliberately absent, so they skip: the STATEFUL features
 * (`previous_response_id`, `conversation`, `background`, `prompt`) — the
 * projection always sends `store: false`, so there is nothing upstream to
 * resume — `truncation`, a caller-chosen `service_tier`, and
 * `max_tool_calls` / `top_logprobs` / `stream_options` (unprobed).
 *
 * `user`, `safety_identifier`, `metadata` and `client_metadata` are admitted
 * and DROPPED at projection (OUR safety_identifier is set instead — never a
 * caller's); `temperature`/`top_p` are likewise dropped — the reasoning
 * models 400 on any non-default value, and OpenRouter's OpenAI endpoints
 * discard both (see bedrock.mjs BEDROCK_MAPPABLE_FIELDS).
 */
export const ALLOWED_RESPONSES_FIELDS = new Set([
  'model',
  'input',
  'instructions',
  'stream',
  'max_output_tokens',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'reasoning',
  'text',
  'include',
  'prompt_cache_key',
  'temperature',
  'top_p',
  'user',
  'safety_identifier',
  'metadata',
  'client_metadata',
]);

/**
 * The smallest `max_output_tokens` the OpenAI Responses API accepts
 * (horse-power #1173).
 *
 * WHY THIS EXISTS. Chat completions and OpenRouter take any positive cap, so a
 * client asking for 5 tokens is an ordinary request on the OpenRouter route.
 * The Responses API is not: probed 2026-10-28 on gpt-5.5, `max_output_tokens: 5`
 * is HTTP 400 "Invalid 'max_output_tokens': integer below minimum value.
 * Expected a value >= 16, but got 5 instead." Before this constant the
 * translators forwarded the cap unchecked, OpenAI answered 400, the relay
 * recorded the candidate as failed (hp's router classes the same 400 as a
 * `schema` failure — the class reserved for OUR allowlist drifting from what
 * the provider accepts, the loudest alarm in the design) and OpenRouter served
 * the request. The user saw nothing wrong; the alarm fired for an ordinary
 * client choice (seen in prod the day non-streaming went direct).
 *
 * WHY BAIL, NOT CLAMP. Clamping to 16 keeps the request direct but lets the
 * model emit up to 11 tokens the caller did not ask for and bills them.
 * Skipping the candidate (`unmappable_field` on the caller's own field) keeps
 * the request on OpenRouter, which honours the small cap, so nothing the
 * caller observes changes — the same contract as every other field the wire
 * cannot carry.
 *
 * REVISIT IF: OpenAI lowers or removes the minimum (re-probe; then drop the
 * check), or the small-cap share of OpenAI traffic grows enough that the
 * OpenRouter fee on it matters (then consider clamping, with a note on the
 * billed overage). Bedrock mantle rides the same translators and is held to
 * the same rule; whether mantle enforces the minimum was not probed.
 *
 * Mirror of hp bedrockChatTranslator.ts RESPONSES_MIN_MAX_OUTPUT_TOKENS; hp's
 * conformance suite pins the two.
 */
export const RESPONSES_MIN_MAX_OUTPUT_TOKENS = 16;

/** Fields the pass-through forwards verbatim; everything else admitted above is dropped. */
export const RESPONSES_FORWARDED_FIELDS = new Set([
  'input',
  'instructions',
  'max_output_tokens',
  'tools',
  'tool_choice',
  'parallel_tool_calls',
  'reasoning',
  'text',
  'prompt_cache_key',
]);

/** Tool types forwarded on the Responses dialect, with the members each may carry (mirror of hp). */
const RESPONSES_TOOL_KEYS = {
  function: new Set(['type', 'name', 'description', 'parameters', 'strict']),
  custom: new Set(['type', 'name', 'description', 'format']),
  namespace: new Set(['type', 'name', 'description', 'tools']),
};
const RESPONSES_FUNCTION_TOOL_KEYS = RESPONSES_TOOL_KEYS.function;
const RESPONSES_REASONING_SUMMARIES = new Set(['auto', 'concise', 'detailed', null]);
const RESPONSES_TEXT_FORMATS = new Set(['text', 'json_object', 'json_schema']);
const RESPONSES_VERBOSITY_VALUES = new Set(['low', 'medium', 'high']);
/** The Responses `input_image` media set — the chat translator's, for the same reason. */
const RESPONSES_IMAGE_DATA_URI_PREFIX_RE = /^data:image\/(png|jpeg|webp);base64,/;
/** The Responses API's accepted service_tier values; a row tier outside them skips. */
const RESPONSES_SERVICE_TIERS = new Set(['auto', 'default', 'flex', 'priority']);

function isResponsesWebSearchTool(tool) {
  const type = tool?.type;
  return typeof type === 'string' && (type.startsWith('web_search') || type === 'openrouter:web_search');
}

function isResponsesDataImage(url) {
  if (typeof url !== 'string' || !RESPONSES_IMAGE_DATA_URI_PREFIX_RE.test(url)) return false;
  if (url.length > MAX_IMAGE_DATA_URI_CHARS) return false;
  return isCanonicalBase64(url.slice(url.indexOf(';base64,') + ';base64,'.length));
}

/** Only these keys may ride on an item of the given type; anything else is a shape we did not clear. */
const RESPONSES_ITEM_KEYS = {
  message: new Set(['type', 'role', 'content', 'id', 'status', 'phase']),
  function_call: new Set(['type', 'call_id', 'name', 'arguments', 'id', 'status', 'namespace']),
  function_call_output: new Set(['type', 'call_id', 'output', 'id', 'status']),
  custom_tool_call: new Set(['type', 'call_id', 'name', 'input', 'id', 'status', 'namespace']),
  custom_tool_call_output: new Set(['type', 'call_id', 'output', 'id', 'status']),
};

function checkResponsesPart(part, allowImages, assistant) {
  if (!part || typeof part !== 'object') return { ok: false, reason: 'malformed_messages' };
  switch (part.type) {
    case 'input_text':
      return !assistant && typeof part.text === 'string' ? { ok: true, imageChars: 0 } : { ok: false, reason: 'malformed_messages' };
    case 'output_text':
      return assistant && typeof part.text === 'string' ? { ok: true, imageChars: 0 } : { ok: false, reason: 'malformed_messages' };
    case 'refusal':
      return assistant && typeof part.refusal === 'string' ? { ok: true, imageChars: 0 } : { ok: false, reason: 'malformed_messages' };
    case 'input_image':
      if (assistant || !allowImages || part.file_id !== undefined || !isResponsesDataImage(part.image_url)) {
        return { ok: false, reason: 'non_text_content' };
      }
      if (part.detail !== undefined && part.detail !== 'auto' && part.detail !== 'low' && part.detail !== 'high') {
        return { ok: false, reason: 'unmappable_field', field: 'input_image.detail' };
      }
      return { ok: true, imageChars: part.image_url.length };
    default:
      return { ok: false, reason: 'non_text_content' };
  }
}

function checkResponsesParts(content, allowImages, assistant) {
  if (typeof content === 'string') return { ok: true, imageChars: 0 };
  if (!Array.isArray(content)) return { ok: false, reason: 'malformed_messages' };
  let imageChars = 0;
  for (const part of content) {
    const verdict = checkResponsesPart(part, allowImages, assistant);
    if (!verdict.ok) return verdict;
    imageChars += verdict.imageChars ?? 0;
  }
  return { ok: true, imageChars };
}

/**
 * One `input[]` item. A `reasoning` item skips whatever it carries: an
 * `encrypted_content` blob is bound to the provider that issued it, and
 * without one the item references a stored response that `store: false`
 * never created. Such a session keeps riding the route that produced it.
 */
function checkResponsesItem(item, row) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { ok: false, reason: 'malformed_messages' };
  const type = item.type === undefined && typeof item.role === 'string' ? 'message' : item.type;
  if (type === 'reasoning') return { ok: false, reason: 'unmappable_field', field: 'input.reasoning' };
  const allowedKeys = typeof type === 'string' ? RESPONSES_ITEM_KEYS[type] : undefined;
  if (!allowedKeys) {
    return { ok: false, reason: 'unmappable_field', field: `input.${typeof type === 'string' ? type.slice(0, 40) : 'unknown'}` };
  }
  for (const key of Object.keys(item)) {
    if (!allowedKeys.has(key)) return { ok: false, reason: 'unsupported_message_field', field: key };
  }
  const allowImages = row.supportsImageInput === true && IMAGE_DIRECT_PROVIDERS.has(row.provider);
  switch (type) {
    case 'message': {
      const role = item.role;
      if (role !== 'user' && role !== 'system' && role !== 'developer' && role !== 'assistant') {
        return { ok: false, reason: 'malformed_messages' };
      }
      return checkResponsesParts(item.content, role === 'user' && allowImages, role === 'assistant');
    }
    case 'function_call':
      return typeof item.call_id === 'string' && typeof item.name === 'string' && typeof item.arguments === 'string'
        ? { ok: true, imageChars: 0 }
        : { ok: false, reason: 'malformed_messages' };
    case 'custom_tool_call':
      return typeof item.call_id === 'string' && typeof item.name === 'string' && typeof item.input === 'string'
        ? { ok: true, imageChars: 0 }
        : { ok: false, reason: 'malformed_messages' };
    default:
      if (typeof item.call_id !== 'string') return { ok: false, reason: 'malformed_messages' };
      return checkResponsesParts(item.output, allowImages, false);
  }
}

/** A `tools[]` entry, by type. A namespace may only group function tools. */
function checkResponsesTool(tool) {
  const type = tool?.type;
  const allowedKeys = typeof type === 'string' ? RESPONSES_TOOL_KEYS[type] : undefined;
  if (!allowedKeys) {
    return { ok: false, field: `tools.${typeof type === 'string' ? type.slice(0, 40) : 'unknown'}` };
  }
  if (typeof tool.name !== 'string' || tool.name === '') return { ok: false, field: `tools.${type}` };
  for (const key of Object.keys(tool)) {
    if (!allowedKeys.has(key)) return { ok: false, field: `tools.${type}.${key.slice(0, 40)}` };
  }
  if (type === 'namespace') {
    if (!Array.isArray(tool.tools)) return { ok: false, field: 'tools.namespace' };
    for (const inner of tool.tools) {
      if (inner?.type !== 'function' || typeof inner.name !== 'string') return { ok: false, field: 'tools.namespace' };
      for (const key of Object.keys(inner)) {
        if (!RESPONSES_FUNCTION_TOOL_KEYS.has(key)) return { ok: false, field: `tools.namespace.${key.slice(0, 40)}` };
      }
    }
  }
  return { ok: true };
}

/**
 * The `/responses` gate. Same contract as evaluateDirectEligibility (pure,
 * never mutates), different vocabulary. The provider check comes FIRST, so a
 * request whose row cannot speak this dialect reports exactly what it did
 * before regardless of its shape. Mirror of hp evaluateResponsesEligibility.
 */
function evaluateResponsesEligibility(payload, modelSuffixes, row) {
  if (!row || !RESPONSES_DIRECT_PROVIDERS.has(row.provider)) {
    return bail('endpoint_not_chat_completions');
  }
  if (typeof payload?.model !== 'string' || payload.model.length === 0) {
    return bail('model_not_in_catalog');
  }
  if (isFree(payload.model)) return bail('free_model');
  if (isRouterModel(payload.model)) return bail('auto_router_model');
  if (modelSuffixes.length > 0) return bail('or_routing_suffix');
  if (payload.provider?.zdr === true && !isZdrRow(row)) {
    return bail('zdr_requested');
  }
  const plugins = payload.plugins;
  if (
    (Array.isArray(plugins) && plugins.some((p) => p?.id === 'web')) ||
    (Array.isArray(payload.tools) && payload.tools.some(isResponsesWebSearchTool))
  ) {
    return bail('web_search_requires_openrouter');
  }

  for (const key of Object.keys(payload)) {
    if (ALLOWED_RESPONSES_FIELDS.has(key) || IGNORED_FIELDS.has(key) || UNHONORED_CLIENT_FIELDS.has(key)) continue;
    if (payload[key] === undefined) continue;
    if (key === 'provider' && isAbsorbableProviderObject(payload.provider, row)) continue;
    if (key === 'provider') return bail('unsupported_field', providerBailField(payload.provider, row));
    return bail('unsupported_field', key);
  }

  if (payload.include !== undefined && payload.include !== null) {
    if (!Array.isArray(payload.include)) return bail('unmappable_field', 'include');
    if (payload.include.length > 0) {
      return bail(
        'unmappable_field',
        payload.include.includes('reasoning.encrypted_content') ? 'include.reasoning.encrypted_content' : 'include',
      );
    }
  }

  const reasoning = payload.reasoning;
  if (reasoning !== undefined && reasoning !== null) {
    if (typeof reasoning !== 'object' || Array.isArray(reasoning)) return bail('unmappable_field', 'reasoning');
    for (const key of Object.keys(reasoning)) {
      if (key !== 'effort' && key !== 'summary') return bail('unmappable_field', `reasoning.${key.slice(0, 40)}`);
    }
    if (reasoning.effort !== undefined && reasoning.effort !== null && typeof reasoning.effort !== 'string') {
      return bail('unmappable_field', 'reasoning.effort');
    }
    if (reasoning.summary !== undefined && !RESPONSES_REASONING_SUMMARIES.has(reasoning.summary)) {
      return bail('unmappable_field', 'reasoning.summary');
    }
  }

  const text = payload.text;
  if (text !== undefined && text !== null) {
    if (typeof text !== 'object' || Array.isArray(text)) return bail('unmappable_field', 'text');
    for (const key of Object.keys(text)) {
      if (key !== 'format' && key !== 'verbosity') return bail('unmappable_field', `text.${key.slice(0, 40)}`);
    }
    if (text.verbosity !== undefined && text.verbosity !== null && !RESPONSES_VERBOSITY_VALUES.has(text.verbosity)) {
      return bail('unmappable_field', 'text.verbosity');
    }
    if (text.format !== undefined && text.format !== null && !RESPONSES_TEXT_FORMATS.has(text.format?.type)) {
      return bail('unmappable_field', 'text.format');
    }
  }

  if (payload.instructions !== undefined && payload.instructions !== null && typeof payload.instructions !== 'string') {
    return bail('unmappable_field', 'instructions');
  }

  const input = payload.input;
  if (typeof input === 'string') {
    if (input === '') return bail('malformed_messages');
  } else if (Array.isArray(input) && input.length > 0) {
    let imageChars = 0;
    for (const item of input) {
      const verdict = checkResponsesItem(item, row);
      if (!verdict.ok) return bail(verdict.reason, verdict.field);
      imageChars += verdict.imageChars ?? 0;
      if (imageChars > MAX_TOTAL_IMAGE_DATA_URI_CHARS) return bail('non_text_content');
    }
  } else {
    return bail('malformed_messages');
  }

  if (payload.tools !== undefined && payload.tools !== null) {
    if (!Array.isArray(payload.tools)) return bail('unmappable_field', 'tools');
    for (const tool of payload.tools) {
      const verdict = checkResponsesTool(tool);
      if (!verdict.ok) return bail('unmappable_field', verdict.field);
    }
  }
  const choice = payload.tool_choice;
  if (
    choice !== undefined &&
    choice !== null &&
    choice !== 'auto' &&
    choice !== 'none' &&
    choice !== 'required' &&
    !((choice?.type === 'function' || choice?.type === 'custom') && typeof choice?.name === 'string')
  ) {
    return bail('unmappable_field', 'tool_choice');
  }

  if (!isRowEnabled(row)) return bail('model_disabled');
  if (Array.isArray(payload.tools) && payload.tools.length > 0 && row.supportsTools !== true) {
    return bail('tools_unsupported_by_model');
  }
  return ELIGIBLE;
}

/**
 * The Responses pass-through body: the row's wire model, `store: false`
 * (nothing here reads a stored response back, and the gate refuses the
 * stateful fields that would), and the forwarded fields verbatim. The gate
 * has already cleared every field's shape; this decides what reaches the
 * wire. Returns `{ body }` or `{ skip, offendingField? }`. Mirror of hp
 * bedrockResponsesPassthrough.ts toBedrockResponsesRequest. Never mutates
 * `payload` (the OpenRouter fallback keeps the caller's body).
 */
export function projectResponsesRequest(payload, row) {
  // As the caller asked (horse-power #1159): a non-streaming Responses body
  // is relayed whole, like any other provider's JSON answer.
  const body = { model: row.upstreamModelId, stream: payload?.stream === true, store: false };
  for (const key of RESPONSES_FORWARDED_FIELDS) {
    const value = payload[key];
    // null is the Responses API's own "unset" (codex sends `reasoning: null`).
    if (value === undefined || value === null) continue;
    body[key] = value;
  }
  // Below the wire's minimum (RESPONSES_MIN_MAX_OUTPUT_TOKENS): skip, never a 400.
  if (typeof body.max_output_tokens === 'number' && body.max_output_tokens < RESPONSES_MIN_MAX_OUTPUT_TOKENS) {
    return { skip: 'unmappable_field', offendingField: 'max_output_tokens' };
  }
  if (row.serviceTier) {
    if (!RESPONSES_SERVICE_TIERS.has(row.serviceTier)) {
      return { skip: 'unmappable_field', offendingField: 'service_tier' };
    }
    body.service_tier = row.serviceTier;
  }
  // A `-pro` row (OpenAI, horse-power #1156): the row's reasoning mode on the
  // wire; the gate has already skipped any caller-supplied `reasoning.mode`.
  if (row.reasoningMode) {
    body.reasoning = { ...(body.reasoning ?? {}), mode: row.reasoningMode };
  }
  return { body };
}

/**
 * The replayable text of an OpenRouter `reasoning_details` array: the `text`
 * of every `reasoning.text` entry, in order, joined. Summary and encrypted
 * entries carry nothing Fireworks can replay and are skipped; any other shape
 * yields ''. Mirror of hp eligibility.ts (#256).
 */
export function reasoningDetailsText(details) {
  if (!Array.isArray(details)) return '';
  let text = '';
  for (const entry of details) {
    if (entry && typeof entry === 'object' && entry.type === 'reasoning.text' && typeof entry.text === 'string') {
      text += entry.text;
    }
  }
  return text;
}

/**
 * Build the upstream request body: a fresh object with ONLY allowlisted fields.
 * Never mutates payload. `model` comes from the row (the security invariant: wire
 * identity + billing rate from the same document).
 */
export function projectAllowedFields(payload, row, path = '/chat/completions') {
  const allowedFields = path === '/messages' ? ALLOWED_MESSAGES_FIELDS : ALLOWED_FIELDS;
  const body = {};
  for (const key of Object.keys(payload)) {
    if (!allowedFields.has(key)) continue;
    if (payload[key] === undefined) continue;
    body[key] = payload[key];
  }

  body.model = row.upstreamModelId;
  if (row.serviceTier) {
    body.service_tier = row.serviceTier;
  }

  // Token counts are the ONLY cost input on the direct path, so pin usage on.
  // stream_options is an OpenAI-ism the /messages surface 400s on.
  if (path !== '/messages') {
    if (payload.stream === true) {
      body.stream_options = { ...(payload.stream_options ?? {}), include_usage: true };
    } else {
      delete body.stream_options;
    }

    // OpenRouter's `reasoning` object → the canonical `reasoning_effort`,
    // overriding a legacy top-level `reasoning_effort` (the object takes
    // precedence per OpenRouter's docs). Eligibility already bailed
    // unhonorable shapes. Mirror of hp projectAllowedFields.
    if (payload.reasoning !== undefined) {
      const canon = canonicalizeReasoningObject(payload.reasoning, { allowOff: row?.reasoningOff === true });
      if (canon.bailMember === undefined && canon.effort !== undefined) {
        body.reasoning_effort = canon.effort;
      }
    }

    // Gemini `safety_settings`: FORWARD to vertex, strip elsewhere by omission
    // (not allowlisted). Vertex accepts and honors it. Mirror of hp.
    if (payload.safety_settings !== undefined && row.provider === 'vertex') {
      body.safety_settings = payload.safety_settings;
    }

    // OpenAI `verbosity`: forwarded to the providers that honor it (the gate
    // already bailed any other row and any invalid value). Mirror of hp.
    if (payload.verbosity !== undefined && VERBOSITY_DIRECT_PROVIDERS.has(row.provider)) {
      body.verbosity = payload.verbosity;
    }

    // Assistant-turn reasoning echoes: rename a string `reasoning` to the
    // Fireworks-native `reasoning_content` on Fireworks rows, DROP it for
    // every other provider; a `reasoning_details` array replays its text on
    // Fireworks rows (#256) and is dropped elsewhere. Affected
    // messages are CLONED — the never-mutate contract covers the client
    // payload's nested objects, which the OpenRouter fallback still sends.
    // Message-level cache_control: kept for anthropic rows (translator
    // attaches to the last block) and Claude chat-wire rows (the provider's
    // shaping places it), stripped elsewhere. Signed Claude
    // `reasoning_details` are kept for Claude chat-wire rows. Mirror of hp.
    const keepCacheControl = ANTHROPIC_WIRE_PROVIDERS.has(row.provider) || CLAUDE_CHAT_WIRE_PROVIDERS.has(row.provider);
    const keepClaudeReasoning = CLAUDE_CHAT_WIRE_PROVIDERS.has(row.provider);
    if (Array.isArray(body.messages)) {
      const needsRewrite = body.messages.some(
        (m) =>
          m !== null &&
          typeof m === 'object' &&
          (m.reasoning !== undefined ||
            m.reasoning_details !== undefined ||
            m.cot_id !== undefined ||
            (!keepCacheControl && m.cache_control !== undefined)),
      );
      if (needsRewrite) {
        const replayAsContent = FIREWORKS_WIRE_PROVIDERS.has(row.provider);
        body.messages = body.messages.map((m) => {
          if (m === null || typeof m !== 'object') return m;
          if (
            m.reasoning === undefined &&
            m.reasoning_details === undefined &&
            m.cot_id === undefined &&
            (keepCacheControl || m.cache_control === undefined)
          ) {
            return m;
          }
          // `cot_id` is dropped for every provider on this (chat) dialect — see
          // ALLOWED_MESSAGE_FIELDS; the /messages dialect never admits it.
          const { reasoning, reasoning_details, cache_control, cot_id: _cotId, ...rest } = m;
          if (keepCacheControl && cache_control !== undefined) {
            rest.cache_control = cache_control;
          }
          if (keepClaudeReasoning && m.role === 'assistant') {
            const signed = claudeReasoningDetails(reasoning_details);
            if (signed) rest.reasoning_details = signed;
          }
          // Assistant turns only — eligibility already bailed the field on
          // any other role, so this is a belt against a future call site.
          // A string `reasoning` wins; otherwise the text entries of a
          // `reasoning_details` array (OpenRouter's documented replay shape,
          // #256) are joined — the same thinking under the other name.
          if (replayAsContent && m.role === 'assistant' && rest.reasoning_content === undefined) {
            if (typeof reasoning === 'string' && reasoning !== '') {
              rest.reasoning_content = reasoning;
            } else {
              const text = reasoningDetailsText(reasoning_details);
              if (text !== '') rest.reasoning_content = text;
            }
          }
          return rest;
        });
      }
    }
  }

  return body;
}
