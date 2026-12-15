// The pure parts of the in-enclave /v1/responses route (#280): what the relay
// reads off a body, what hp is told about its size, what the settle is built
// from, the identity field, and the error shape a Responses client can parse.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RESPONSES_DIALECT,
  RESPONSES_ENDPOINT,
  ResponsesOutputCounter,
  ResponsesUsageExtractor,
  applyResponsesCap,
  applyResponsesFreeModelStrip,
  applyResponsesToolStrip,
  applyResponsesSafetyIdentifier,
  measureResponsesInput,
  openaiErrorBody,
  responsesHasWebSearch,
  responsesStreamErrorFrame,
  responsesUsage,
  toChatShapeForMeasure,
  validateResponsesRequest,
} from '../src/responses.mjs';

const ok = (body) => validateResponsesRequest(body);
const minimal = { model: 'openai/gpt-5.5', input: 'Say OK.' };

test('validate: a string input, an item list, and only the relay’s fields are read', () => {
  const r = ok({ ...minimal, temperature: 0.1, previous_response_id: 'resp_1', store: false, stream: true, max_output_tokens: 50 });
  assert.equal(r.kind, 'ok');
  assert.deepEqual(r.value, { model: 'openai/gpt-5.5', max_output_tokens: 50, stream: true });
  assert.deepEqual(ok(minimal).value, { model: 'openai/gpt-5.5', max_output_tokens: undefined, stream: false });
  assert.equal(ok({ model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] }).kind, 'ok');
});

test('validate: the fields the relay relies on are each required in their shape', () => {
  const field = (body) => { const r = ok(body); assert.equal(r.kind, 'invalid'); return r.error.field; };
  assert.equal(field(null), 'body');
  assert.equal(field({ ...minimal, model: ' ' }), 'model');
  assert.equal(field({ model: 'm' }), 'input');
  assert.equal(field({ model: 'm', input: 5 }), 'input');
  assert.equal(field({ model: 'm', input: [{ type: 'message', role: 'user', content: 'a' }, 5] }), 'input.1', 'items are objects, as the API defines them');
  assert.equal(field({ ...minimal, instructions: 7 }), 'instructions');
  assert.equal(field({ ...minimal, max_output_tokens: 0 }), 'max_output_tokens');
  assert.equal(field({ ...minimal, stream: 'yes' }), 'stream');
});

test('measure: instructions, items and parts project onto the shape the chat measure counts', () => {
  const shape = toChatShapeForMeasure({
    instructions: 'be brief',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'what is this' }, { type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(4000) }] },
      { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'c1', output: 'found it' },
      { type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'a.pdf', file_data: 'QUJDRA==' }] },
      { role: 'user', content: 'plain message item' },
    ],
    tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
  });
  assert.equal(shape.messages[0].role, 'system');
  assert.deepEqual(shape.messages[1].content[1], { type: 'image' }, 'the image carries no bytes into the text count');
  assert.match(shape.messages[2].content, /lookup/);
  assert.equal(shape.messages[3].role, 'tool');
  assert.equal(shape.messages[4].content[0].file.file_data, 'QUJDRA==');
  assert.equal(shape.messages[5].content, 'plain message item', 'an item without a type is a message');
  assert.equal(shape.tools.length, 1);
});

test('measure: the fields hp bounds spend with, over the Responses body', async () => {
  const m = await measureResponsesInput({
    instructions: 'be brief',
    input: [
      { type: 'message', role: 'user', content: 'Explain the enclave in one sentence.' },
      { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + 'A'.repeat(4000) }] },
      { type: 'message', role: 'user', content: [{ type: 'input_file', file_data: 'QUJDRA==' }] },
    ],
  });
  assert.equal(m.endpoint, RESPONSES_ENDPOINT);
  assert.equal(m.message_count, 3);
  assert.equal(m.image_parts, 1);
  assert.equal(m.file_bytes, 4);
  assert.ok(Number.isInteger(m.input_tokens_o200k) && m.input_tokens_o200k > 10 && m.input_tokens_o200k < 200, `tokenized: ${m.input_tokens_o200k}`);
  assert.equal((await measureResponsesInput({ input: 'hi' })).message_count, 1);
  assert.equal((await measureResponsesInput({ input: null })).message_count, 0, 'never throws');
});

test('cap: max_output_tokens is set when absent and clamped when present', () => {
  const a = { model: 'm', input: 'x' }; applyResponsesCap(a, 50); assert.equal(a.max_output_tokens, 50);
  const b = { model: 'm', input: 'x', max_output_tokens: 4000 }; applyResponsesCap(b, 50); assert.equal(b.max_output_tokens, 50);
  const c = { model: 'm', input: 'x', max_output_tokens: 20 }; applyResponsesCap(c, 50); assert.equal(c.max_output_tokens, 20);
});

test('identity: safety_identifier = HMAC(credit) for openai/* only; the caller’s user is dropped', () => {
  const body = { model: 'openai/gpt-5.5', input: 'x', user: 'caller-chosen' };
  applyResponsesSafetyIdentifier(body, 'credit-1', 'secret');
  assert.match(body.safety_identifier, /^[0-9a-f]{64}$/);
  assert.equal(body.user, undefined);
  const other = { model: 'anthropic/claude-sonnet-4.6', input: 'x', user: 'caller-chosen' };
  applyResponsesSafetyIdentifier(other, 'credit-1', 'secret');
  assert.deepEqual(other, { model: 'anthropic/claude-sonnet-4.6', input: 'x', user: 'caller-chosen' });
  const oss = { model: 'openai/gpt-oss-120b', input: 'x' };
  applyResponsesSafetyIdentifier(oss, 'credit-1', 'secret');
  assert.equal(oss.safety_identifier, undefined);
  const noSecret = { model: 'openai/gpt-5.5', input: 'x' };
  applyResponsesSafetyIdentifier(noSecret, 'credit-1', '');
  assert.equal(noSecret.safety_identifier, undefined);
});

test('identity: the ~openai aliases, the Auto Router and a models[] fallback to OpenAI get it too (horse-power #922)', () => {
  for (const body of [
    { model: '~openai/gpt-luna-latest', input: 'x' },
    { model: 'openrouter/auto', input: 'x' },
    { model: 'openrouter/auto:exacto', input: 'x' },
    { model: 'x-ai/grok-4.5', models: ['x-ai/grok-4.5', 'openai/gpt-5.5'], input: 'x' },
  ]) {
    applyResponsesSafetyIdentifier(body, 'credit-1', 'secret');
    assert.match(body.safety_identifier, /^[0-9a-f]{64}$/, body.model);
  }
  const ossOnly = { model: 'x-ai/grok-4.5', models: ['openai/gpt-oss-120b'], input: 'x' };
  applyResponsesSafetyIdentifier(ossOnly, 'credit-1', 'secret');
  assert.equal(ossOnly.safety_identifier, undefined);
});

test('usage (non-streaming): the response object, cached and reasoning tokens kept, incomplete reason as stop', () => {
  const u = responsesUsage({
    id: 'gen-1790000000-r1', object: 'response', model: 'openai/gpt-5.5', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    usage: { input_tokens: 120, output_tokens: 50, total_tokens: 170, input_tokens_details: { cached_tokens: 100 }, output_tokens_details: { reasoning_tokens: 30 }, cost: 0.0012 },
  });
  assert.deepEqual(u, { inputTokens: 120, outputTokens: 50, cacheReadTokens: 100, reasoningTokens: 30, totalCost: 0.0012, costReported: true, isByok: false, generationId: 'gen-1790000000-r1', servedModel: 'openai/gpt-5.5', stopReason: 'max_output_tokens' });
  assert.equal(responsesUsage({ id: 'resp_123', status: 'completed', usage: { input_tokens: 1 } }).generationId, '');
  assert.equal(responsesUsage(null).costReported, false);
});

const sse = (ev) => `data: ${JSON.stringify(ev)}\n`;

test('usage (streamed): created carries model + id, completed carries the usage; nothing after is read', () => {
  const x = new ResponsesUsageExtractor();
  for (const l of [
    'event: response.created',
    sse({ type: 'response.created', response: { id: 'gen-1790000000-r2', model: 'openai/gpt-5.5', status: 'in_progress', usage: null } }),
    sse({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', role: 'assistant', content: [] } }),
    sse({ type: 'response.output_text.delta', delta: 'OK' }),
    sse({ type: 'response.completed', response: { id: 'gen-1790000000-r2', model: 'openai/gpt-5.5', status: 'completed', usage: { input_tokens: 14, output_tokens: 4, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 }, cost: 0.00021 } } }),
    sse({ type: 'response.failed', response: { error: { message: 'ignored after completed' } } }),
  ]) x.feed(l);
  assert.equal(x.completed, true);
  assert.equal(x.terminal, 'completed');
  assert.deepEqual(x.result, { inputTokens: 14, outputTokens: 4, cacheReadTokens: 0, reasoningTokens: 0, totalCost: 0.00021, costReported: true, isByok: false, generationId: 'gen-1790000000-r2', servedModel: 'openai/gpt-5.5', stopReason: 'completed' });
});

test('usage (streamed): incomplete terminates with its reason; failed and a bare error event are failures; a cut stream is neither', () => {
  const inc = new ResponsesUsageExtractor();
  inc.feed(sse({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 3, output_tokens: 50 } } }));
  assert.equal(inc.completed, true); assert.equal(inc.terminal, 'incomplete'); assert.equal(inc.result.stopReason, 'max_output_tokens');
  assert.equal(RESPONSES_DIALECT.capHit(inc), true);
  const failed = new ResponsesUsageExtractor();
  failed.feed(sse({ type: 'response.failed', response: { status: 'failed', error: { code: 'server_error', message: 'boom' } } }));
  assert.equal(failed.terminal, 'error'); assert.equal(failed.completed, false); assert.equal(failed.errorMessage, 'boom');
  const bare = new ResponsesUsageExtractor();
  bare.feed(sse({ type: 'error', code: 'upstream_error', message: 'died' }));
  assert.equal(bare.terminal, 'error'); assert.equal(bare.errorMessage, 'died');
  const cut = new ResponsesUsageExtractor();
  cut.feed(sse({ type: 'response.created', response: { id: 'gen-x', model: 'm' } }));
  cut.feed('data: not json');
  assert.equal(cut.terminal, null); assert.equal(cut.completed, false); assert.equal(cut.result.servedModel, 'm');
});

test('usage (streamed): BYOK bills the upstream inference cost', () => {
  const x = new ResponsesUsageExtractor();
  x.feed(sse({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 3, output_tokens: 2, is_byok: true, cost: 0, cost_details: { upstream_inference_cost: 0.5 } } } }));
  assert.equal(x.result.totalCost, 0.5); assert.equal(x.result.isByok, true);
});

test('isByok: false once a cost is reported without the flag, undefined while no cost has been read (horse-power #1088)', () => {
  assert.equal(responsesUsage({ id: 'gen-1', usage: { input_tokens: 1, output_tokens: 1, cost: 0.0001 } }).isByok, false);
  assert.equal(responsesUsage({ id: 'gen-1', usage: { input_tokens: 1, output_tokens: 1 } }).isByok, undefined, 'no cost, no regime');
  const x = new ResponsesUsageExtractor();
  x.feed(sse({ type: 'response.created', response: { id: 'gen-1', model: 'm', usage: null } }));
  assert.equal(x.result.isByok, undefined);
  x.feed(sse({ type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 3, output_tokens: 2, cost: 0.0002 } } }));
  assert.equal(x.result.isByok, false);
  // A BYOK flag without an upstream cost bills OpenRouter's `cost` (Exa included): not BYOK.
  const flagOnly = responsesUsage({ id: 'gen-1', usage: { input_tokens: 1, output_tokens: 1, is_byok: true, cost: 0.004 } });
  assert.equal(flagOnly.totalCost, 0.004); assert.equal(flagOnly.isByok, false);
});

test('delta counter: output text, function arguments and reasoning text are what went out', async () => {
  const c = new ResponsesOutputCounter();
  c.feed(sse({ type: 'response.output_text.delta', delta: 'Hello there, ' }));
  c.feed(sse({ type: 'response.function_call_arguments.delta', delta: '{"q":' }));
  c.feed(sse({ type: 'response.reasoning_summary_text.delta', delta: 'thinking ' }));
  c.feed(sse({ type: 'response.output_item.added', item: { type: 'message' } }));
  c.feed(sse({ type: 'response.output_text.done', text: 'Hello there, world' }));
  const r = await c.finish();
  assert.equal(r.chars, 'Hello there, {"q":thinking '.length);
  assert.ok(r.tokens >= 5 && r.tokens <= 12, `tokens ${r.tokens}`);
});

test('error shape: OpenAI’s, typed by status; the stream frame is a named error event with a typed payload', () => {
  assert.deepEqual(openaiErrorBody(401, 'Missing credentials'), { error: { message: 'Missing credentials', type: 'authentication_error', code: 401 } });
  assert.equal(openaiErrorBody(400, 'x').error.type, 'invalid_request_error');
  assert.equal(openaiErrorBody(402, 'x').error.type, 'permission_error');
  assert.equal(openaiErrorBody(429, 'x').error.type, 'rate_limit_error');
  assert.equal(openaiErrorBody(502, 'x').error.type, 'server_error');
  assert.equal(responsesStreamErrorFrame(), 'event: error\ndata: {"type":"error","code":"upstream_error","message":"upstream error"}\n\n');
});

test('web search: a web_search or web_search_preview tool is online', () => {
  assert.equal(responsesHasWebSearch({ tools: [{ type: 'web_search_preview' }] }), true);
  assert.equal(responsesHasWebSearch({ tools: [{ type: 'function', name: 'f' }] }), false);
  assert.equal(responsesHasWebSearch({}), false);
  // `enabled: false` is OpenRouter's per-request OFF switch (horse-power #1094).
  assert.equal(responsesHasWebSearch({ plugins: [{ id: 'web' }] }), true);
  assert.equal(responsesHasWebSearch({ plugins: [{ id: 'web', enabled: true }] }), true);
  assert.equal(responsesHasWebSearch({ plugins: [{ id: 'web', enabled: false }] }), false);
});

test('the dialect object names every hook the relay calls', () => {
  for (const k of ['name', 'path', 'endpoint', 'upstreamPath', 'costSource', 'maxRequestBodyBytes', 'maxResponseBytes', 'forwardHeaders', 'validate', 'measure', 'requestedMaxTokens', 'applyCap', 'applyIdentity', 'UsageExtractor', 'OutputCounter', 'usageOf', 'errorBody', 'streamErrorFrame', 'capHit', 'hasWebSearch', 'applyWebSearch', 'applyFreeModelStrip', 'applyToolStrip', 'usageMissingCode']) {
    assert.ok(k in RESPONSES_DIALECT, k);
  }
  assert.equal(RESPONSES_DIALECT.usageMissingCode, 'responses_usage_missing');
});

// Oct 17-19 security reports (saputraginan222): an `input_file` given by URL
// or file id projected onto an empty file part and measured at ~0 tokens.
test('measure: input_file by file_url or file_id is flagged in url_parts', async () => {
  const shape = toChatShapeForMeasure({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_file', filename: 'r.pdf', file_url: 'https://example.com/r.pdf' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_file', file_id: 'file-xyz' }] },
    ],
  });
  assert.deepEqual(shape.messages[0].content[0], { type: 'file', file: { filename: 'r.pdf', file_url: 'https://example.com/r.pdf' } });
  assert.deepEqual(shape.messages[1].content[0], { type: 'file', file: { filename: undefined, file_id: 'file-xyz' } });
  const m = await measureResponsesInput({
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_file', file_url: 'https://example.com/r.pdf' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_file', file_id: 'file-xyz' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_file', file_data: 'QUJDRA==' }] },
    ],
  });
  assert.equal(m.url_parts, 2);
  assert.equal(m.file_bytes, 4, 'inline base64 unchanged');
});

// ── free-model / tool strips in the Responses shape (Oct 17-19 security reports) ──

test('free strip: plugins and every web search tool go (OpenAI, OpenRouter server tool), function tools stay', () => {
  const body = {
    model: 'ppq/free',
    plugins: [{ id: 'web' }],
    tools: [
      { type: 'web_search_preview', search_context_size: 'high' },
      { type: 'web_search' },
      { type: 'openrouter:web_search' },
      { type: 'function', name: 'f', parameters: {} },
    ],
    tool_choice: { type: 'web_search_preview' },
  };
  applyResponsesFreeModelStrip(body);
  assert.equal('plugins' in body, false);
  assert.deepEqual(body.tools, [{ type: 'function', name: 'f', parameters: {} }]);
  assert.equal('tool_choice' in body, false, 'a choice for the removed tool would 400 upstream');
});

test('free strip: an emptied tools array is deleted with its tool_choice; a choice for a kept tool stays', () => {
  const emptied = { tools: [{ type: 'web_search_preview' }], tool_choice: 'required' };
  applyResponsesFreeModelStrip(emptied);
  assert.equal('tools' in emptied, false);
  assert.equal('tool_choice' in emptied, false);
  const kept = { tools: [{ type: 'web_search_preview' }, { type: 'function', name: 'f' }], tool_choice: { type: 'function', name: 'f' } };
  applyResponsesFreeModelStrip(kept);
  assert.deepEqual(kept.tool_choice, { type: 'function', name: 'f' });
  const untouched = { tools: [{ type: 'function', name: 'f' }], tool_choice: 'auto' };
  applyResponsesFreeModelStrip(untouched);
  assert.equal(untouched.tools.length, 1);
  assert.equal(untouched.tool_choice, 'auto');
  applyResponsesFreeModelStrip(undefined);
});

test('free strip: an allowed_tools choice loses its web search entries, or goes when nothing is left', () => {
  const mixed = {
    tools: [{ type: 'web_search_preview' }, { type: 'function', name: 'f' }],
    tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'web_search_preview' }, { type: 'function', name: 'f' }] },
  };
  applyResponsesFreeModelStrip(mixed);
  assert.deepEqual(mixed.tool_choice, { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'function', name: 'f' }] });
  const onlySearch = {
    tools: [{ type: 'web_search' }, { type: 'function', name: 'f' }],
    tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'web_search' }] },
  };
  applyResponsesFreeModelStrip(onlySearch);
  assert.deepEqual(onlySearch.tools, [{ type: 'function', name: 'f' }]);
  assert.equal('tool_choice' in onlySearch, false, 'a choice allowing only removed tools would 400 upstream');
});

test('tool strip: a non-empty tools array and its tool_choice go; an empty one is left as sent', () => {
  const body = { tools: [{ type: 'function', name: 'f' }], tool_choice: 'auto' };
  applyResponsesToolStrip(body);
  assert.equal('tools' in body, false);
  assert.equal('tool_choice' in body, false);
  const empty = { tools: [], tool_choice: 'auto' };
  applyResponsesToolStrip(empty);
  assert.deepEqual(empty, { tools: [], tool_choice: 'auto' });
});

// horse-power billing-leak fix: Responses reports OpenRouter's server-tool
// searches in `server_tool_use_details`, which now reach the settle.
test('webSearchRequests: read from server_tool_use_details on response.completed and a JSON body', () => {
  const x = new ResponsesUsageExtractor();
  x.feed(sse({ type: 'response.completed', response: { id: 'gen-1', model: 'anthropic/claude-sonnet-5.5', status: 'completed', usage: { input_tokens: 5, output_tokens: 2, cost: 0.001, server_tool_use_details: { web_search_requests: 3 } } } }));
  assert.equal(x.result.webSearchRequests, 3);
  assert.equal(responsesUsage({ id: 'gen-2', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001, server_tool_use_details: { web_search_requests: 1 } } }).webSearchRequests, 1);
  assert.equal(responsesUsage({ id: 'gen-3', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } }).webSearchRequests, undefined);
  // The tool calls OpenRouter ran itself ride beside the count.
  assert.equal(x.result.serverToolCalls, 0, 'a count without tool_calls_requested: the provider searched');
  assert.equal(responsesUsage({ id: 'gen-4', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001, server_tool_use_details: { web_search_requests: 2, tool_calls_requested: 2, tool_calls_executed: 2 } } }).serverToolCalls, 2);
  assert.equal(responsesUsage({ id: 'gen-5', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } }).serverToolCalls, undefined);
});

test('responses free strip drops caller fallback routing', () => {
  const body = { model: 'openrouter/free', models: ['vendor/paid-a'], fallbacks: ['vendor/paid-b'], route: 'fallback', max_tokens: 5 };
  applyResponsesFreeModelStrip(body);
  assert.deepEqual(body, { model: 'openrouter/free', max_tokens: 5 });
});

test('responses free strip removes other upstream-run tools', () => {
  const keep = { type: 'function', name: 'f' };
  const body = { model: 'openrouter/free', tools: [{ type: 'openrouter:web_fetch' }, { type: 'web_fetch_20250910', name: 'web_fetch' }, keep] };
  applyResponsesFreeModelStrip(body);
  assert.deepEqual(body.tools, [keep]);
});
