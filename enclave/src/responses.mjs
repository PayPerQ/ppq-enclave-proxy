/**
 * `/v1/responses` — the OpenAI Responses API, served IN the enclave (#280),
 * the last chat surface that still transited the enclave to horse-power in
 * plaintext.
 *
 * As with the Messages dialect (messages.mjs, #275): horse-power serves this
 * route on the enclave-bypass host by forwarding the body AS-IS to
 * OpenRouter's `/api/v1/responses`, and the enclave does the same. This
 * module holds the pure parts the dialect relay in server.mjs needs; the
 * Responses wire grammar is already known here — bedrock.mjs speaks it to
 * bedrock-mantle as an UPSTREAM dialect and parses its SSE back into chat
 * chunks. This module parses the same events for a client that speaks the
 * dialect itself; only the numbers are read.
 *
 * Everything returned to hp is a count or a closed value: no content leaves.
 */
import { loadTokenizer, measureInput, TOKENIZE_SLICE_CHARS } from './inputEstimate.mjs';
import { ERROR_CODES } from './errorReport.mjs';
import { applyWebSearchEngine, swapWebPluginForServerTool, webPluginBreaksModel, isActiveWebPlugin } from './webSearchTransforms.mjs';
import { projectResponsesRequest, RESPONSES_OPEN_WEIGHT_PROVIDERS } from './eligibility.mjs';
import { ModelKeyRewriter } from './rebrand.mjs';
import { computeSafetyIdentifier, mayReachOpenAi } from './routing.mjs';

/** Where the client posts (both spellings hp registers), and where OpenRouter serves it. */
export const RESPONSES_PATHS = Object.freeze(['/v1/responses', '/responses']);
export const RESPONSES_UPSTREAM_PATH = '/api/v1/responses';
/** What `/enclave/authorize` learns about the request. */
export const RESPONSES_ENDPOINT = 'responses';
/** `cost_source` on the settle: OpenRouter's usage on `response.completed` or the body. */
export const RESPONSES_COST_SOURCE = 'responses-usage';

/** Same bounds as the Messages dialect: one sealed request, one JSON answer. */
export const MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

const isPlainRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Validate a Responses body — only as far as the relay needs. The body is
 * forwarded verbatim; OpenRouter and the provider keep their own checks.
 * Pinned here: the model it authorizes, the `input` it measures, the
 * optional `max_output_tokens` it caps and the `stream` that decides how
 * the answer is metered. `input` may be a string or a list of items.
 */
export function validateResponsesRequest(body) {
  const fail = (field, message) => ({ kind: 'invalid', error: { field, message } });

  if (!isPlainRecord(body)) return fail('body', 'Request body must be a JSON object');
  const { model, input, instructions, max_output_tokens, stream } = body;

  if (typeof model !== 'string' || model.trim() === '') {
    return fail('model', 'Missing required field: model');
  }
  if (typeof input !== 'string' && !Array.isArray(input)) {
    return fail('input', 'input: Field required (a string or an array of input items)');
  }
  if (Array.isArray(input)) {
    for (let i = 0; i < input.length; i++) {
      if (!isPlainRecord(input[i])) return fail(`input.${i}`, 'Each input item must be an object');
    }
  }
  if (instructions !== undefined && instructions !== null && typeof instructions !== 'string') {
    return fail('instructions', 'instructions must be a string');
  }
  if (max_output_tokens !== undefined && max_output_tokens !== null && (!Number.isInteger(max_output_tokens) || max_output_tokens < 1)) {
    return fail('max_output_tokens', 'max_output_tokens must be a positive integer');
  }
  if (stream !== undefined && typeof stream !== 'boolean') {
    return fail('stream', 'stream must be a boolean');
  }
  return { kind: 'ok', value: { model, max_output_tokens: max_output_tokens ?? undefined, stream: stream === true } };
}

/**
 * An error body in the OpenAI dialect, what a Responses client parses:
 * `{ error: { message, type, code } }`. `type` follows OpenAI's vocabulary
 * for the statuses the enclave answers itself. Never content.
 */
export function openaiErrorBody(status, message) {
  const type =
    status === 400 ? 'invalid_request_error'
      : status === 401 ? 'authentication_error'
        : status === 402 || status === 403 ? 'permission_error'
          : status === 404 ? 'not_found_error'
            : status === 429 ? 'rate_limit_error'
              : 'server_error';
  return { error: { message, type, code: status } };
}

/**
 * The in-band frame a Responses client reads as "the generation died" once
 * the 200 and the first bytes are on the wire (hp #894): a named `error`
 * event with a typed payload, never a chat-shaped `data: {"error":…}`.
 */
export function responsesStreamErrorFrame(message = 'upstream error') {
  return `event: error\ndata: ${JSON.stringify({ type: 'error', code: 'upstream_error', message })}\n\n`;
}

/**
 * One Responses content part as the chat-completions part `measureInput`
 * strips and counts. Text keeps its text; an image tallies as an image
 * part; a file as its base64 bytes; unknown parts pass through and count as
 * text, the safe direction for a spend check.
 */
function toChatPart(part) {
  if (typeof part === 'string') return { type: 'text', text: part };
  if (!isPlainRecord(part)) return part;
  switch (part.type) {
    case 'input_text':
    case 'output_text':
    case 'text':
      return { type: 'text', text: typeof part.text === 'string' ? part.text : '' };
    case 'input_image':
    case 'image_url':
      return { type: 'image' };
    case 'input_file':
    case 'file': {
      // Three ways a Responses file arrives: inline base64 (`file_data`), a
      // URL the provider fetches (`file_url`), or the id of an upload
      // (`file_id`). Only the first carries bytes to count; the other two
      // used to project onto an empty file part and measure at ~0 tokens
      // while the provider billed the whole document (Oct 17-19 security
      // reports, saputraginan222). They now ride through as the references
      // they are, and measureInput tallies them in `url_parts` for hp.
      const file = { filename: typeof part.filename === 'string' ? part.filename : undefined };
      if (typeof part.file_data === 'string') file.file_data = part.file_data;
      else if (typeof part.file_url === 'string') file.file_url = part.file_url;
      else if (typeof part.file_id === 'string') file.file_id = part.file_id;
      return { type: 'file', file };
    }
    default:
      return part;
  }
}

/** One input item as a chat message (or null for an item that carries no billable text). */
function toChatMessage(item) {
  if (typeof item === 'string') return { role: 'user', content: item };
  if (!isPlainRecord(item)) return null;
  switch (item.type) {
    case undefined:
    case 'message': {
      const role = typeof item.role === 'string' ? item.role : 'user';
      const content = Array.isArray(item.content) ? item.content.map(toChatPart) : item.content;
      return { role, content };
    }
    case 'function_call':
      return { role: 'assistant', content: JSON.stringify({ call: item.name, arguments: item.arguments ?? null }) };
    case 'function_call_output':
      return { role: 'tool', content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? null) };
    case 'reasoning':
      return { role: 'assistant', content: JSON.stringify(item.summary ?? item.content ?? null) };
    default:
      // An item type this build does not know: counted whole as text.
      return { role: 'user', content: JSON.stringify(item) };
  }
}

/**
 * The Responses body projected onto the chat shape `measureInput` walks:
 * `instructions` becomes a leading system message, a string `input` one
 * user message, an item list one message per item; `tools` ride along.
 * Pure; exported for tests.
 */
export function toChatShapeForMeasure(body) {
  const messages = [];
  if (typeof body?.instructions === 'string' && body.instructions) {
    messages.push({ role: 'system', content: body.instructions });
  }
  const input = body?.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      const m = toChatMessage(item);
      if (m) messages.push(m);
    }
  }
  const out = { messages };
  if (Array.isArray(body?.tools) && body.tools.length) out.tools = body.tools;
  return out;
}

/**
 * The input measure hp bounds spend with (the same fields the chat path
 * sends), over the Responses body, plus the endpoint and a byte fallback.
 * `message_count` is the number of input items (1 for a string). Never
 * throws.
 */
export async function measureResponsesInput(body) {
  const serialized = JSON.stringify({ instructions: body?.instructions, input: body?.input, tools: body?.tools });
  const measured = await measureInput(toChatShapeForMeasure(body));
  const input = body?.input;
  return {
    endpoint: RESPONSES_ENDPOINT,
    input_bytes: Buffer.byteLength(serialized),
    ...measured,
    message_count: typeof input === 'string' ? 1 : Array.isArray(input) ? input.length : 0,
  };
}

/** hp's output cap on `max_output_tokens`: set when the caller sent none, clamped when they did. */
export function applyResponsesCap(body, cap) {
  const requested = body.max_output_tokens;
  body.max_output_tokens = Number.isInteger(requested) && requested > 0 ? Math.min(requested, cap) : cap;
}

// ── OpenAI safety identifier (issue #657), the Responses spelling ──────────
// Mirrors routing.mjs applySafetyIdentifier (chat: `user`) and horse-power
// chatPayload.ts applySafetyIdentifier (`/responses`: `safety_identifier`;
// `user` is deprecated there and rejected by some upstream versions). Ours
// overrides any caller-supplied value on a body that may reach OpenAI
// (mayReachOpenAi); other models are left untouched. No-op without the secret.
export function applyResponsesSafetyIdentifier(body, creditId, secret) {
  if (!mayReachOpenAi(body)) return;
  const identifier = computeSafetyIdentifier(creditId, secret);
  if (identifier === null) return;
  body.safety_identifier = identifier;
  delete body.user;
}

const isWebSearchTool = (t) =>
  isPlainRecord(t) &&
  typeof t.type === 'string' &&
  (t.type.startsWith('web_search') || t.type === 'openrouter:web_search');

/**
 * Whether the body asks for web search (billed as online): OpenAI's tool,
 * OpenRouter's server tool, or OpenRouter's `web` plugin. OpenRouter runs all
 * three on `/responses` (measured 2026-10-12, horse-power #1055); counting the
 * tool alone recorded every plugin search, `:online` included, as offline.
 */
export function responsesHasWebSearch(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const plugins = Array.isArray(body?.plugins) ? body.plugins : [];
  // A `web` entry with `enabled: false` is OFF (OpenRouter's documented switch;
  // webSearchTransforms.mjs isActiveWebPlugin): no search, not online.
  return tools.some(isWebSearchTool) || plugins.some((p) => isPlainRecord(p) && isActiveWebPlugin(p));
}

/**
 * hp's `:online` directive (horse-power #1055) on the Responses dialect: the
 * body hp's own `/responses` path sent for the suffix before this endpoint
 * moved into the enclave. That path injects the `web` plugin and runs its
 * web-search rules over it, so the same two run here: the #676 swap onto the
 * `openrouter:web_search` server tool for the Claude models the plugin breaks,
 * and the Exa engine defaults for the rest. hp's conformance test pins the
 * result against its transformPayload on `/responses`.
 *
 * A body that already asks for search in any form keeps exactly what it asked
 * for, so it is never searched twice.
 */
export function applyResponsesWebSearch(body) {
  if (responsesHasWebSearch(body)) return;
  // A disabled `web` entry sent beside `:online` is dropped, as on the chat
  // path: the suffix is the explicit ask.
  body.plugins = [...(Array.isArray(body.plugins) ? body.plugins.filter((p) => !(isPlainRecord(p) && p.id === 'web')) : []), { id: 'web' }];
  if (webPluginBreaksModel(body.model)) swapWebPluginForServerTool(body);
  applyWebSearchEngine(body);
}

/**
 * The free-model strip in the Responses shape (Oct 17-19 security reports:
 * martan, hel, Raju Arling Toni). As on /v1/messages, this relay never applied
 * the chat path's applyFreeModelStrip, so a free credential could run OpenAI's
 * `web_search*` tool, OpenRouter's server tool or the `web` plugin on a $0
 * settle with PPQ paying the search. Drops `plugins` and every web search tool;
 * a `tool_choice` that named a removed tool goes with it (a choice for a tool
 * that is gone is a 400 upstream, worse than losing the search).
 */
export function applyResponsesFreeModelStrip(body) {
  if (!isPlainRecord(body)) return;
  if ('plugins' in body) delete body.plugins;
  if (!Array.isArray(body.tools)) return;
  if (!body.tools.some(isWebSearchTool)) return;
  body.tools = body.tools.filter((t) => !isWebSearchTool(t));
  if (body.tools.length === 0) {
    delete body.tools;
    delete body.tool_choice;
    return;
  }
  const choice = body.tool_choice;
  if (isWebSearchTool(choice)) {
    delete body.tool_choice;
  } else if (isPlainRecord(choice) && choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
    // The Responses `allowed_tools` choice carries its own list of tool
    // references; one naming a removed search tool is the same 400 as a
    // direct choice for it. Keep the choice for whatever it still allows.
    const allowed = choice.tools.filter((t) => !isWebSearchTool(t));
    if (allowed.length === 0) delete body.tool_choice;
    else choice.tools = allowed;
  }
}

/**
 * hp's strip_tools directive in the Responses shape: the chat path's
 * applyToolStrip, same guard (only a non-empty tools array is touched).
 */
export function applyResponsesToolStrip(body) {
  if (!isPlainRecord(body)) return;
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    delete body.tools;
    delete body.tool_choice;
  }
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
const optNum = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/**
 * Usage out of one Responses `usage` object, in the settle's vocabulary.
 * `input_tokens` INCLUDES the cached tokens (the subset convention
 * cost.mjs and hp's settle already handle for the Bedrock direct path);
 * reasoning tokens ride under `output_tokens_details`. Via OpenRouter the
 * object also carries `cost` and, for BYOK, `cost_details`.
 */
function usageFields(usage) {
  if (!isPlainRecord(usage)) return {};
  const out = {};
  if (usage.input_tokens !== undefined) out.inputTokens = num(usage.input_tokens);
  if (usage.output_tokens !== undefined) out.outputTokens = num(usage.output_tokens);
  const cached = optNum(usage.input_tokens_details?.cached_tokens);
  if (cached !== undefined) out.cacheReadTokens = cached;
  const write = optNum(usage.input_tokens_details?.cache_write_tokens);
  if (write !== undefined) out.cacheWriteTokens = write;
  const reasoning = optNum(usage.output_tokens_details?.reasoning_tokens);
  if (reasoning !== undefined) out.reasoningTokens = reasoning;
  // BYOK bills the provider's inference cost only when the frame carries
  // one; a BYOK-flagged frame without it is billed from OpenRouter's `cost`,
  // Exa charge included, and must not report itself as BYOK (horse-power
  // #1088 would add the fee on a cost that already carries it).
  const byokCost = usage.is_byok === true && isPlainRecord(usage.cost_details) && usage.cost_details.upstream_inference_cost != null;
  const cost = byokCost ? num(usage.cost_details.upstream_inference_cost) : optNum(usage.total_cost ?? usage.cost);
  if (cost !== undefined) {
    out.totalCost = cost;
    out.costReported = true;
    // A boolean once a cost has been read: `true` when it is the BYOK
    // provider's inference cost (OpenRouter's own charges, the Exa web-search
    // fee among them, excluded), `false` when it is OpenRouter's `cost`, the
    // branch that supplied `totalCost`. The settle reports it as `is_byok`.
    out.isByok = byokCost;
  }
  return out;
}

const EMPTY_USAGE = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  totalCost: 0,
  costReported: false,
  generationId: '',
  servedModel: undefined,
  stopReason: undefined,
});

/** The facts a `response` object carries, whole (JSON) or on a terminal event. */
function responseFields(response) {
  if (!isPlainRecord(response)) return {};
  const out = usageFields(response.usage);
  if (typeof response.id === 'string' && response.id.startsWith('gen-')) out.generationId = response.id;
  if (typeof response.model === 'string') out.servedModel = response.model;
  if (response.status === 'incomplete') {
    out.stopReason = typeof response.incomplete_details?.reason === 'string' ? response.incomplete_details.reason : 'incomplete';
  } else if (response.status === 'completed') {
    out.stopReason = 'completed';
  }
  return out;
}

/** Usage from a NON-streaming Responses answer: one JSON `response` object. */
export function responsesUsage(body) {
  if (!isPlainRecord(body)) return { ...EMPTY_USAGE };
  return { ...EMPTY_USAGE, ...responseFields(body) };
}

/**
 * Usage from a STREAMED Responses answer, fed one SSE line at a time while
 * the frames go through to the client untouched.
 *
 * Event grammar: response.created (model, id) → response.output_item.* /
 * response.output_text.delta / response.function_call_arguments.* /
 * reasoning deltas → response.completed or response.incomplete (the whole
 * `response` with its usage; `incomplete` is a TERMINATED generation with
 * a reason, e.g. max_output_tokens) → nothing after. response.failed and a
 * bare `{"type":"error"}` are failed generations. Merging is field-wise.
 */
export class ResponsesUsageExtractor {
  constructor() {
    this.result = { ...EMPTY_USAGE };
    /** 'completed' | 'incomplete' | 'error' | null — how the stream ended, if it has. */
    this.terminal = null;
    this.errorMessage = undefined;
    /** The first model the stream named, for the receipt; later events may name another. */
    this.firstServedModel = undefined;
  }

  static parseLine(line) {
    const s = typeof line === 'string' ? line : String(line ?? '');
    if (!s.startsWith('data:')) return null;
    const json = s.slice(5).trim();
    if (!json || json === '[DONE]') return null;
    try {
      const v = JSON.parse(json);
      return isPlainRecord(v) ? v : null;
    } catch {
      return null;
    }
  }

  #merge(response) {
    Object.assign(this.result, responseFields(response));
    this.firstServedModel ??= this.result.servedModel;
  }

  feed(line) {
    if (this.terminal) return;
    const event = ResponsesUsageExtractor.parseLine(line);
    if (!event) return;
    switch (event.type) {
      case 'response.created':
      case 'response.in_progress':
        this.#merge(event.response);
        return;
      case 'response.completed':
        this.#merge(event.response);
        this.terminal = 'completed';
        return;
      case 'response.incomplete':
        this.#merge(event.response);
        this.terminal = 'incomplete';
        return;
      case 'response.failed': {
        this.#merge(event.response);
        this.terminal = 'error';
        const detail = event.response?.error?.message || event.response?.error?.code;
        this.errorMessage = typeof detail === 'string' ? detail.slice(0, 300) : 'response failed';
        return;
      }
      case 'error': {
        this.terminal = 'error';
        const detail = event.message || event.code;
        this.errorMessage = typeof detail === 'string' ? detail.slice(0, 300) : 'stream error';
        return;
      }
      default:
        return;
    }
  }

  /** Whether the generation terminated normally: completed, or incomplete with a reason. */
  get completed() {
    return this.terminal === 'completed' || this.terminal === 'incomplete';
  }
}

/** Delivered text the counter keeps before it stops counting precisely. */
export const MAX_COUNTED_DELTA_CHARS = 2_000_000;

/**
 * What actually went out, for the settle when the usage never came: the
 * text of the delta events (output text, function-call arguments, reasoning
 * text), counted with o200k. The Responses twin of outputCount.mjs.
 */
export class ResponsesOutputCounter {
  constructor() {
    this.text = '';
    this.chars = 0;
    this.overflowChars = 0;
  }

  feed(line) {
    const event = ResponsesUsageExtractor.parseLine(line);
    if (!event || typeof event.type !== 'string') return;
    if (!/^response\.(output_text|function_call_arguments|reasoning_summary_text|reasoning_text|refusal)\.delta$/.test(event.type)) return;
    const piece = typeof event.delta === 'string' ? event.delta : '';
    if (!piece) return;
    this.chars += piece.length;
    if (this.text.length + piece.length <= MAX_COUNTED_DELTA_CHARS) this.text += piece;
    else this.overflowChars += piece.length;
  }

  async finish() {
    let tokens = 0;
    const countTokens = await loadTokenizer();
    if (countTokens && this.text) {
      const opts = { disallowedSpecial: new Set() };
      for (let i = 0; i < this.text.length; i += TOKENIZE_SLICE_CHARS) {
        tokens += countTokens(this.text.slice(i, i + TOKENIZE_SLICE_CHARS), opts);
      }
    }
    tokens += Math.ceil(this.overflowChars / 4);
    return { chars: this.chars, tokens };
  }
}

/**
 * The head of a Responses conversation as chat-shaped messages: the
 * `instructions`, then the first input item (or the string input). Stable
 * across the turns of one conversation, so its prompt cache stays on one
 * replica. Undefined when there is nothing to key on.
 */
export function responsesAffinityMessages(body) {
  const head = [];
  if (typeof body?.instructions === 'string' && body.instructions !== '') {
    head.push({ role: 'system', content: body.instructions });
  }
  const input = body?.input;
  if (typeof input === 'string') {
    if (input !== '') head.push({ role: 'user', content: input });
  } else if (Array.isArray(input) && input.length > 0) {
    // The first item only: a later turn appends items, and the key must not move.
    const item = input[0];
    head.push({ role: typeof item?.role === 'string' ? item.role : '', content: item?.content });
  }
  return head.length > 0 ? head : undefined;
}

/** What server.mjs's dialect relay needs to serve this dialect (#280). */
export const RESPONSES_DIALECT = Object.freeze({
  name: 'responses',
  path: '/v1/responses',
  endpoint: RESPONSES_ENDPOINT,
  upstreamPath: RESPONSES_UPSTREAM_PATH,
  costSource: RESPONSES_COST_SOURCE,
  maxRequestBodyBytes: MAX_REQUEST_BODY_BYTES,
  maxResponseBytes: MAX_RESPONSE_BYTES,
  forwardHeaders: [],
  validate: validateResponsesRequest,
  measure: measureResponsesInput,
  requestedMaxTokens: (body) => body.max_output_tokens ?? undefined,
  applyCap: applyResponsesCap,
  applyIdentity: applyResponsesSafetyIdentifier,
  UsageExtractor: ResponsesUsageExtractor,
  OutputCounter: ResponsesOutputCounter,
  usageOf: responsesUsage,
  errorBody: openaiErrorBody,
  streamErrorFrame: responsesStreamErrorFrame,
  capHit: (extractor) => extractor.result.stopReason === 'max_output_tokens',
  hasWebSearch: responsesHasWebSearch,
  applyWebSearch: applyResponsesWebSearch,
  applyFreeModelStrip: applyResponsesFreeModelStrip,
  applyToolStrip: applyResponsesToolStrip,
  usageMissingCode: ERROR_CODES.RESPONSES_USAGE_MISSING,
  // horse-power #1156: OpenAI first-party speaks THIS dialect natively, so an
  // /authorize candidate for it is tried before OpenRouter through the
  // OpenAI tunnel with the OpenAI key, on the candidate's own path
  // (`/v1/responses`). The body is the allowlisted pass-through projection
  // (eligibility.mjs projectResponsesRequest: the row's wire model, store
  // off, OUR safety_identifier); the answer is OpenAI's SSE relayed as is,
  // with the dated snapshot echo (`gpt-5.5-2026-04-23`) rewritten to the
  // public slug for the client while the extractor keeps the raw id for the
  // settle. Bedrock's mantle also speaks it but is not offered here (hp's own
  // path serves it; the relay has no SigV4). A candidate the gate finds
  // ineligible, or whose attempt fails, falls through to OpenRouter.
  // Azure OpenAI on ppq-foundry speaks it too (`/openai/v1/responses`, the
  // foundry key as Bearer); its echo is the bare deployment id.
  // Fireworks speaks it natively too (horse-power #1457): the same
  // pass-through, under the gate's stricter open-weight rules, with no
  // safety_identifier (an OpenAI parameter).
  directProviders: new Set(['openai', 'azure', 'fireworks']),
  directGatePath: '/responses',
  // An OpenAI / Azure candidate's path IS the Responses surface. A Fireworks
  // candidate carries hp's chat path; the Responses surface sits beside it
  // under the same prefix (as the Messages dialect derives its own).
  directPathFor: (candidatePath, provider) => {
    if (typeof candidatePath !== 'string') return null;
    if (provider === 'fireworks') {
      return /\/chat\/completions$/.test(candidatePath) ? candidatePath.replace(/\/chat\/completions$/, '/responses') : null;
    }
    return /\/responses$/.test(candidatePath) ? candidatePath : null;
  },
  // What x-session-affinity is keyed on for a Fireworks candidate: the
  // conversation's stable head, in the chat shape computeSessionAffinity reads.
  affinityMessages: responsesAffinityMessages,
  directProject: (body, row, { creditId, safetySecret } = {}) => {
    const projected = projectResponsesRequest(body, row);
    if (projected.skip) return projected;
    if (RESPONSES_OPEN_WEIGHT_PROVIDERS.has(row.provider)) return projected;
    // Per-end-user attribution (issue #657) on the direct body too: ours,
    // from the authenticated credit id, never the caller's — the projection
    // dropped theirs. A no-op without the secret, as applyIdentity.
    const identifier = computeSafetyIdentifier(creditId, safetySecret);
    if (identifier !== null) projected.body.safety_identifier = identifier;
    return projected;
  },
  directRewriter: (chosen) => new ModelKeyRewriter(chosen.upstreamModel, chosen.orSlug),
});
