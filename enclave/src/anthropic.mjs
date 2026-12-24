/**
 * Anthropic direct upstream — the `api_style: 'anthropic'` adapter.
 *
 * The client speaks OpenAI /chat/completions; api.anthropic.com speaks the
 * Messages API (/v1/messages, x-api-key auth, its own SSE event grammar).
 * This module owns the two-way translation:
 *
 *   request : projected chat body ──toMessagesRequest──▶ /v1/messages JSON
 *   response: Anthropic SSE events ──MessagesToChatSse──▶ chat-chunk SSE
 *
 * Ordering is load-bearing, same as bedrock.mjs: the SHARED eligibility gate
 * + projection (eligibility.mjs — byte-synced with horse-power, do not touch)
 * run FIRST on the chat-shaped body. Only then does this adapter check its
 * own residue: projected fields the Messages API cannot express
 * (ANTHROPIC_MAPPABLE_FIELDS) skip the candidate and fall through to the
 * next one (OpenRouter).
 *
 * After translation the body gets Anthropic `cache_control` marks
 * (addCachePromptMarks — the same function the OpenRouter payload gets),
 * which is what makes first-party prompt caching pay on the direct path.
 *
 * The translated SSE feeds the SAME CostExtractor + rewriter as every other
 * upstream. Anthropic's usage is ADDITIVE (input_tokens excludes both cache
 * buckets) and arrives split across message_start (input + cache counts) and
 * message_delta (final output count) — and cost.mjs's `c.message?.usage`
 * branch deliberately discards message_start numbers — so the translator
 * synthesizes ONE OpenAI-shaped usage frame at message_stop carrying the
 * additive numbers verbatim (keys cost.mjs parses; hp's settle path folds
 * them under the 'additive' convention, cache-write premium included).
 */
import { randomBytes } from 'node:crypto';
import { evaluateDirectEligibility, isEphemeralCacheControl, projectAllowedFields } from './eligibility.mjs';
import { addCachePromptMarks } from './routing.mjs';
import { candidateToRow } from './upstreams.mjs';

// Also the Messages relay's default when a native caller sent no version
// header of its own (server.mjs, #450).
export const ANTHROPIC_VERSION = '2023-06-01';

/**
 * When a chat client omits max_tokens (legal on /chat/completions, required
 * by /v1/messages), cap generation here rather than skipping the candidate.
 * 8192 covers every non-pathological chat turn; a client that wants more
 * simply sends max_tokens and it passes through.
 */
const DEFAULT_MAX_TOKENS = 8192;

/**
 * The projected (already-allowlisted) chat fields this adapter can express on
 * /v1/messages. Anything else in the projected body — response_format, n,
 * seed, sampling penalties, logprobs, logit_bias, min_p, parallel_tool_calls
 * — makes THIS CANDIDATE skip, not the request fail: OpenRouter still serves
 * it. Deliberately local to the adapter, NOT eligibility.mjs.
 */
export const ANTHROPIC_MAPPABLE_FIELDS = new Set([
  'model', // becomes the Messages `model` (catalog row id, e.g. claude-sonnet-4-6)
  'messages',
  'stream', // pass-through (the SSE translation below requires it true)
  'stream_options', // consumed: an OpenAI-ism; usage rides message_start/_delta
  'temperature',
  'top_p',
  'top_k', // natively supported on /v1/messages (unlike the Responses API)
  'max_tokens',
  'max_completion_tokens', // wins over max_tokens, like the other adapters
  'stop', // → stop_sequences
  'tools',
  'tool_choice',
  'parallel_tool_calls', // false → tool_choice.disable_parallel_tool_use
  'service_tier', // row-originated; forwarded only for API-valid values (below)
  'user', // dropped: an OpenAI-side tracking id with no /messages equivalent
  'reasoning_effort', // → thinking { budget_tokens } (see THINKING_BUDGETS)
  // Consumed: a top-level Anthropic-ism some SDK users send on the CHAT
  // dialect. No defined placement here, this adapter applies its own cache
  // marks, and caching affects cost, never answers. Mirror of hp.
  'cache_control',
]);

/**
 * Effort → thinking budget, in tokens.
 *
 * The chat dialects express reasoning as an effort ENUM; /v1/messages wants a
 * token BUDGET, so the mapping is a judgment call — the same kind the frontend
 * already makes for Qwen. Anthropic's floor is 1024; below that, thinking must
 * stay off entirely rather than be silently requested and rejected.
 */
const THINKING_BUDGETS = { low: 1024, medium: 4096, high: 16384 };
const MIN_THINKING_BUDGET = 1024;

/**
 * Models that REJECT `thinking: { type:'enabled', budget_tokens }`. The
 * first-party API 400s with '"thinking.type.enabled" is not supported for this
 * model. Use "thinking.type.adaptive" and "output_config.effort"'.
 *
 * Mirrors horse-power's ADAPTIVE_ONLY_THINKING (services/directProviders/
 * anthropicAdapter.ts), which was live-probed on 2026-08-18 — it was 100% of
 * the schema-fallback traffic on launch day. Without this the enclave would
 * emit the rejected shape for the five most-used Claude ids, 400, and fall back
 * to OpenRouter on every request: the direct path would look wired up while
 * never once being taken.
 *
 * The 4.6 pair still ACCEPTS budget_tokens (deprecated) and pre-4.6 models
 * REQUIRE it, so only ids listed here are rewritten. A new adaptive-only model
 * missing from this set fails loudly and falls back — add its id, never guess
 * by version prefix.
 */
const ADAPTIVE_ONLY_THINKING = new Set([
  'claude-fable-5',
  // Fable 5.1 replaced 5 in hp's popular catalog (horse-power#851); as a
  // 5-family model it is adaptive-only like every entry since 4.7 — added
  // WITH the swap (mirrors hp's set) rather than after a rerun of the
  // launch-day schema-fallback stream that produced this list.
  'claude-fable-5-1',
  // Fable 5.2 was in hp's set and missing here.
  'claude-fable-5-2',
  // Opus 5.5 and Sonnet 5.5 replaced Opus 5 / Sonnet 5 in hp's popular
  // catalog (horse-power#956, #990) and were added to hp's set WITH those
  // swaps; this mirror missed both, so a 5.5 thinking request through the
  // enclave went out in the budget shape — the 400 + OpenRouter fallback
  // described above (inferred from that contract, not re-probed here).
  // Haiku 5.5 replaces Haiku 4.5 the same way (horse-power#1207). All three
  // are 5-family models, adaptive-only like every entry since 4.7.
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-sonnet-5',
]);

/**
 * Claude's reasoning, as the client sees it.
 *
 * From Opus 4.7 on, every adaptive-thinking model streams its thinking blocks
 * EMPTY unless the request asks for `thinking.display: "summarized"`; Opus 4.6,
 * Sonnet 4.6 and older summarize by default. The summary is billed the same
 * whether it is shown or not (the thinking happens either way), so asking for
 * it costs nothing. The translator then relays it the way OpenRouter does for
 * Claude: `delta.reasoning` plus one `reasoning_details` entry. Mirror of hp
 * anthropicChatTranslator.ts.
 */
export const CLAUDE_THINKING_DISPLAY = 'summarized';

/** The `format` OpenRouter gives a Claude thinking block in `reasoning_details` */
export const CLAUDE_REASONING_FORMAT = 'anthropic-claude-v1';

/** Opens every thinking block after the first, so each starts its own paragraph */
export const CLAUDE_REASONING_SEPARATOR = '\n\n';

/**
 * 'summarized' when Claude's reasoning should reach the client, undefined when
 * the caller opted out. The gate admits these opt-outs without forwarding
 * them (the same reading as bedrock.mjs reasoningSummaryFor), so they are
 * honored here: no display is asked for, and the translator relays nothing.
 */
export function claudeThinkingDisplayFor(payload) {
  if (payload?.reasoning?.exclude === true || payload?.include_reasoning === false) return undefined;
  return CLAUDE_THINKING_DISPLAY;
}

/** The chat delta one piece of Claude's reasoning travels in */
export function claudeReasoningDelta(text, index = 0) {
  return {
    reasoning: text,
    reasoning_details: [{ type: 'reasoning.text', text, format: CLAUDE_REASONING_FORMAT, index }],
  };
}

/**
 * Map a thinking budget onto the effort dial that replaced it. Tiers are
 * judgment, not a published equivalence — the intent preserved is ordinal
 * ("a small budget asked for cheap thinking"). Kept identical to hp's
 * effortForBudget so both surfaces spend the same way.
 */
export function effortForBudget(budget) {
  if (budget <= 2048) return 'low';
  if (budget <= 8192) return 'medium';
  if (budget <= 32768) return 'high';
  return 'xhigh';
}

/**
 * Tokens reserved for the visible answer. `budget_tokens` must be strictly less
 * than `max_tokens` — the budget is carved OUT of it — so without headroom a
 * request could spend its whole allowance thinking and stream back nothing.
 */
const ANSWER_HEADROOM_TOKENS = 2048;

// The Messages API's accepted service_tier values. The projected value comes
// from OUR catalog row (projectAllowedFields injects row.serviceTier — never
// client input), but catalog tiers are provider-specific ('priority' is a
// Fireworks value), so anything outside this set skips the candidate rather
// than 400ing upstream or silently dropping a tier the row's rates assume.
const ANTHROPIC_SERVICE_TIERS = new Set(['auto', 'standard_only']);

const skip = (reason, offendingField) =>
  offendingField ? { skip: reason, offendingField } : { skip: reason };

// Data-URI image parts this adapter can express as native Anthropic blocks.
// Narrower than the shared gate's set on purpose: the first-party API rejects
// heic/heif and caps images at 5MB DECODED. An image between the gate's limit
// and Anthropic's SKIPS the candidate (OpenRouter serves it) rather than
// 400ing upstream. Mirror of hp's anthropicChatTranslator.ts.
const ANTHROPIC_IMAGE_DATA_URI_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/;
const MAX_ANTHROPIC_IMAGE_DECODED_BYTES = 5 * 1024 * 1024;

/**
 * Canonical base64 (twin of eligibility.mjs) — belt behind the gate's check.
 * Arithmetic, not a quartet-grouped regex: V8 stack-overflows those on
 * multi-megabyte payloads.
 */
const BASE64_ALPHABET_RE = /^[A-Za-z0-9+/]*$/;
function isCanonicalBase64(data) {
  if (data === '' || data.length % 4 !== 0) return false;
  const padIdx = data.indexOf('=');
  const pad = padIdx === -1 ? '' : data.slice(padIdx);
  if (pad !== '' && pad !== '=' && pad !== '==') return false;
  return BASE64_ALPHABET_RE.test(padIdx === -1 ? data : data.slice(0, padIdx));
}

/** base64 chars → decoded bytes, padding-aware (twin of eligibility.mjs). */
function base64DecodedBytes(data) {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return (data.length * 3) / 4 - padding;
}

/**
 * Reasoning/thinking content-PART types an agentic client (opencode via the AI
 * SDK) replays on assistant turns. DROPPED here, never forwarded — the same
 * posture as the `reasoning_content` field, and Anthropic's multi-turn norm
 * omits prior thinking (it replays only as signed blocks). The gate's
 * eligibility.mjs twin (REASONING_PART_TYPES) admits these on assistant turns
 * so they reach here to be dropped rather than bailing `non_text_content`.
 */
const REASONING_PART_TYPES = new Set([
  'reasoning',
  'thinking',
  'redacted_thinking',
  'redacted_reasoning',
]);

/** Chat message content (string | text/image-part array) → Anthropic blocks, or null on uncleared shapes. */
function contentToBlocks(content) {
  if (typeof content === 'string') {
    return content === '' ? [] : [{ type: 'text', text: content }];
  }
  if (Array.isArray(content)) {
    const blocks = [];
    for (const part of content) {
      if (part?.type === 'text' && typeof part.text === 'string') {
        if (part.text !== '') {
          const block = { type: 'text', text: part.text };
          // A caller-managed PART-level breakpoint (pi's anthropic cache
          // format, OpenRouter-style clients) rides its translated block.
          // Rebuilding the block without it was hp #1116's second bug: the
          // caller's breakpoints vanished and the heuristic ran instead.
          // Documented ephemeral shape only, never on whitespace (#674).
          // Mirror of hp.
          if (
            part.cache_control !== undefined &&
            isEphemeralCacheControl(part.cache_control) &&
            part.text.trim() !== ''
          ) {
            block.cache_control = part.cache_control;
          }
          blocks.push(block);
        }
        continue;
      }
      if (part?.type === 'image_url' && typeof part?.image_url?.url === 'string') {
        const match = ANTHROPIC_IMAGE_DATA_URI_RE.exec(part.image_url.url);
        if (match === null) return null;
        const [, mediaType, data] = match;
        if (!isCanonicalBase64(data)) return null;
        if (base64DecodedBytes(data) > MAX_ANTHROPIC_IMAGE_DECODED_BYTES) return null;
        blocks.push({ type: 'image', source: { type: 'base64', media_type: mediaType, data } });
        continue;
      }
      // Prior-turn thinking replayed as a reasoning content part: DROP it (see
      // REASONING_PART_TYPES). The gate admitted it on assistant turns; here it
      // simply contributes no block, exactly like the reasoning_content field.
      if (part !== null && typeof part === 'object' && REASONING_PART_TYPES.has(part.type)) {
        continue;
      }
      // Anything else is a shape we did not clear — refuse the candidate.
      return null;
    }
    return blocks;
  }
  if (content === null || content === undefined) return [];
  return null;
}

/**
 * Projected chat-completions body → /v1/messages request body, or a skip
 * reason. Returns { body } | { skip, offendingField? }.
 *
 * `opts.thinkingDisplay` comes from claudeThinkingDisplayFor (the opt-outs
 * live on the raw payload, which the projection no longer carries).
 */
export function toMessagesRequest(projected, { thinkingDisplay } = {}) {
  for (const key of Object.keys(projected)) {
    if (!ANTHROPIC_MAPPABLE_FIELDS.has(key)) {
      return skip('anthropic_unmappable_field', key);
    }
  }
  // The adapter only speaks streaming SSE; a non-streaming chat response
  // shape is a different translation this candidate does not offer.
  // DELIBERATE DIVERGENCE from hp (Anthropic Coverage build): hp translates
  // non-streaming requests whole-response; the enclave keeps skipping them.
  // Its response plumbing feeds anthropic bodies through the SSE translator
  // unconditionally (server.mjs) and its traffic is UI, which always streams
  // — port the whole-response path only if the skip ever shows volume.
  if (projected.stream !== true) return skip('anthropic_stream_only');

  const source = Array.isArray(projected.messages) ? projected.messages : [];
  const system = [];
  const turns = []; // {role: 'user'|'assistant', content: block[]}

  let inLeadingSystem = true;
  for (const message of source) {
    const role = message?.role;
    if (role === 'system' || role === 'developer') {
      // The Messages API takes `system` as a top-level block array with no
      // position in the turn list. Only LEADING system messages translate
      // faithfully; one mid-conversation would silently move — refuse instead.
      if (!inLeadingSystem) return skip('anthropic_unmappable_field', 'messages.system');
      const blocks = contentToBlocks(message.content);
      if (blocks === null) return skip('anthropic_unmappable_field', 'messages.content');
      // A caller-managed breakpoint on a system/developer message rides its
      // last translated block — the largest stable prefix. Mirror of hp.
      if (message.cache_control !== undefined && blocks.length > 0) {
        blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: message.cache_control };
      }
      system.push(...blocks);
      continue;
    }
    inLeadingSystem = false;

    if (role === 'user' || role === 'assistant') {
      // `reasoning_content` — allowlisted per-message for Fireworks reasoning
      // replay — is DELIBERATELY dropped here (as in hp's port of this
      // translator): Anthropic replays thinking as SIGNED blocks, so a block
      // fabricated from replayed text would be rejected, and the API's
      // multi-turn norm is to omit prior thinking entirely. Skipping instead
      // would divert exactly the agentic multi-turn traffic this path exists
      // to serve. Dropped, not silent: this comment is the contract.
      const blocks = contentToBlocks(message.content);
      if (blocks === null) return skip('anthropic_unmappable_field', 'messages.content');
      if (role === 'assistant' && Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (call?.type !== 'function' || typeof call?.function?.name !== 'string') {
            return skip('anthropic_unmappable_field', 'messages.tool_calls');
          }
          // tool_use.input is a parsed OBJECT on /v1/messages, not an
          // arguments string; unparsable arguments refuse the candidate.
          let input = {};
          const args = call.function.arguments;
          // Only the spec shape translates: arguments is a JSON STRING (or
          // absent/empty — a no-arg call). A defined non-string (a client
          // replaying a parsed object, a literal null) would silently ship
          // input:{} and drop the real arguments from the conversation —
          // skip instead and let OpenRouter serve the shape as it always has.
          if (args !== undefined && typeof args !== 'string') {
            return skip('anthropic_unmappable_field', 'messages.tool_calls');
          }
          if (typeof args === 'string' && args.trim() !== '') {
            try {
              input = JSON.parse(args);
            } catch {
              return skip('anthropic_unmappable_field', 'messages.tool_calls');
            }
            // The Messages API requires tool_use.input to be an OBJECT, and
            // JSON.parse happily returns null/arrays/scalars ("null", "[1,2]",
            // "42"). Shipping those draws a 400 for a client-shape problem —
            // skip the candidate before contacting the provider.
            if (input === null || typeof input !== 'object' || Array.isArray(input)) {
              return skip('anthropic_unmappable_field', 'messages.tool_calls');
            }
          }
          blocks.push({
            type: 'tool_use',
            id: String(call.id ?? ''),
            name: call.function.name,
            input,
          });
        }
      }
      // A caller-managed cache breakpoint (message-level; opencode ≥1.18)
      // lands on the message's LAST translated block; addCachePromptMarks
      // then no-ops on the caller-managed marks. An all-empty message has no
      // block to carry it (#674: a mark on an empty block is a hard 400).
      // Eligibility validated the shape. Mirror of hp's translator.
      if (message.cache_control !== undefined && blocks.length > 0) {
        blocks[blocks.length - 1] = { ...blocks[blocks.length - 1], cache_control: message.cache_control };
      }
      turns.push({ role, content: blocks });
      continue;
    }

    if (role === 'tool') {
      // Chat tool results are standalone messages; /v1/messages carries them
      // as tool_result blocks inside a USER turn.
      const blocks = contentToBlocks(message.content);
      if (blocks === null) return skip('anthropic_unmappable_field', 'messages.content');
      // A part-level mark inside a tool result hoists onto the tool_result
      // block — the documented host; the nested blocks never carry one.
      let partMark = undefined;
      for (const block of blocks) {
        if (block.cache_control !== undefined) {
          partMark = block.cache_control;
          delete block.cache_control;
        }
      }
      const toolResult = {
        type: 'tool_result',
        tool_use_id: String(message.tool_call_id ?? ''),
        content: blocks.length > 0 ? blocks : [{ type: 'text', text: '' }],
      };
      // Same caller-managed breakpoint carry as the user/assistant turns. A
      // message-level mark wins over a part-level one. Mirror of hp.
      if (message.cache_control !== undefined) {
        toolResult.cache_control = message.cache_control;
      } else if (partMark !== undefined) {
        toolResult.cache_control = partMark;
      }
      turns.push({
        role: 'user',
        content: [toolResult],
      });
      continue;
    }

    return skip('anthropic_unmappable_field', 'messages.role');
  }

  // The Messages API requires strict user/assistant alternation starting with
  // a user turn: merge consecutive same-role entries (parallel tool results,
  // a user message directly after tool results) into one message.
  const messages = [];
  for (const turn of turns) {
    if (turn.content.length === 0) continue; // an all-empty turn carries nothing
    const last = messages[messages.length - 1];
    if (last && last.role === turn.role) last.content.push(...turn.content);
    else messages.push({ role: turn.role, content: [...turn.content] });
  }
  if (messages.length === 0 || messages[0].role !== 'user') {
    return skip('anthropic_unmappable_field', 'messages');
  }

  const body = {
    model: projected.model,
    messages,
    // REQUIRED by the Messages API — chat clients may legally omit it.
    max_tokens:
      typeof (projected.max_completion_tokens ?? projected.max_tokens) === 'number'
        ? (projected.max_completion_tokens ?? projected.max_tokens)
        : DEFAULT_MAX_TOKENS,
    stream: true,
  };
  if (system.length > 0) body.system = system;

  // Extended thinking. Unlike every other field here this is not a rename: the
  // budget is carved OUT of max_tokens, and Anthropic rejects the sampling
  // knobs while thinking is on (temperature must be 1; top_p/top_k unsupported).
  // So enabling it has to reason about the whole request, which is exactly why
  // this lives here and not in the frontend, where the upstream isn't known yet.
  const effortKey = String(projected.reasoning_effort ?? '').toLowerCase();
  // OpenAI's 'minimal' has no Anthropic equivalent; treat it as the floor.
  // Own-property lookup only: a plain-object index also resolves inherited
  // Object.prototype members, so `reasoning_effort: "constructor"` would
  // return a truthy function, poison the max_tokens arithmetic to NaN
  // (serialized as null), and 400 upstream for plain bad client input.
  const budgetKey = effortKey === 'minimal' ? 'low' : effortKey;
  const requestedBudget = Object.prototype.hasOwnProperty.call(THINKING_BUDGETS, budgetKey)
    ? THINKING_BUDGETS[budgetKey]
    : undefined;
  let thinkingBudget = 0;
  if (requestedBudget) {
    // Respect a client-supplied max_tokens by clamping the budget into it. When
    // the client omitted max_tokens we picked DEFAULT_MAX_TOKENS ourselves, so
    // raising it to fit the requested budget is fair game rather than an
    // override of anyone's intent.
    const clientSetMaxTokens =
      typeof (projected.max_completion_tokens ?? projected.max_tokens) === 'number';
    if (clientSetMaxTokens) {
      thinkingBudget = Math.min(requestedBudget, body.max_tokens - ANSWER_HEADROOM_TOKENS);
    } else {
      thinkingBudget = requestedBudget;
      body.max_tokens = Math.max(body.max_tokens, thinkingBudget + ANSWER_HEADROOM_TOKENS);
    }
    // Too little room to think meaningfully → leave thinking off and answer
    // normally. Sending a sub-floor budget would just 400.
    if (thinkingBudget < MIN_THINKING_BUDGET) thinkingBudget = 0;
  }

  if (thinkingBudget > 0) {
    if (ADAPTIVE_ONLY_THINKING.has(anthropicModelKey(body.model))) {
      // These reject an explicit budget; express the same intent as effort.
      // They also stream empty thinking unless a display is asked for
      // (CLAUDE_THINKING_DISPLAY). The budget form below needs none: the
      // models that take it summarize by default.
      body.thinking = thinkingDisplay ? { type: 'adaptive', display: thinkingDisplay } : { type: 'adaptive' };
      body.output_config = {
        ...(body.output_config ?? {}),
        effort: effortForBudget(thinkingBudget),
      };
    } else {
      body.thinking = { type: 'enabled', budget_tokens: thinkingBudget };
    }
  } else if (!rejectsSamplingParams(body.model)) {
    // Sampling knobs are only valid when thinking is OFF, and only on a model
    // that still takes them (rejectsSamplingParams).
    if (typeof projected.temperature === 'number') body.temperature = projected.temperature;
    if (typeof projected.top_p === 'number') body.top_p = projected.top_p;
    if (typeof projected.top_k === 'number') body.top_k = projected.top_k;
  }
  if (projected.stop !== undefined) {
    const stops = typeof projected.stop === 'string' ? [projected.stop] : projected.stop;
    if (!Array.isArray(stops) || stops.some((s) => typeof s !== 'string')) {
      return skip('anthropic_unmappable_field', 'stop');
    }
    if (stops.length > 0) body.stop_sequences = stops;
  }
  if (projected.service_tier !== undefined) {
    if (!ANTHROPIC_SERVICE_TIERS.has(projected.service_tier)) {
      return skip('anthropic_unmappable_field', 'service_tier');
    }
    body.service_tier = projected.service_tier;
  }

  // tools/tool_choice. `tool_choice: 'none'` has no /messages equivalent —
  // omitting the tools entirely expresses the same thing.
  if (Array.isArray(projected.tools) && projected.tools.length > 0 && projected.tool_choice !== 'none') {
    const tools = [];
    for (const tool of projected.tools) {
      if (tool?.type !== 'function' || typeof tool?.function?.name !== 'string') {
        return skip('anthropic_unmappable_field', 'tools');
      }
      const spec = {
        name: tool.function.name,
        input_schema: tool.function.parameters ?? { type: 'object' },
      };
      if (typeof tool.function.description === 'string' && tool.function.description !== '') {
        spec.description = tool.function.description;
      }
      tools.push(spec);
    }
    body.tools = tools;

    const choice = projected.tool_choice;
    if (choice === undefined || choice === 'auto') {
      body.tool_choice = { type: 'auto' };
    } else if (choice === 'required') {
      body.tool_choice = { type: 'any' };
    } else if (choice?.type === 'function' && typeof choice?.function?.name === 'string') {
      body.tool_choice = { type: 'tool', name: choice.function.name };
    } else {
      return skip('anthropic_unmappable_field', 'tool_choice');
    }
    // `parallel_tool_calls: false` → the /messages equivalent, merged into
    // whatever choice shape was produced. `true` is the API default —
    // consumed. A non-boolean is a shape we did not clear. Mirror of hp.
    if (projected.parallel_tool_calls !== undefined) {
      if (typeof projected.parallel_tool_calls !== 'boolean') {
        return skip('anthropic_unmappable_field', 'parallel_tool_calls');
      }
      if (projected.parallel_tool_calls === false) {
        body.tool_choice = { ...body.tool_choice, disable_parallel_tool_use: true };
      }
    }
  }

  // First-party prompt caching: same marks the OpenRouter payload gets
  // (messages[0] + last two user turns + the tail of any role; #674
  // empty-text guard; no-op if marks already exist). Applied to the
  // TRANSLATED blocks, where a caller's part-level marks now survive
  // contentToBlocks (hp #1116).
  // Anthropic hard-caps cache_control at 4 blocks per request; clients that
  // manage their own breakpoints can mark more than 4 chat messages
  // (opencode — 311 schema 400s/day on sonnet-5 before the cap). Keep
  // system-block marks first, then the LAST turn marks. Mirror of hp.
  const MAX_CACHE_MARKS = 4;
  const systemMarked = system.filter((b) => b.cache_control !== undefined);
  const turnMarked = [];
  for (const turn of body.messages) {
    for (const block of turn.content) {
      if (block.cache_control !== undefined) turnMarked.push(block);
    }
  }
  if (systemMarked.length + turnMarked.length > MAX_CACHE_MARKS) {
    const keepSystem = new Set(systemMarked.slice(0, MAX_CACHE_MARKS));
    // `arr.slice(-0)` is `slice(0)` — the WHOLE array, not none. So once 4+
    // system marks fill the budget the negated expression would re-admit
    // EVERY turn mark and ship >4, drawing the exact Anthropic 400 this cap
    // exists to prevent. Guard the tail count to zero explicitly. Mirror of hp.
    const keepTurnCount = Math.max(0, MAX_CACHE_MARKS - keepSystem.size);
    const keepTurns = new Set(keepTurnCount > 0 ? turnMarked.slice(-keepTurnCount) : []);
    for (const block of [...systemMarked, ...turnMarked]) {
      if (!keepSystem.has(block) && !keepTurns.has(block)) delete block.cache_control;
    }
  }

  // addCachePromptMarks' caller-managed no-op only inspects MESSAGES; a
  // caller who marked only the system prompt owns the budget too. Mirror of hp.
  if (systemMarked.length === 0) {
    addCachePromptMarks(body.messages);
  }

  return { body };
}

/**
 * Anthropic's own id for a wire model. Respan's rows name the upstream in the
 * id (`anthropic/claude-opus-5-5`, upstreamBinding.mjs); the per-model rules
 * here are keyed by Anthropic's undated id, so the prefix and a snapshot date
 * are dropped before a lookup.
 */
export function anthropicModelKey(model) {
  if (typeof model !== 'string') return model;
  const bare = model.startsWith('anthropic/') ? model.slice('anthropic/'.length) : model;
  // A dated snapshot (`claude-opus-5-5-20260921`) is the same model.
  return bare.replace(/-\d{8}$/, '');
}

/**
 * Models that answer 400 to `temperature`, `top_p` and `top_k`
 * ("`temperature` is deprecated for this model"). Probed on
 * api.anthropic.com on 2026-12-04, one model at a time: every model in
 * ADAPTIVE_ONLY_THINKING rejects all three (`temperature: 1` alone is taken),
 * and Opus 4.6, Sonnet 4.6, Opus 4.5 and Haiku 4.5 take them. The two lists
 * are the same generation boundary, so one set serves both.
 *
 * The knobs are DROPPED for these models, not a reason to skip: the upstream
 * no longer has them, so there is nothing to honour, and OpenRouter (where a
 * 400 on both direct candidates sent the request) drops them too. Mirror of
 * hp anthropicChatTranslator.ts.
 */
export function rejectsSamplingParams(model) {
  return ADAPTIVE_ONLY_THINKING.has(anthropicModelKey(model));
}

const SAMPLING_PARAMS = ['temperature', 'top_p', 'top_k'];

/** True when a Messages body for this model carries a sampling knob it rejects. */
export function hasRejectedSamplingParams(body) {
  return rejectsSamplingParams(body?.model) && SAMPLING_PARAMS.some((k) => body[k] !== undefined);
}

/** Removes them, in place. Returns the body it was given. */
export function dropRejectedSamplingParams(body) {
  if (rejectsSamplingParams(body?.model)) {
    for (const key of SAMPLING_PARAMS) delete body[key];
  }
  return body;
}

/**
 * Fields a provider on the Messages wire takes beyond Anthropic's own, set by
 * the enclave and never by the caller (the projection has already dropped
 * anything the caller sent under these names). Respan: `disable_log`, its
 * per-request switch for storing the request and the answer (probed
 * 2026-12-03, horse-power #1462). Returns the body it was given.
 */
export function applyAnthropicWireParameters(body, provider) {
  if (provider === 'respan') body.disable_log = true;
  return body;
}

/** The beta that enables `thinking.block_binding`. */
export const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01';

// `block_binding` is refused under any other `thinking.type`, and without one
// on some models (probed 2026-12-24).
const BLOCK_BINDING_THINKING_TYPES = new Set(['adaptive', 'enabled']);

function replaysThinking(messages) {
  return (
    Array.isArray(messages) &&
    messages.some(
      (m) =>
        m?.role === 'assistant' &&
        Array.isArray(m.content) &&
        m.content.some((b) => b?.type === 'thinking' || b?.type === 'redacted_thinking'),
    )
  );
}

/**
 * Anthropic's own API answers 400 to a replayed thinking block it did not
 * produce for this exact conversation, which is every block a turn served by
 * another upstream left in the history (horse-power #1746). `drop_block` has
 * it leave the block out and answer. Set for the `anthropic` provider only
 * (Respan serves such a history as is), only when the history replays
 * thinking, and never over a caller's own `block_binding`. The prompt cache
 * is unaffected by the field. The chat path needs none of this: its
 * translation never replays thinking to this provider. Returns the body to
 * send (a copy when changed) and whether THINKING_BINDING_BETA must ride
 * with it.
 */
export function withThinkingBlockDrop(body, provider) {
  const thinking = body?.thinking;
  if (
    provider !== 'anthropic' ||
    thinking === null ||
    typeof thinking !== 'object' ||
    Array.isArray(thinking) ||
    !BLOCK_BINDING_THINKING_TYPES.has(thinking.type) ||
    thinking.block_binding !== undefined ||
    !replaysThinking(body.messages)
  ) {
    return { body, beta: false };
  }
  return {
    body: { ...body, thinking: { ...thinking, block_binding: { prefix_mismatch_behavior: 'drop_block' } } },
    beta: true,
  };
}

/** An `anthropic-beta` header value with `beta` added, once. */
export function addAnthropicBeta(headerValue, beta) {
  const current = typeof headerValue === 'string' ? headerValue.split(',').map((v) => v.trim()).filter(Boolean) : [];
  return current.includes(beta) ? current.join(',') : [...current, beta].join(',');
}

/**
 * Build the outbound /v1/messages request for an anthropic candidate, or a
 * skip reason — the anthropic twin of buildDirectRequest/buildBedrockRequest.
 *
 * @param ports host -> local vsock tunnel port (the enclave's registry)
 * @param keys  key_ref -> provisioned API key
 */
export function buildAnthropicRequest({ candidate, basePayload, ports, keys }) {
  const port = ports?.[candidate.host];
  const key = keys?.[candidate.key_ref];
  if (!port || !key) return skip('no_tunnel_or_key');

  const row = candidateToRow(candidate);
  const elig = evaluateDirectEligibility({
    payload: basePayload,
    path: '/chat/completions',
    modelSuffixes: [],
    row,
  });
  if (!elig.eligible) {
    return skip(elig.reason || 'ineligible', elig.offendingField);
  }

  const projected = projectAllowedFields(basePayload, row);
  const thinkingDisplay = claudeThinkingDisplayFor(basePayload);
  const translated = toMessagesRequest(projected, { thinkingDisplay });
  if (translated.skip) return translated;

  const bodyStr = JSON.stringify(applyAnthropicWireParameters(translated.body, candidate.provider));
  // No anthropic-beta header: per Anthropic's context-windows doc, 1M
  // context is the DEFAULT on every model that has it ("you don't need a
  // beta header") and the old context-1m-2025-08-07 beta is retired.
  const headers = {
    host: candidate.host,
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'content-length': Buffer.byteLength(bodyStr),
    // Anthropic auth is x-api-key + a pinned API version — never Bearer.
    'x-api-key': key,
    'anthropic-version': ANTHROPIC_VERSION,
  };

  return {
    provider: candidate.provider,
    orSlug: candidate.or_slug,
    upstreamModel: candidate.upstream_model,
    apiStyle: 'anthropic',
    // Whether the response translator relays Claude's thinking (the caller
    // did not opt out); read by server.mjs when it builds MessagesToChatSse.
    relayThinking: thinkingDisplay !== undefined,
    bodyStr,
    opts: {
      host: '127.0.0.1',
      port,
      servername: candidate.host,
      method: 'POST',
      path: candidate.path,
      headers,
    },
  };
}

const STOP_REASON_MAP = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  max_tokens: 'length',
  tool_use: 'tool_calls',
};

/**
 * Anthropic Messages SSE → chat-completions SSE.
 *
 * feed(chunk) returns the chat-chunk bytes safe to forward now; finish()
 * returns the trailing bytes. Error events / malformed frames / truncation
 * before message_stop become a terminal OpenRouter-style `data: {"error": …}`
 * frame — after which the transform goes silent. If the stream dies before
 * message_stop, the extractor reports zero tokens and hp bills $0 (the
 * existing zero-usage posture).
 *
 * Event grammar (Anthropic Messages streaming): message_start (model + the
 * ONLY complete input/cache usage) → content_block_start/delta/stop
 * (text_delta / input_json_delta / thinking_delta) → message_delta
 * (stop_reason + cumulative output_tokens) → message_stop. `ping` may appear
 * anywhere.
 *
 * `relayThinking`: thinking_delta text becomes `delta.reasoning` (+ one
 * `reasoning_details` entry), OpenRouter's shape for Claude. Off when the
 * caller opted out of reasoning (claudeThinkingDisplayFor); signature_delta
 * is never relayed — a chat client cannot replay a signed block.
 */
export class MessagesToChatSse {
  constructor({ upstreamModel, relayThinking = false }) {
    this.model = upstreamModel;
    this.relayThinking = relayThinking === true;
    // Thinking blocks seen so far, and whether one has already put text out:
    // a later block opens with CLAUDE_REASONING_SEPARATOR so it starts its own
    // paragraph instead of running on from the last sentence.
    this.thinkingBlocks = 0;
    this.reasoningEmitted = false;
    this.separatorDue = false;
    this.reasoningTail = '';
    // message_start's echo (possibly dated): the served-model tripwire's
    // input via the usage frame, and the ONE served_model the receipt is
    // signed with and the settle reports, since the chat frames below carry
    // our configured id. The Messages protocol names the model on
    // message_start only; should a later event ever carry one that differs,
    // it is kept apart as terminalModel and the settle records the
    // disagreement (see ResponsesToChatSse).
    this.wireModel = null;
    this.terminalModel = null;
    this.id = `chatcmpl-${randomBytes(8).toString('hex')}`;
    this.created = Math.floor(Date.now() / 1000);
    this.buffer = '';
    this.eventData = [];
    this.toolIndexByBlock = new Map();
    this.toolCount = 0;
    this.usage = { input_tokens: 0, output_tokens: 0 };
    this.finishReason = null;
    this.completed = false;
    this.doneEmitted = false;
    this.fatal = false;
    this.decoder = new TextDecoder();
  }

  _chunk(delta, finishReason = null) {
    return (
      'data: ' +
      JSON.stringify({
        id: this.id,
        object: 'chat.completion.chunk',
        created: this.created,
        model: this.model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      }) +
      '\n\n'
    );
  }

  _error(message) {
    this.fatal = true;
    return 'data: ' + JSON.stringify({ error: { message, code: 502 } }) + '\n\n';
  }

  /** True once an error frame went out instead of a completion (#459; see ResponsesToChatSse). */
  get failed() {
    return this.fatal;
  }

  feed(chunk) {
    if (this.fatal || this.doneEmitted) return Buffer.alloc(0);
    this.buffer += this.decoder.decode(chunk, { stream: true });
    let out = '';
    let idx;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(idx + 1);
      if (line === '') {
        if (this.eventData.length > 0) {
          out += this._dispatch(this.eventData.join('\n'));
          this.eventData = [];
        }
        if (this.fatal || this.doneEmitted) break;
        continue;
      }
      if (line.startsWith('data:')) {
        this.eventData.push(line.slice(5).trimStart());
      }
      // event:/id: lines carry no payload we need — .type is in the data.
    }
    return Buffer.from(out, 'utf8');
  }

  _dispatch(data) {
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return this._error('anthropic stream frame was not JSON');
    }

    switch (event?.type) {
      case 'message_start': {
        const message = event.message ?? {};
        if (typeof message.model === 'string') this.wireModel = message.model;
        // The ONLY event carrying complete input-side usage. Additive
        // convention: input_tokens EXCLUDES both cache buckets. cost.mjs's
        // c.message?.usage branch would discard these — hence the synthesized
        // frame at message_stop below.
        const usage = message.usage ?? {};
        this.usage = {
          input_tokens: Number(usage.input_tokens ?? 0),
          output_tokens: Number(usage.output_tokens ?? 0),
          ...(usage.cache_read_input_tokens !== undefined
            ? { cache_read_input_tokens: Number(usage.cache_read_input_tokens) }
            : {}),
          ...(usage.cache_creation_input_tokens !== undefined
            ? { cache_creation_input_tokens: Number(usage.cache_creation_input_tokens) }
            : {}),
          // The write split by lifetime, where the upstream reports it.
          ...(Number.isFinite(usage.cache_creation?.ephemeral_1h_input_tokens)
            ? {
                cache_creation: {
                  ephemeral_5m_input_tokens: Number(usage.cache_creation.ephemeral_5m_input_tokens) || 0,
                  ephemeral_1h_input_tokens: usage.cache_creation.ephemeral_1h_input_tokens,
                },
              }
            : {}),
        };
        return this._chunk({ role: 'assistant', content: '' });
      }

      case 'content_block_start': {
        const block = event.content_block;
        if (block?.type === 'thinking') {
          this.thinkingBlocks += 1;
          if (this.reasoningEmitted) this.separatorDue = true;
          return '';
        }
        if (block?.type !== 'tool_use') return '';
        const index = this.toolCount++;
        this.toolIndexByBlock.set(event.index, index);
        return this._chunk({
          tool_calls: [
            {
              index,
              id: String(block.id ?? ''),
              type: 'function',
              function: { name: block.name ?? '', arguments: '' },
            },
          ],
        });
      }

      case 'content_block_delta': {
        const delta = event.delta;
        if (delta?.type === 'text_delta') {
          return typeof delta.text === 'string' && delta.text !== ''
            ? this._chunk({ content: delta.text })
            : '';
        }
        if (delta?.type === 'input_json_delta') {
          const index = this.toolIndexByBlock.get(event.index);
          if (index === undefined || typeof delta.partial_json !== 'string') return '';
          return this._chunk({
            tool_calls: [{ index, function: { arguments: delta.partial_json } }],
          });
        }
        if (delta?.type === 'thinking_delta') {
          // Empty under `display: "omitted"` (the 4.7+ default when no
          // display was asked for): nothing to relay.
          if (!this.relayThinking || typeof delta.thinking !== 'string' || delta.thinking === '') return '';
          let text = delta.thinking;
          if (this.separatorDue) {
            // Unless the last block already ended on a blank line
            if (!this.reasoningTail.endsWith(CLAUDE_REASONING_SEPARATOR)) text = CLAUDE_REASONING_SEPARATOR + text;
            this.separatorDue = false;
          }
          this.reasoningEmitted = true;
          this.reasoningTail = (this.reasoningTail + text).slice(-2);
          return this._chunk(claudeReasoningDelta(text, Math.max(0, this.thinkingBlocks - 1)));
        }
        return ''; // signature_delta — a chat client cannot replay a signed block
      }

      case 'message_delta': {
        if (typeof event.message?.model === 'string') this.terminalModel = event.message.model;
        if (typeof event.delta?.stop_reason === 'string') {
          // Own-property guard for the same reason as THINKING_BUDGETS: an
          // unrecognized (or pathological) stop_reason must map to 'stop',
          // never to an inherited Object.prototype member that JSON.stringify
          // would then silently drop from the finish chunk.
          this.finishReason = Object.prototype.hasOwnProperty.call(STOP_REASON_MAP, event.delta.stop_reason)
            ? STOP_REASON_MAP[event.delta.stop_reason]
            : 'stop';
        }
        // Cumulative for the turn — last write wins, matching the API.
        if (typeof event.usage?.output_tokens === 'number') {
          this.usage.output_tokens = event.usage.output_tokens;
        }
        return '';
      }

      case 'message_stop': {
        this.completed = true;
        let out = this._chunk({}, this.finishReason ?? 'stop');
        // Synthesized usage frame: additive numbers VERBATIM under the keys
        // cost.mjs parses; `model` is the wire echo (possibly dated) so the
        // served-model tripwire sees what actually served. The extractor
        // reads this pre-rewrite; the client-visible copy is rewritten to the
        // public slug like everything else.
        const frame = {
          id: this.id,
          object: 'chat.completion.chunk',
          created: this.created,
          model: this.wireModel ?? this.model,
          choices: [],
          usage: this.usage,
        };
        out += 'data: ' + JSON.stringify(frame) + '\n\n';
        this.doneEmitted = true;
        return out + 'data: [DONE]\n\n';
      }

      case 'error': {
        const detail = event.error?.message || event.error?.type || 'stream error';
        return this._error(`anthropic ${detail}`);
      }

      default:
        return ''; // ping, content_block_stop, forward-compat events
    }
  }

  finish() {
    if (this.fatal || this.doneEmitted) return Buffer.alloc(0);
    // Ended before message_stop: surface it as an error so the client does
    // not mistake a partial answer for a complete one.
    return Buffer.from(this._error('anthropic stream ended unexpectedly'), 'utf8');
  }
}
