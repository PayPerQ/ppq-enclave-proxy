/**
 * Multi-upstream connector helpers (Phase 1b).
 *
 * hp's /enclave/authorize returns an ordered `upstreams` candidate list — a
 * direct provider (Fireworks) first, OpenRouter as the terminal fallback. These
 * helpers turn a DIRECT candidate + the neutral (pre-transformPayload) payload
 * into an outbound request, running the ported eligibility gate on the decrypted
 * body first. server.mjs drives the try-in-order loop + streaming.
 *
 * A direct attempt that is ineligible OR fails at any stage falls back to the
 * next candidate, so being conservative here only ever costs the direct
 * optimization — never a user-visible failure.
 */
import https from 'node:https';
import { createHash } from 'node:crypto';
import { computeVertexSafetyLabel } from './routing.mjs';
import {
  FIREWORKS_WIRE_PROVIDERS,
  evaluateDirectEligibility,
  isEphemeralCacheControl,
  isWebSearchServerTool,
  projectAllowedFields,
} from './eligibility.mjs';

/**
 * Adapt an /authorize candidate (snake_case projection) to the `row` shape the
 * ported eligibility gate + projectAllowedFields expect (camelCase). hp only
 * offers enabled + circuit-healthy direct candidates, so enabled is always true.
 * `zdr` is copied only when hp sent it (any value but a literal true is false);
 * an absent flag stays absent so isZdrRow falls back to the provider set.
 */
export function candidateToRow(candidate) {
  const row = {
    provider: candidate.provider,
    upstreamModelId: candidate.upstream_model,
    orSlug: candidate.or_slug,
    serviceTier: candidate.service_tier || '',
    supportsTools: candidate.supports_tools === true,
    supportsImageInput: candidate.supports_image_input === true,
    enabled: true,
    enabledOverride: null,
  };
  if ('zdr' in candidate) row.zdr = candidate.zdr === true;
  // The one reasoning mode a row may carry (OpenAI `-pro` rows, horse-power
  // #1156): the base model served with `reasoning.mode: 'pro'`. Any other
  // value is dropped rather than put on a wire body.
  if (candidate.reasoning_mode === 'pro') row.reasoningMode = 'pro';
  // hp marks rows whose upstream honours reasoning_effort 'none'; only a
  // literal true lets reasoning.enabled:false ride direct.
  if (candidate.reasoning_off === true) row.reasoningOff = true;
  return row;
}

/** True for the OpenRouter terminal fallback candidate. */
export function isOpenRouter(candidate) {
  return candidate?.provider === 'openrouter';
}

/**
 * hp's /authorize contract puts an OpenRouter candidate LAST in every list
 * (buildEnclaveUpstreams appends it unconditionally) — but the loop must not
 * 502 private-mode traffic over an hp bug or a future refactor that breaks
 * that contract. OpenRouter must be TERMINAL, not merely present: the loop
 * only pipes-regardless-of-status the LAST candidate, so a misplaced OR
 * entry would be drained on a 5xx like any direct candidate and the request
 * could still exhaust (CodeRabbit, this PR — presence alone was a
 * half-guard). Direct candidates keep their relative order; any OR entries
 * collapse into one terminal (reusing a misplaced one, synthesizing when
 * absent); an absent/empty list becomes the pure-OpenRouter singleton (the
 * pre-Phase-1b behavior). A list of only-skippable direct candidates (e.g.
 * vertex with no mintable token) then always has somewhere to fall.
 */
export function normalizeCandidates(upstreams) {
  const list = Array.isArray(upstreams) && upstreams.length > 0 ? upstreams : [];
  // No fast-path: an early return for already-terminal lists skipped the
  // dedupe, so [OR, OR] kept both entries — the invariant must hold by
  // construction on EVERY input (CodeRabbit, this PR, round three).
  const fallback = [...list].reverse().find(isOpenRouter) || { provider: 'openrouter' };
  return [...list.filter((candidate) => !isOpenRouter(candidate)), fallback];
}

/**
 * Build the outbound request for a DIRECT candidate, or a skip reason.
 *
 * @param basePayload the resolved-but-untransformed payload (what eligibility +
 *   projectAllowedFields operate on — NOT the OpenRouter-transformed one).
 * @param ports  host -> local vsock tunnel port (the enclave's registry;
 *   provider-name keys remain as a fallback for older hp candidate payloads)
 * @param keys   key_ref  -> provisioned upstream API key
 * @returns {opts, bodyStr, provider, orSlug, upstreamModel} on success,
 *          or {skip: <reason>, offendingField?} when this candidate can't be used.
 */
/**
 * Venice layers its OWN system prompt on top of the caller's unless told not
 * to: `venice_parameters.include_venice_system_prompt` is declared in Venice's
 * schema as a boolean defaulting to TRUE. These are exactly the uncensored
 * models this route exists to serve, so accepting that default would let an
 * upstream prompt we neither wrote nor version silently shape every answer,
 * and would make the same weights behave differently here than on
 * horse-power's direct path, which has always sent the flag
 * (services/directProviders/veniceAdapter.ts).
 *
 * It is also a BILLING defect, which is how this was found. Measured in
 * production on 2026-09-23, minutes after Venice was first keyed on the
 * enclave: "Say hello in five words." to `venice/gemma-4-uncensored` billed
 * 19 input tokens through horse-power and 1578 through here — Venice's own
 * prompt, ~1560 tokens, charged to the caller on every request, about 38x the
 * price for the identical answer.
 *
 * A caller cannot re-enable it: `venice_parameters` is not an allowed field,
 * so projectAllowedFields has already dropped any copy of it before this runs,
 * and this assignment is the only writer. Web search joins THIS object rather
 * than a second assignment, because `venice_parameters` is one JSON member and
 * a later whole-object assignment would silently drop the flag.
 */

/**
 * The one field in the shared allowlist that Venice's schema does not declare
 * (`additionalProperties: false` at its root), so forwarding it is a certain
 * 400. Skipped with the field named rather than stripped: dropping a caller's
 * `logit_bias` would change what the model sees while reporting success.
 * Mirror of hp veniceAdapter.ts VENICE_UNSUPPORTED_FIELDS.
 */
export const VENICE_UNSUPPORTED_FIELDS = new Set(['logit_bias']);

/**
 * Image media types Venice accepts. Narrower than the shared gate, which also
 * admits heic/heif for the providers that take them: Venice answers those
 * with a 400. Mirror of hp veniceAdapter.ts.
 */
const VENICE_IMAGE_DATA_URI_RE = /^data:image\/(png|jpeg|webp);base64,/;

/**
 * Images per message when hp's candidate does not say. One is what every
 * Venice vision row accepts, so an older hp (no `max_images_per_message`)
 * can only under-admit here, never forward a request Venice will refuse.
 */
export const VENICE_DEFAULT_MAX_IMAGES_PER_MESSAGE = 1;

function isVeniceCandidate(candidate) {
  return candidate?.provider === 'venice' || candidate?.host === 'api.venice.ai';
}

/**
 * The Venice wire value for a caller's web-search intent, or undefined when
 * they asked for none. Mirror of hp veniceAdapter.ts `veniceWebSearchMode`.
 *
 *   ON   -> `plugins: [{ id: 'web' }]`     always search
 *   AUTO -> `tools: [{ type: 'web_search' }]`
 *
 * Both map to `'on'`, never `'auto'`: hp measured Venice's `auto` firing on
 * the most trivial prompt, and every turn it fires on carries the per-search
 * surcharge — a mode whose price is a coin flip is not one a caller can
 * reason about. The web app does not offer Auto on these rows; the tool form
 * is reachable only by an API caller who put it in their own `tools`.
 */
export function veniceWebSearchMode(payload) {
  const plugins = payload?.plugins;
  if (Array.isArray(plugins) && plugins.some((p) => p?.id === 'web')) return 'on';
  const tools = payload?.tools;
  if (Array.isArray(tools) && tools.some(isWebSearchServerTool)) return 'on';
  return undefined;
}

/**
 * Why this request's images cannot ride the Venice wire, as a skip, or
 * undefined when they can. The shared gate already decided WHETHER the row
 * takes images; these are Venice's limits on top — forwarded, each is a
 * certain upstream 400. The count is per MESSAGE, as hp probed it. Mirror of
 * hp veniceAdapter.ts `veniceImageBail`.
 */
export function veniceImageSkip(messages, maxImagesPerMessage) {
  if (!Array.isArray(messages)) return undefined;
  for (const message of messages) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    let images = 0;
    for (const part of content) {
      if (part?.type !== 'image_url') continue;
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof url !== 'string' || !VENICE_IMAGE_DATA_URI_RE.test(url)) {
        return { skip: 'non_text_content', offendingField: 'image_media_type' };
      }
      images += 1;
    }
    if (images > maxImagesPerMessage) {
      return { skip: 'too_many_images', offendingField: String(maxImagesPerMessage) };
    }
  }
  return undefined;
}

/**
 * What a Vertex request asks for beyond the projected body (#432). Vertex's
 * OpenAI-compatible surface emits a thinking model's thought parts only when
 * asked, and asks for it under a literal top-level `extra_body` key — Google's
 * documented wire shape, not a Python-SDK artefact. Without it the stream is
 * silent until the first answer token (44 s median on gemini-4-carbon,
 * measured 2026-11-11) and the SSE headers are held just as long. With it the
 * thoughts stream from the first seconds, flagged `extra_content.google.thought`,
 * and reasoningMirror.mjs lifts them into the OpenRouter `reasoning` shape.
 * Every Vertex row gets it: a non-thinking model emits no thought parts. The
 * client's own `extra_body`, if any, never reaches here (eligibility.mjs drops
 * the key as unhonored), so the field is always enclave-authored.
 *
 * `reasoning_effort` cannot ride beside it: the surface answers 400
 * "Expected one of either `reasoning_effort` or custom `thinking_config`;
 * found both" (#441, the v0.70.0 regression). An effort of low/medium/high is
 * therefore carried as `thinking_config.thinking_level` instead — accepted by
 * every Gemini 3+ model (probed 2026-11-12 on each family the Vertex row
 * serves); any other value (minimal, max, xhigh, none — not thinking levels
 * the surface accepts) keeps the top-level field and forgoes thoughts, as
 * before #432. Gemini 2.x refuses `thinking_level` outright ("not supported
 * by this model") while accepting `include_thoughts` alone, so on those
 * models every effort stays top-level the same way.
 */
export const VERTEX_EXTRA_BODY = Object.freeze({
  google: Object.freeze({ thinking_config: Object.freeze({ include_thoughts: true }) }),
});
export const VERTEX_THINKING_LEVELS = new Set(['low', 'medium', 'high']);
const VERTEX_NO_THINKING_LEVEL = /gemini-2\./;

/** The `thinking_config` for a given `reasoning_effort` on a wire model, or undefined when the two cannot be reconciled. */
export function vertexThinkingConfig(effort, model) {
  if (effort === undefined) return { include_thoughts: true };
  if (VERTEX_THINKING_LEVELS.has(effort) && !VERTEX_NO_THINKING_LEVEL.test(String(model ?? ''))) {
    return { include_thoughts: true, thinking_level: effort };
  }
  return undefined;
}

/**
 * Gemini families whose Vertex compat surface refuses OpenAI's repetition
 * penalties outright ("Penalty is not enabled for this model", 400 on any
 * non-zero value; probed 2026-11-13 on Argon, Carbon, Hydrogen and 3.8
 * Flash; 3.1 accepts them). OpenRouter's Vertex endpoint fails the same way,
 * so dropping the fields is the only way the request is served at all.
 */
const VERTEX_NO_PENALTY_MODELS = /gemini-(3\.8|4)/;

/** Google's documented escape for a replayed function call that carries no thought signature. */
export const VERTEX_SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';

/**
 * A Gemini thinking model refuses a turn whose last message is a `tool`
 * result when the assistant `tool_calls` it answers carry no
 * `extra_content.google.thought_signature` ("Function call is missing a
 * thought_signature in functionCall parts", probed 2026-11-13; a later user
 * turn is accepted). OpenAI-shaped clients never hold the signature, so the
 * sentinel goes on the FIRST call of a batch alone (the only one Google signs
 * and validates); unsigned siblings are left as they are. The messages are
 * CLONED: the projected body shares them with the caller's payload, which the
 * OpenRouter fallback still sends untouched.
 */
export function applyVertexThoughtSignatureSentinel(body) {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  if (messages[messages.length - 1]?.role !== 'tool') return false;
  let changed = false;
  body.messages = messages.map((m) => {
    if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) return m;
    // Google signs and validates only the FIRST call of a parallel batch:
    // the sentinel goes there alone; unsigned siblings are normal.
    const [first, ...rest] = m.tool_calls;
    if (typeof first?.extra_content?.google?.thought_signature === 'string') return m;
    changed = true;
    return {
      ...m,
      tool_calls: [
        {
          ...first,
          extra_content: {
            ...(first?.extra_content ?? {}),
            google: { ...(first?.extra_content?.google ?? {}), thought_signature: VERTEX_SKIP_THOUGHT_SIGNATURE },
          },
        },
        ...rest,
      ],
    };
  });
  return changed;
}

function applyVertexParameters(body, candidate) {
  if (candidate.provider !== 'vertex') return;
  // #459: the two Gemini 400 causes the direct row used to bail on (and
  // OpenRouter then failed the same way), absorbed here.
  if (VERTEX_NO_PENALTY_MODELS.test(String(body.model ?? ''))) {
    delete body.frequency_penalty;
    delete body.presence_penalty;
  }
  applyVertexThoughtSignatureSentinel(body);
  const thinking = vertexThinkingConfig(body.reasoning_effort, body.model);
  if (!thinking) return;
  delete body.reasoning_effort;
  body.extra_body = { google: { thinking_config: thinking } };
}

/**
 * Venice's request shape, applied to the projected body in place. Returns a
 * skip when the request cannot ride this wire, undefined otherwise. A skip is
 * a failed request for a `venice/*` model — there is no OpenRouter twin — which
 * is the honest outcome for a request this route cannot honour.
 */
function applyVeniceParameters(body, candidate, basePayload) {
  if (!isVeniceCandidate(candidate)) return undefined;

  // The web-search SERVER TOOL is not a function tool and must never reach
  // Venice: its `tools` schema describes functions. Its meaning is not lost,
  // it moves into `enable_web_search` below. An emptied array is deleted.
  const webSearch = veniceWebSearchMode(basePayload);
  if (Array.isArray(body.tools)) {
    body.tools = body.tools.filter((t) => !isWebSearchServerTool(t));
    if (body.tools.length === 0) delete body.tools;
  }

  for (const key of Object.keys(body)) {
    if (VENICE_UNSUPPORTED_FIELDS.has(key)) return { skip: 'unmappable_field', offendingField: key };
  }

  const maxImages =
    Number.isInteger(candidate.max_images_per_message) && candidate.max_images_per_message >= 0
      ? candidate.max_images_per_message
      : VENICE_DEFAULT_MAX_IMAGES_PER_MESSAGE;
  const imageSkip = veniceImageSkip(body.messages, maxImages);
  if (imageSkip) return imageSkip;

  // An Abliteration AI model Venice only passes along: the model's own rules
  // apply on this route too (abliterationRequestRules).
  if (Object.hasOwn(VENICE_HOSTED_ABLITERATION_MODELS, body.model)) {
    const hostedSkip = abliterationRequestRules(body, VENICE_HOSTED_ABLITERATION_MODELS[body.model]);
    if (hostedSkip) return hostedSkip;
  }

  // `include_search_results_in_stream` is what makes the citations reachable:
  // without it the search still runs and still bills, but the citation frame
  // never arrives, so the user sees sourceless claims and the settle has no
  // evidence a search ran (veniceCitations.mjs counts from that frame).
  // `enable_web_citations` stays at its default: it interleaves `^1,4^`
  // superscripts the web app does not parse.
  body.venice_parameters = {
    include_venice_system_prompt: false,
    ...(webSearch
      ? { enable_web_search: webSearch, include_search_results_in_stream: true }
      : {}),
  };
  return undefined;
}

/** Claude models on Venice's chat wire (horse-power #1571). */
export const VENICE_CLAUDE_PROVIDER = 'venice-claude';

/**
 * The projected chat fields Venice carries to Claude as sent. Any other
 * projected field skips the candidate; the next one serves the request.
 */
export const VENICE_CLAUDE_MAPPABLE_FIELDS = new Set([
  'model',
  'messages',
  'stream',
  'stream_options',
  'temperature',
  'top_p',
  'top_k',
  'max_tokens',
  'max_completion_tokens',
  'stop',
  'tools',
  'tool_choice', // `auto` only: Venice does not forward a forced choice
  'parallel_tool_calls', // `true` only
  'response_format', // `text` only: `json_object` is not forwarded
  'n', // 1 only
  'reasoning_effort',
  'user', // dropped, as on the Anthropic wire
]);

/** `reasoning_effort` values Venice takes for Claude; `xhigh` not on the 4.6 pair. */
const VENICE_CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const VENICE_CLAUDE_NO_XHIGH = /^claude-(opus|sonnet)-4-6$/;

/** Images per message when hp's candidate does not say. */
export const VENICE_CLAUDE_DEFAULT_MAX_IMAGES_PER_MESSAGE = 10;

const CLAUDE_REASONING_PART_TYPES = new Set(['reasoning', 'thinking', 'redacted_thinking', 'redacted_reasoning']);

/** A copy of one chat message in the shape Venice takes for Claude, or a skip. */
function veniceClaudeMessage(message) {
  if (message === null || typeof message !== 'object') return { message };
  const { cache_control: mark, reasoning_content: _echo, ...out } = message;
  if (Array.isArray(out.content)) {
    // Replayed reasoning parts carry no signature; the signed form rides
    // `reasoning_details`.
    out.content = out.content.filter((part) => !CLAUDE_REASONING_PART_TYPES.has(part?.type));
    for (const part of out.content) {
      if (part?.cache_control !== undefined && !isEphemeralCacheControl(part.cache_control)) {
        return { skip: 'unsupported_message_field', offendingField: 'cache_control' };
      }
    }
    if (out.content.length === 0) out.content = message.role === 'assistant' ? null : '';
  }
  if (mark === undefined) return { message: out };
  // A message-level mark: Venice reads it there on a tool message, and inside
  // the content everywhere else.
  if (out.role === 'tool') return { message: { ...out, cache_control: mark } };
  if (typeof out.content === 'string' && out.content !== '') {
    out.content = [{ type: 'text', text: out.content, cache_control: mark }];
  } else if (Array.isArray(out.content)) {
    const last = out.content.findLastIndex((part) => part?.type === 'text');
    if (last >= 0) {
      out.content = out.content.map((part, i) => (i === last ? { ...part, cache_control: mark } : part));
    }
  }
  return { message: out };
}

/**
 * Venice's request shape for a Claude model, applied to the projected body in
 * place. Returns a skip when the request cannot ride this wire unchanged.
 */
function applyVeniceClaudeParameters(body, candidate) {
  for (const key of Object.keys(body)) {
    if (!VENICE_CLAUDE_MAPPABLE_FIELDS.has(key)) return { skip: 'unmappable_field', offendingField: key };
  }
  if (body.n !== undefined && body.n !== 1) return { skip: 'unmappable_field', offendingField: 'n' };
  delete body.n;
  delete body.user;
  if (body.response_format !== undefined && body.response_format?.type !== 'text') {
    return { skip: 'response_format_unsupported' };
  }
  delete body.response_format;
  if (body.parallel_tool_calls === false) return { skip: 'unmappable_field', offendingField: 'parallel_tool_calls' };
  delete body.parallel_tool_calls;
  if (body.tool_choice !== undefined && body.tool_choice !== null && body.tool_choice !== 'auto') {
    return { skip: 'unmappable_field', offendingField: 'tool_choice' };
  }
  if (Array.isArray(body.tools) && body.tools.some((t) => t?.type !== 'function')) {
    return { skip: 'unmappable_field', offendingField: 'tools' };
  }
  if (!Array.isArray(body.tools) || body.tools.length === 0) {
    delete body.tools;
    delete body.tool_choice;
  }
  if (body.max_completion_tokens !== undefined && body.max_tokens !== undefined) delete body.max_tokens;

  // Venice applies its own default effort when none is sent, so "no
  // reasoning asked for" is stated.
  let effort = body.reasoning_effort;
  delete body.reasoning_effort;
  if (effort === 'minimal') effort = 'low';
  if (effort === 'xhigh' && VENICE_CLAUDE_NO_XHIGH.test(String(body.model ?? ''))) effort = 'high';
  if (effort === undefined || effort === null || effort === 'none') body.reasoning = { enabled: false };
  else if (VENICE_CLAUDE_EFFORTS.has(effort)) body.reasoning_effort = effort;
  else return { skip: 'unmappable_field', offendingField: 'reasoning_effort' };

  const messages = Array.isArray(body.messages) ? body.messages : [];
  // The current Claude models refuse a trailing assistant turn (prefill).
  if (messages[messages.length - 1]?.role === 'assistant') return { skip: 'unmappable_field', offendingField: 'messages' };
  const shaped = [];
  for (const message of messages) {
    const result = veniceClaudeMessage(message);
    if (result.skip) return result;
    shaped.push(result.message);
  }
  body.messages = shaped;

  const maxImages =
    Number.isInteger(candidate.max_images_per_message) && candidate.max_images_per_message >= 0
      ? candidate.max_images_per_message
      : VENICE_CLAUDE_DEFAULT_MAX_IMAGES_PER_MESSAGE;
  const imageSkip = veniceImageSkip(body.messages, maxImages);
  if (imageSkip) return imageSkip;

  body.venice_parameters = { include_venice_system_prompt: false };
  return undefined;
}

function isAbliterationCandidate(candidate) {
  return candidate?.provider === 'abliteration' || candidate?.host === 'api.abliteration.ai';
}

/**
 * Fields of the shared allowlist Abliteration AI refuses outright with 400
 * `unsupported_parameter` on every model (probed 2026-11-23). Skipped with
 * the field named, the Venice posture. Mirror of hp abliterationAdapter.ts
 * ABLITERATION_UNSUPPORTED_FIELDS.
 */
export const ABLITERATION_UNSUPPORTED_FIELDS = new Set(['min_p', 'logit_bias']);

/**
 * Images accepted in ONE REQUEST, counted across every message. The provider
 * takes 12 (probed 2026-12-19; 13 answers 400 `media_count_exceeded`) and
 * Venice, the fallback for the shared ids, 10 in one message; 10 is what both
 * routes serve. Mirror of hp abliterationSeed.ts
 * ABLITERATION_MAX_IMAGES_PER_REQUEST.
 */
export const ABLITERATION_MAX_IMAGES_PER_REQUEST = 10;

/** heic/heif, which the shared gate admits, answer 422 `media_decode_failed`. */
const ABLITERATION_IMAGE_DATA_URI_RE = /^data:image\/(png|jpeg|webp);base64,/;

/**
 * Sampling ranges the provider enforces per model (its `/v1/models`
 * `sampling_limits`, confirmed on the wire 2026-11-23): outside them it
 * answers 400 `invalid_sampling_parameter`. Keyed by the wire model id.
 * Mirror of hp abliterationSeed.ts ABLITERATION_SAMPLING_LIMITS.
 */
export const ABLITERATION_SAMPLING_LIMITS = Object.freeze({
  'abliterated-model': Object.freeze({ temperatureMax: 2, topPMin: 0, topPMinExclusive: true }),
  'abliterated-model-large-flash': Object.freeze({ temperatureMax: 2, topPMin: 0, topPMinExclusive: true }),
  'abliterated-model-large-flash-v2': Object.freeze({ temperatureMax: 2, topPMin: 0, topPMinExclusive: true }),
  'abliterated-model-large-v2': Object.freeze({ temperatureMax: 1, topPMin: 0.01, topPMinExclusive: false }),
  // Probed 2026-12-23: temperature 2.1 and top_p 0 answer 400, on both routes.
  'arlen-1': Object.freeze({ temperatureMax: 2, topPMin: 0, topPMinExclusive: true }),
});

/**
 * The sampling field whose value the model refuses, or undefined. `modelId`
 * is Abliteration AI's own id for the model; it defaults to the wire model,
 * which is that id on the direct route and Venice's id on the hosted one.
 */
export function abliterationSamplingSkip(body, modelId = body?.model) {
  const limits = Object.hasOwn(ABLITERATION_SAMPLING_LIMITS, modelId)
    ? ABLITERATION_SAMPLING_LIMITS[modelId]
    : undefined;
  if (!limits) return undefined;
  const t = body.temperature;
  if (typeof t === 'number' && (t < 0 || t > limits.temperatureMax)) return 'temperature';
  const p = body.top_p;
  if (typeof p === 'number') {
    const belowMin = limits.topPMinExclusive ? p <= limits.topPMin : p < limits.topPMin;
    if (belowMin || p > 1) return 'top_p';
  }
  return undefined;
}

/** Why this request's images cannot ride the wire, as a skip, or undefined. */
export function abliterationImageSkip(messages) {
  if (!Array.isArray(messages)) return undefined;
  let images = 0;
  for (const message of messages) {
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type !== 'image_url') continue;
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof url !== 'string' || !ABLITERATION_IMAGE_DATA_URI_RE.test(url)) {
        return { skip: 'non_text_content', offendingField: 'image_media_type' };
      }
      images += 1;
    }
  }
  if (images > ABLITERATION_MAX_IMAGES_PER_REQUEST) {
    return { skip: 'too_many_images', offendingField: String(ABLITERATION_MAX_IMAGES_PER_REQUEST) };
  }
  return undefined;
}

/**
 * Abliteration AI's request shape, applied to the projected body in place.
 * Returns a skip when the request cannot ride this wire, undefined otherwise.
 * A skip is a refused request for an `abliteration/*` model (no other
 * upstream serves it), with the field named. Mirror of hp
 * abliterationAdapter.ts buildAbliterationBody.
 */
function applyAbliterationParameters(body, candidate, basePayload) {
  if (!isAbliterationCandidate(candidate)) return undefined;
  // The web-search SERVER TOOL is not a function tool: the provider takes
  // search as a top-level `web_search_options` and refuses a request that
  // carries both forms. The caller's intent (the `web` plugin or the server
  // tool) moves there. Stripped BEFORE the rules below, so a request whose
  // only tool was the search one is treated as having no tools.
  const webSearch = abliterationWebSearchRequested(basePayload);
  if (Array.isArray(body.tools)) {
    body.tools = body.tools.filter((t) => !isWebSearchServerTool(t));
    if (body.tools.length === 0) delete body.tools;
  }
  // A `tool_choice` naming the search tool has nothing left to name. The
  // search is on for the turn either way, so the choice is dropped.
  if (webSearch && choosesWebSearchTool(body.tool_choice)) delete body.tool_choice;
  const skip = abliterationRequestRules(body, body.model);
  if (skip) return skip;
  // The caller's `thinking`, in the only shapes the provider takes.
  const thinking = abliterationThinking(basePayload?.thinking);
  if (thinking !== undefined) body.thinking = thinking;
  // An empty object is the provider's default (medium context). The number
  // of searches is the model's decision; each one is billed from the count
  // the response reports (cost.mjs `webSearchRequests`).
  if (webSearch) body.web_search_options = {};
  return undefined;
}

/**
 * A caller's `thinking`, reduced to what Abliteration AI accepts on chat
 * completions, or undefined when nothing should be sent.
 *
 * Probed 2026-11-26 on all three models: the provider takes a boolean, or an
 * object with ONLY `type: "enabled" | "disabled"`, and honours it (`disabled`
 * and `false` reported 0 reasoning tokens on all three; on Large V2 the
 * provider documents that as lowest effort with the trace hidden rather than
 * a true off, which is why that row is not declared reasoning-off; `enabled`
 * is its default). It
 * answers 400 to `budget_tokens`, which Anthropic's own API requires beside
 * `enabled`, and to `type: "adaptive"`. So the caller's intent is forwarded
 * and the members the provider rejects are not: `enabled` with a budget
 * becomes `enabled`; `adaptive`, the model deciding, is the provider's
 * default and sends nothing. Mirror of hp abliterationAdapter.ts.
 */
export function abliterationThinking(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (value.type === 'enabled' || value.type === 'disabled') return { type: value.type };
  return undefined;
}

/**
 * Whether the caller asked for a web search, in either PPQ wire form: the
 * `web` plugin or the web-search server tool. A plugin entry the caller
 * switched off (`enabled: false`, webSearchTransforms.mjs isActiveWebPlugin)
 * asks for nothing: every search here is charged, so one the caller disabled
 * must not run. Mirror of hp abliterationAdapter.ts.
 */
export function abliterationWebSearchRequested(payload) {
  const plugins = payload?.plugins;
  if (Array.isArray(plugins) && plugins.some((p) => p?.id === 'web' && p?.enabled !== false)) return true;
  const tools = payload?.tools;
  return Array.isArray(tools) && tools.some(isWebSearchServerTool);
}

/**
 * A `tool_choice` that names the web-search server tool. A caller's own
 * FUNCTION called `web_search` is not one: routing.mjs renames the choice to
 * `openrouter:web_search` only when it targets the server tool.
 */
function choosesWebSearchTool(choice) {
  if (!choice || typeof choice !== 'object') return false;
  if (isWebSearchServerTool(choice)) return true;
  return choice.type === 'function' && choice.function?.name === 'openrouter:web_search';
}

/**
 * Abliteration AI's request rules, applied to a projected body in place:
 * what its models refuse, and the two shapes they reject that can be
 * expressed another way. Returns a skip when the request cannot be served,
 * undefined otherwise. `modelId` is Abliteration AI's id for the model.
 *
 * Shared by BOTH routes to these models, because they are the same models:
 * Venice does not run its two Abliteration AI models, it passes the request
 * on, and every rejection below comes back through it unchanged (probed
 * through the dev enclave 2026-11-23: `min_p`, temperature 1.5 on Large V2,
 * top_p 0 and a `tool_choice` with no tools each answered an error on the
 * Venice route too). So a field refused on one route is refused on the
 * other, by name, before the request leaves: the caller reads which field to
 * remove instead of an upstream error, and neither upstream is asked a
 * question whose answer is already known.
 */
export function abliterationRequestRules(body, modelId) {
  for (const key of Object.keys(body)) {
    if (ABLITERATION_UNSUPPORTED_FIELDS.has(key)) return { skip: 'unmappable_field', offendingField: key };
  }
  const sampling = abliterationSamplingSkip(body, modelId);
  if (sampling) return { skip: 'unmappable_field', offendingField: sampling };
  const imageSkip = abliterationImageSkip(body.messages);
  if (imageSkip) return imageSkip;
  // "Use max_completion_tokens or max_tokens, not both." (400). Two spellings
  // of one limit; the newer one is kept, OpenAI's own precedence.
  if (body.max_completion_tokens !== undefined && body.max_tokens !== undefined) delete body.max_tokens;
  // "tool_choice requires a non-empty tools array." (400). Without tools,
  // `auto` and `none` select nothing, so dropping the field changes nothing
  // the model sees. A choice that DEMANDS a call (`required`, a named
  // function) cannot be honoured with no tools, and dropping it would answer
  // in prose while reporting success: refused by name. Mirror of hp.
  if (!Array.isArray(body.tools) || body.tools.length === 0) {
    const choice = body.tool_choice;
    if (choice !== undefined && choice !== null && choice !== 'auto' && choice !== 'none') {
      return { skip: 'unmappable_field', offendingField: 'tool_choice' };
    }
    delete body.tools;
    delete body.tool_choice;
    delete body.parallel_tool_calls;
  }
  return undefined;
}

/**
 * Venice's ids for the Abliteration AI models it hosts, with Abliteration
 * AI's own id for each. A request for one of these is subject to
 * abliterationRequestRules on the Venice route as well. Exact ids. Mirror of
 * hp abliterationAdapter.ts VENICE_HOSTED_ABLITERATION_MODELS. Venice lists
 * arlen-1 under the lab's own id, with no `abliteration-` prefix.
 */
export const VENICE_HOSTED_ABLITERATION_MODELS = Object.freeze({
  'abliteration-abliterated-model-large-flash': 'abliterated-model-large-flash',
  'abliteration-abliterated-model-large-flash-v2': 'abliterated-model-large-flash-v2',
  'abliteration-abliterated-model-large-v2': 'abliterated-model-large-v2',
  'arlen-1': 'arlen-1',
});

/**
 * The wire body of a direct chat request: the chat gate, the allowlist
 * projection, then the provider's own shaping (Venice: its system prompt off,
 * image limits, unsupported fields; Vertex: penalties and thinking). Shared by
 * buildDirectRequest (the chat route) and buildMessagesChatBody (the
 * /v1/messages translation, #480), so one set of provider rules holds for
 * both. Returns `{ body }` or `{ skip, offendingField? }`.
 */
export function buildChatDirectBody(payload, candidate) {
  const row = candidateToRow(candidate);
  const elig = evaluateDirectEligibility({ payload, path: '/chat/completions', modelSuffixes: [], row });
  if (!elig.eligible) return { skip: elig.reason || 'ineligible', offendingField: elig.offendingField };
  const body = projectAllowedFields(payload, row);
  if (candidate.provider === VENICE_CLAUDE_PROVIDER) {
    const claudeSkip = applyVeniceClaudeParameters(body, candidate);
    return claudeSkip ?? { body };
  }
  const veniceSkip = applyVeniceParameters(body, candidate, payload);
  if (veniceSkip) return veniceSkip;
  const abliterationSkip = applyAbliterationParameters(body, candidate, payload);
  if (abliterationSkip) return abliterationSkip;
  applyVertexParameters(body, candidate);
  return { body };
}

/**
 * The chat wire body for a payload translated from /v1/messages
 * (chatMessages.mjs, #480), for the providers that speak only the chat wire
 * and whose models have no OpenRouter twin to fall back on: Venice, and
 * Abliteration AI (2026-11-26: until it was added here, every Messages
 * request for an `abliteration/*` model skipped it as
 * `endpoint_not_served_direct` and was served by Venice, 1,632 turns in one
 * day). Each runs the chat path's own gate, projection and shaping, so one
 * set of provider rules holds on both endpoints.
 */
export function buildMessagesChatBody(payload, candidate) {
  if (!isVeniceCandidate(candidate) && !isAbliterationCandidate(candidate)) return { skip: 'endpoint_not_served_direct' };
  return buildChatDirectBody(payload, candidate);
}

/** Providers buildMessagesChatBody serves. */
export const MESSAGES_CHAT_TRANSLATED_PROVIDERS = new Set(['venice', 'abliteration', VENICE_CLAUDE_PROVIDER]);

/**
 * Opaque, stable per-conversation key for Fireworks' `x-session-affinity`
 * header (#286). Fireworks' prompt cache lives inside ONE replica; without a
 * hint the serverless balancer can land successive turns of a conversation on
 * different replicas and every such turn is a full cache miss (measured: ~3-4%
 * of follow-up turns in production, 1-4% in A/B depending on load).
 *
 * The key is sha256(credit_id + the first two messages' role and text, each
 * truncated to 8 KiB), so it is the same for every turn of a conversation (a
 * conversation only ever APPENDS messages) and different for different users
 * of the same prompt. What Fireworks learns from it is a pseudonymous
 * per-credit, per-prefix routing token: it cannot recover the credit id or
 * the text, but it can tell that two requests belong to the same conversation
 * (which the identical prefix in the plaintext body already shows it). It is
 * never logged, settled or traced.
 *
 * Deliberate limits: only text parts of array content are hashed (an
 * image-only first message keys on role alone, which only costs cache
 * stickiness, never correctness), and two same-credit conversations that
 * share the first 8 KiB of their opening messages share a key, which merely
 * routes them to the same replica. Returns undefined when there is nothing
 * to key on.
 */
export function computeSessionAffinity(creditId, messages) {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const h = createHash('sha256');
  h.update(String(creditId || ''));
  for (const m of messages.slice(0, 2)) {
    const c = m?.content;
    const text =
      typeof c === 'string'
        ? c
        : Array.isArray(c)
          ? c.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n')
          : '';
    // Length-prefixed so a text containing NUL cannot impersonate a role or a
    // second message (CodeRabbit on #287); the effect of such a collision is
    // only shared replica routing, but the encoding should still be unambiguous.
    const t = text.slice(0, 8192);
    h.update('\0' + String(m?.role || '') + '\0' + t.length + '\0' + t);
  }
  return h.digest('hex').slice(0, 32);
}

/**
 * The one Foundry resource the enclave may reach. vsock-proxy pins one
 * destination per port, so this is the exact hostname, never a wildcard.
 * Keep in sync with scripts/run-host.sh and boot.sh FOUNDRY_VSOCK_PORT.
 */
export const FOUNDRY_HOST = 'ppq-foundry.services.ai.azure.com';

/**
 * OpenAI first-party (horse-power #1156). Spoken on the Responses API with a
 * Bearer key (bedrock.mjs buildOpenAIResponsesRequest). Keep in sync with
 * scripts/run-host.sh and boot.sh OPENAI_VSOCK_PORT.
 */
export const OPENAI_HOST = 'api.openai.com';

/**
 * Abliteration AI direct (horse-power #1371): OpenAI chat completions with a
 * Bearer key. Keep in sync with scripts/run-host.sh and boot.sh
 * ABLITERATION_VSOCK_PORT.
 */
export const ABLITERATION_HOST = 'api.abliteration.ai';

/**
 * Respan's gateway (horse-power #1462): Anthropic's Messages API with an
 * `x-api-key` (anthropic.mjs buildAnthropicRequest). Keep in sync with
 * scripts/run-host.sh and boot.sh RESPAN_VSOCK_PORT.
 */
export const RESPAN_HOST = 'gateway.respan.ai';

/**
 * Shape one direct-provider request from the caller's OpenAI-style payload:
 * eligibility check, allowed-field projection, provider-specific parameter
 * fixes, and the TLS-tunnel connection options. `affinity` (optional) is the
 * per-conversation key from computeSessionAffinity; it is sent only to
 * Fireworks as `x-session-affinity`. Returns `{ skip, offendingField }` when
 * the request cannot ride this candidate, else the built request spec.
 */
export function buildDirectRequest({ candidate, basePayload, ports, keys, affinity, creditId, safetySecret }) {
  const port = ports?.[candidate.host] ?? ports?.[candidate.provider];
  const key = keys?.[candidate.key_ref];
  // No tunnel or key provisioned for this provider (e.g. before the host is
  // configured) → skip cleanly so the request falls back to OpenRouter.
  if (!port || !key) return { skip: 'no_tunnel_or_key' };

  const shaped = buildChatDirectBody(basePayload, candidate);
  if (shaped.skip) return shaped;
  // hp #1376/#1412: Vertex's per-end-user `safety_identifier` label, from the
  // authenticated credit id. The compat surface takes request labels from
  // `metadata` (every key becomes one) and drops a top-level `labels`.
  // A no-op without the secret.
  if (candidate.provider === 'vertex') {
    const label = computeVertexSafetyLabel(creditId, safetySecret);
    if (label !== null) shaped.body.metadata = { safety_identifier: label };
  }
  const bodyStr = JSON.stringify(shaped.body);
  return {
    provider: candidate.provider,
    orSlug: candidate.or_slug,
    upstreamModel: candidate.upstream_model,
    bodyStr,
    opts: {
      host: '127.0.0.1',
      port,
      servername: candidate.host,
      method: 'POST',
      path: candidate.path,
      headers: {
        host: candidate.host,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(bodyStr),
        authorization: `Bearer ${key}`,
        // Fireworks dialect only: keep every turn of a conversation on the
        // replica that holds its prompt cache (#286). Other direct hosts
        // ignore or reject unknown headers, so the hint is scoped to the
        // providers that document it (Fireworks, and Fireworks on Foundry
        // whose docs recommend the same header).
        ...(FIREWORKS_WIRE_PROVIDERS.has(candidate.provider) && affinity
          ? { 'x-session-affinity': affinity }
          : {}),
      },
    },
  };
}

/**
 * A fetch-shaped function for the PII detector (pii/detector.mjs), reaching it
 * through its vsock tunnel: connect to 127.0.0.1:<port> and validate TLS
 * against the REAL hostname, so the parent forwards bytes it cannot read and
 * cannot redirect them — a misdirected tunnel fails the handshake. The same
 * shape as createAcmeFetch (acmeTransport.mjs), plus the one thing the detector
 * needs and ACME does not: `init.signal` aborts the request, so the detector's
 * timeout actually stops waiting. In production the body arrives here already
 * sealed to the detector's attested key (pii/attestedDetector.mjs), so TLS is
 * the outer layer, not the trust anchor; nothing here logs it either way.
 * `headers.get` and `arrayBuffer` expose the sealed reply's nonce and frames.
 *
 * @param {{tunnels: Record<string, number>}} opts hostname -> loopback port
 */
export function createTunnelFetch({ tunnels }) {
  return function tunnelFetch(url, init = {}) {
    const u = new URL(url);
    const port = tunnels?.[u.hostname];
    if (u.protocol !== 'https:' || !port) return Promise.reject(new Error('no tunnel for this host'));
    if (init.signal?.aborted) return Promise.reject(new Error('aborted'));
    const body = init.body ? Buffer.from(init.body) : null;
    const headers = { ...(init.headers || {}), host: u.hostname };
    if (body) headers['content-length'] = body.length;
    return new Promise((resolve, reject) => {
      const req = https.request(
        { host: '127.0.0.1', port, servername: u.hostname, method: init.method || 'GET', path: u.pathname + u.search, headers },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks);
            const text = raw.toString('utf8');
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode,
              headers: { get: (name) => res.headers[String(name).toLowerCase()] ?? null },
              arrayBuffer: async () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length),
              text: async () => text,
              json: async () => JSON.parse(text),
            });
          });
          res.on('error', reject);
        },
      );
      const onAbort = () => req.destroy(new Error('aborted'));
      init.signal?.addEventListener?.('abort', onAbort, { once: true });
      req.on('close', () => init.signal?.removeEventListener?.('abort', onAbort));
      req.on('error', reject);
      if (body) req.write(body);
      req.end();
    });
  };
}
