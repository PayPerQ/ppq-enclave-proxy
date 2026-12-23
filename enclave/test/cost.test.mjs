import test from 'node:test';
import assert from 'node:assert/strict';
import { CostExtractor, MAX_LINE_CHARS, providerName, openRouterSearchCount, openRouterServerToolCalls, serverToolCallsOf, webSearchRequestsOf } from '../src/cost.mjs';

const chunk = (obj) => Buffer.from(`data: ${JSON.stringify(obj)}\n\n`);

test('the served model is captured from the first streamed chunk, before any usage frame', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-1', model: 'qwen/qwen3.8-max', choices: [{ delta: { content: 'hi' } }] }));
  const r = x.finish();
  assert.equal(r.model, 'qwen/qwen3.8-max');
  assert.equal(r.generationId, 'gen-1');
  assert.equal(r.outputTokens, 0);
});

test('the usage frame still wins over the early capture', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-1', model: 'router/placeholder', choices: [{ delta: { content: 'a' } }] }));
  x.feed(chunk({ id: 'gen-1', model: 'qwen/qwen3.8-max', choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, cost: 0.001 } }));
  const r = x.finish();
  assert.equal(r.model, 'qwen/qwen3.8-max');
  assert.equal(r.outputTokens, 5);
});

test('a "model" mention inside content is not taken as the served model', () => {
  const x = new CostExtractor();
  // No top-level model on this chunk; the content merely talks about one, with
  // a value the slug shape refuses (spaces, punctuation).
  x.feed(Buffer.from('data: {"id":"gen-1","choices":[{"delta":{"content":"the \\"model\\": \\"is a fine one, honestly\\""}}]}\n\n'));
  assert.equal(x.finish().model, undefined);
});

// ── the provider OpenRouter routed to ────────────────────────────────────

const usageChunk = (extra) =>
  chunk({ id: 'gen-1', model: 'openai/gpt-4o-mini', choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, cost: 0.001 }, ...extra });

test('provider: captured from the usage chunk of a stream', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-1', provider: 'OpenAI', choices: [{ delta: { content: 'hi' } }] }));
  x.feed(usageChunk({ provider: 'OpenAI' }));
  assert.equal(x.finish().provider, 'OpenAI');
});

test('provider: captured from a non-streamed JSON body', () => {
  const x = new CostExtractor();
  x.feed(Buffer.from(JSON.stringify({
    id: 'gen-1', model: 'google/gemini-3-flash', provider: 'Google AI Studio',
    choices: [{ message: { role: 'assistant', content: 'ok' } }],
    usage: { prompt_tokens: 3, completion_tokens: 1 },
  })));
  assert.equal(x.finish().provider, 'Google AI Studio');
});

test('provider: Responses and Anthropic shapes carry it inside the wrapped object or at the top', () => {
  const r = new CostExtractor();
  r.feed(chunk({ type: 'response.completed', response: { id: 'gen-2', model: 'm', provider: 'Azure', usage: { input_tokens: 2, output_tokens: 3 } } }));
  assert.equal(r.finish().provider, 'Azure');
  const r2 = new CostExtractor();
  r2.feed(chunk({ type: 'response.completed', provider: 'OpenAI', response: { id: 'gen-2', model: 'm', usage: { input_tokens: 2, output_tokens: 3 } } }));
  assert.equal(r2.finish().provider, 'OpenAI');
  const a = new CostExtractor();
  a.feed(chunk({ type: 'message_start', message: { id: 'gen-3', model: 'm', usage: { input_tokens: 0 }, provider: 'Google' } }));
  assert.equal(a.finish().provider, 'Google');
});

test('provider: absent when no usage-bearing frame names one', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-1', provider: 'OpenAI', choices: [{ delta: { content: 'hi' } }] })); // not a usage frame
  x.feed(usageChunk({}));
  assert.equal(x.finish().provider, undefined);
  const y = new CostExtractor();
  y.feed(chunk({ id: 'gen-1', choices: [{ delta: { content: 'hi' } }] }));
  assert.equal(y.finish().provider, undefined);
});

test('provider: too long, a bad charset or a non-string is dropped', () => {
  for (const provider of [
    'x'.repeat(65),
    'Open<script>AI',
    'OpenAI\n',
    'Provider: "quoted"',
    'naïve',
    '',
    42,
    { name: 'OpenAI' },
    ['OpenAI'],
    null,
  ]) {
    const x = new CostExtractor();
    x.feed(usageChunk({ provider }));
    assert.equal(x.finish().provider, undefined, `accepted ${JSON.stringify(provider)}`);
  }
});

test('provider: the accepted shape — word chars, spaces and . ( ) / -, up to 64', () => {
  for (const ok of ['OpenAI', 'Amazon Bedrock', 'Google AI Studio', 'Together (lite)', 'Fireworks/Serverless', 'Novita.ai', 'x'.repeat(64), 'deep_infra-2']) {
    assert.equal(providerName(ok), ok);
  }
  const x = new CostExtractor();
  x.feed(usageChunk({ provider: 'Amazon Bedrock' }));
  assert.equal(x.finish().provider, 'Amazon Bedrock');
});

test('provider: capture does not disturb the billing numbers', () => {
  const x = new CostExtractor();
  x.feed(usageChunk({ provider: 'x'.repeat(200) }));
  const r = x.finish();
  assert.equal(r.provider, undefined);
  assert.equal(r.inputTokens, 3);
  assert.equal(r.outputTokens, 5);
  assert.equal(r.totalCost, 0.001);
});

// ── Fireworks on Foundry (Azure) ────────────────────────────────────────

test('a Foundry stream reports the catalog model, cached and reasoning tokens from its final usage frame', () => {
  // Captured 2026-10-08 from ppq-foundry.services.ai.azure.com /openai/v1 with
  // stream_options.include_usage: every chunk carries `usage: null` and the
  // catalog id as `model`; the last frame has empty choices and both the
  // completion_tokens_details and output_tokens_details spellings. No cost
  // field — hp prices the tokens.
  const x = new CostExtractor();
  x.feed(chunk({ id: 'chatcmpl-df03', object: 'chat.completion.chunk', model: 'FW-DeepSeek-V4-Pro', choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null, raw_output: null }], usage: null }));
  x.feed(chunk({ id: 'chatcmpl-df03', object: 'chat.completion.chunk', model: 'FW-DeepSeek-V4-Pro', choices: [{ index: 0, delta: { reasoning_content: 'We' }, finish_reason: null, raw_output: null }], usage: null }));
  x.feed(chunk({ id: 'chatcmpl-df03', object: 'chat.completion.chunk', model: 'FW-DeepSeek-V4-Pro', choices: [{ index: 0, delta: { content: '391' }, finish_reason: 'stop', raw_output: null }], usage: null }));
  x.feed(chunk({
    id: 'chatcmpl-df03', object: 'chat.completion.chunk', model: 'FW-DeepSeek-V4-Pro', choices: [],
    usage: {
      prompt_tokens: 2512, total_tokens: 2517, completion_tokens: 101,
      prompt_tokens_details: { cached_tokens: 2511 },
      completion_tokens_details: { reasoning_tokens: 98 },
      output_tokens_details: { reasoning_tokens: 98 },
    },
  }));
  x.feed(Buffer.from('data: [DONE]\n\n'));
  const r = x.finish();
  assert.equal(r.model, 'FW-DeepSeek-V4-Pro');
  // Only OpenRouter's `gen-` ids are kept as generation ids; Foundry's
  // `chatcmpl-` id is dropped exactly as Fireworks direct's is.
  assert.equal(r.generationId, undefined);
  assert.equal(r.inputTokens, 2512);
  assert.equal(r.outputTokens, 101);
  assert.equal(r.cacheReadTokens, 2511);
  assert.equal(r.reasoningTokens, 98);
  assert.equal(r.totalCost, 0);
  assert.equal(r.provider, undefined);
});

// ── is_byok on the settle (horse-power #1088; Oct 17-19 security reports) ────

test('isByok: a BYOK usage frame marks the result, and the cost is the upstream inference cost', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-1', model: 'm', choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, is_byok: true, cost: 0.9, cost_details: { upstream_inference_cost: 0.5 } } }));
  const r = x.finish();
  assert.equal(r.isByok, true);
  assert.equal(r.totalCost, 0.5);
});

test('isByok: a usage frame without the flag is explicitly not BYOK (its cost is OpenRouter’s, Exa included)', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-1', model: 'm', choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, cost: 0.001 } }));
  assert.equal(x.finish().isByok, false);
});

test('isByok: a BYOK flag without a usable upstream cost bills OpenRouter’s cost and is NOT BYOK (the branch, not the flag)', () => {
  // hp's streamParser falls back to `cost` when upstream_inference_cost is
  // absent or 0; that cost carries the Exa charge, so the fee must not stack.
  const absent = new CostExtractor();
  absent.feed(chunk({ id: 'gen-1', model: 'm', choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, is_byok: true, cost: 0.004 } }));
  assert.equal(absent.finish().totalCost, 0.004);
  assert.equal(absent.finish().isByok, false);
  const zero = new CostExtractor();
  zero.feed(chunk({ id: 'gen-1', model: 'm', choices: [], usage: { prompt_tokens: 3, completion_tokens: 5, is_byok: true, cost: 0.004, cost_details: { upstream_inference_cost: 0 } } }));
  assert.equal(zero.finish().totalCost, 0.004);
  assert.equal(zero.finish().isByok, false);
});

test('isByok: undefined until a usage frame has been read (an aborted stream says nothing)', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-1', model: 'm', choices: [{ delta: { content: 'hi' } }] }));
  assert.equal(x.finish().isByok, undefined);
  // Anthropic’s message_start carries ids only, not a cost regime.
  const y = new CostExtractor();
  y.feed(chunk({ type: 'message_start', message: { id: 'gen-2', model: 'm', usage: { input_tokens: 3 } } }));
  assert.equal(y.finish().isByok, undefined);
});

// ── a line past MAX_LINE_CHARS (a large non-stream body) ─────────────────

/** A non-stream chat body whose content alone is `chars` long. */
function bigBody(chars, content = 'x') {
  return JSON.stringify({
    id: 'gen-big',
    provider: 'OpenAI',
    model: 'openai/gpt-4o-mini',
    choices: [{ message: { role: 'assistant', content: content.repeat(Math.ceil(chars / content.length)).slice(0, chars) } }],
    usage: { prompt_tokens: 11, completion_tokens: 2222, cost: 0.0042, prompt_tokens_details: { cached_tokens: 3 } },
  });
}

/** Feeds `text` in `size`-char chunks. */
function feedChunked(x, text, size = 64 * 1024) {
  for (let i = 0; i < text.length; i += size) x.feed(Buffer.from(text.slice(i, i + size)));
}

test('a body past the line bound reads the same as one parsed whole', () => {
  const body = bigBody(MAX_LINE_CHARS * 3);
  const whole = new CostExtractor();
  whole._line(body);
  const x = new CostExtractor();
  feedChunked(x, body);
  assert.deepEqual(x.finish(), whole.result);
  assert.equal(x.result.outputTokens, 2222);
  assert.equal(x.result.generationId, 'gen-big');
  assert.equal(x.result.provider, providerName('OpenAI'));
});

test('a body past the line bound is never buffered whole', () => {
  const body = bigBody(MAX_LINE_CHARS * 10);
  const x = new CostExtractor();
  let peak = 0;
  for (let i = 0; i < body.length; i += 64 * 1024) {
    x.feed(Buffer.from(body.slice(i, i + 64 * 1024)));
    peak = Math.max(peak, x.buffer.length + (x.longLine ? x.longLine.head.length + x.longLine.tail.length : 0));
  }
  assert.ok(peak <= MAX_LINE_CHARS + 64 * 1024, `peak ${peak}`);
  assert.equal(x.finish().outputTokens, 2222);
});

test('a "usage" written inside an over-long content is not read as the usage frame', () => {
  const fake = '"usage": {"prompt_tokens": 1, "completion_tokens": 999999} ';
  const body = bigBody(MAX_LINE_CHARS * 2, fake);
  const x = new CostExtractor();
  feedChunked(x, body);
  assert.equal(x.finish().outputTokens, 2222);
});

test('an over-long line without a usage frame still yields what its head names', () => {
  const body = JSON.stringify({ id: 'gen-big', model: 'openai/gpt-4o-mini', choices: [{ message: { content: 'y'.repeat(MAX_LINE_CHARS * 2) } }] });
  const x = new CostExtractor();
  feedChunked(x, body + '\n');
  const r = x.finish();
  assert.equal(r.generationId, 'gen-big');
  assert.equal(r.model, 'openai/gpt-4o-mini');
  assert.equal(r.outputTokens, 0);
});

test('lines after an over-long one are read normally', () => {
  const x = new CostExtractor();
  feedChunked(x, 'data: ' + JSON.stringify({ id: 'gen-1', choices: [{ delta: { content: 'z'.repeat(MAX_LINE_CHARS * 2) } }] }) + '\n\n');
  x.feed(usageChunk());
  assert.equal(x.finish().outputTokens, 5);
});

test('#459 the service_tier OpenRouter echoes is captured from any chunk and reported on the result', () => {
  const x = new CostExtractor();
  x.feed(Buffer.from('data: {"id":"gen-1","model":"google/gemini-3.8-flash","provider":"Google","service_tier":"flex","choices":[{"delta":{"content":"hi"}}]}\n\n'));
  assert.equal(x.result.serviceTier, 'flex');
  x.feed(Buffer.from('data: {"id":"gen-1","model":"google/gemini-3.8-flash","provider":"Google","service_tier":"flex","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":87,"cost":0}}\n\n'));
  assert.equal(x.result.serviceTier, 'flex');
  assert.equal(x.result.provider, 'Google');
  const none = new CostExtractor();
  none.feed(Buffer.from('data: {"id":"gen-2","model":"m","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n'));
  assert.equal(none.result.serviceTier, undefined);
  const junk = new CostExtractor();
  junk.feed(Buffer.from('data: {"id":"gen-3","model":"m","service_tier":"turbo","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n'));
  assert.equal(junk.result.serviceTier, undefined, 'only documented tiers are reported');
});

test('Abliteration AI: the searches the provider reports are read from the usage frame, streamed or not', () => {
  // The streamed shape, captured 2026-11-25: the count rides the final
  // `choices: []` usage frame, after the comment lines the provider emits.
  const x = new CostExtractor();
  x.feed(Buffer.from(': abliteration-activity web_search.started\n\n: abliteration-activity web_search.completed\n\n'));
  x.feed(chunk({ id: 'chatcmpl-9', object: 'chat.completion.chunk', model: 'abliterated-model', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }));
  x.feed(chunk({
    id: 'chatcmpl-9', object: 'chat.completion.chunk', model: 'abliterated-model', choices: [],
    usage: {
      prompt_tokens: 9079, completion_tokens: 477, total_tokens: 9556,
      prompt_tokens_details: { cached_tokens: 0, created_cache_tokens: 7168 },
      completion_tokens_details: { reasoning_tokens: 379 },
      server_tool_use: { web_search_requests: 3 },
    },
  }));
  x.feed(Buffer.from('data: [DONE]\n\n'));
  const r = x.finish();
  assert.equal(r.webSearchRequests, 3);
  assert.equal(r.inputTokens, 9079);
  assert.equal(r.outputTokens, 477);

  // One JSON body.
  const json = new CostExtractor();
  json.feed(Buffer.from(JSON.stringify({ id: 'chatcmpl-8', model: 'abliterated-model', choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, server_tool_use: { web_search_requests: 1 } } })));
  assert.equal(json.finish().webSearchRequests, 1);

  // No search ran: nothing is reported. A count that is not a whole,
  // non-negative number is not a count.
  for (const usage of [
    { prompt_tokens: 5, completion_tokens: 1 },
    { prompt_tokens: 5, completion_tokens: 1, server_tool_use: { web_search_requests: -1 } },
    { prompt_tokens: 5, completion_tokens: 1, server_tool_use: { web_search_requests: 1.5 } },
    { prompt_tokens: 5, completion_tokens: 1, server_tool_use: { web_search_requests: '2' } },
  ]) {
    const none = new CostExtractor();
    none.feed(chunk({ id: 'chatcmpl-7', model: 'abliterated-model', choices: [], usage }));
    assert.equal(none.finish().webSearchRequests, undefined, JSON.stringify(usage));
  }
});

// horse-power billing-leak fix: OpenRouter reports its server tools' searches
// in `server_tool_use_details` on chat completions; reading only
// `server_tool_use` left Claude's searches uncounted and unbilled.
test('OpenRouter: the searches its server tool ran are read from server_tool_use_details', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-s1', model: 'anthropic/claude-sonnet-5.5', choices: [{ index: 0, delta: { content: 'hi' } }] }));
  x.feed(chunk({
    id: 'gen-s1', model: 'anthropic/claude-sonnet-5.5', provider: 'Anthropic', choices: [],
    usage: {
      prompt_tokens: 9000, completion_tokens: 900, is_byok: true, cost: 0.0161,
      cost_details: { upstream_inference_cost: 0.0405 },
      server_tool_use_details: { tool_calls_requested: 2, tool_calls_executed: 2, web_search_requests: 2 },
    },
  }));
  const r = x.finish();
  assert.equal(r.webSearchRequests, 2);
  assert.equal(r.isByok, true);
  assert.equal(r.totalCost, 0.0405);
  assert.equal(openRouterSearchCount(r), 2);
  assert.equal(r.serverToolCalls, 2);
  assert.equal(openRouterServerToolCalls(r), 2);
});

// CodeRabbit on horse-power #1498: an engine-less tool runs the workspace's
// Default engine, which may be Claude's own search, billed by Anthropic inside
// the BYOK cost. OpenRouter's `tool_calls_requested` counts only the calls it
// ran itself, so hp charges the fee for those searches alone.
test('serverToolCallsOf: the tool calls OpenRouter ran itself, 0 when only a native search ran', () => {
  assert.equal(serverToolCallsOf({ server_tool_use_details: { tool_calls_requested: 2, tool_calls_executed: 2, web_search_requests: 2 } }), 2);
  assert.equal(serverToolCallsOf({ server_tool_use_details: { web_search_requests: 2 } }), 0, 'native search: a count, no OpenRouter tool call');
  assert.equal(serverToolCallsOf({ server_tool_use_details: { web_search_requests: 2, tool_calls_requested: 2, tool_calls_executed: -1 } }), 0);
  assert.equal(serverToolCallsOf({ server_tool_use: { web_search_requests: 1, tool_calls_requested: 1, tool_calls_executed: 1 } }), 1, 'Messages keeps the counters in Anthropic\'s object');
  for (const usage of [null, undefined, {}, { server_tool_use: null }, { server_tool_use_details: null }]) {
    assert.equal(serverToolCallsOf(usage), undefined, JSON.stringify(usage));
  }
});

// #559 review: a call refused after `max_uses` is requested but never runs,
// so OpenRouter charges no search for it.
test('serverToolCallsOf: only the calls that executed, never the requested count in their place', () => {
  // 2 Exa searches ran, 1 more was refused, and 1 native search ran beside them.
  assert.equal(serverToolCallsOf({ server_tool_use_details: { web_search_requests: 3, tool_calls_requested: 3, tool_calls_executed: 2 } }), 2);
  assert.equal(serverToolCallsOf({ server_tool_use: { web_search_requests: 2, tool_calls_requested: 2, tool_calls_executed: 1 } }), 1, 'the Messages object too');
  assert.equal(serverToolCallsOf({ server_tool_use_details: { web_search_requests: 2, tool_calls_requested: 2, tool_calls_executed: 0 } }), 0, 'nothing executed is a real 0');
  assert.equal(serverToolCallsOf({ server_tool_use_details: { web_search_requests: 2, tool_calls_requested: 2 } }), 0, 'no executed count: no fee, not a guess from the requested one');
  for (const bad of [-1, 1.5, '2', null]) {
    assert.equal(serverToolCallsOf({ server_tool_use_details: { tool_calls_requested: 2, tool_calls_executed: bad } }), 0, `executed ${JSON.stringify(bad)}`);
  }
});

test('openRouterServerToolCalls: the settle rule of openRouterSearchCount', () => {
  const native = new CostExtractor();
  native.feed(chunk({ id: 'gen-n', model: 'anthropic/claude-sonnet-5.5', choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, is_byok: true, cost: 0.0001, cost_details: { upstream_inference_cost: 0.002 }, server_tool_use_details: { web_search_requests: 3 } } }));
  const r = native.finish();
  assert.equal(openRouterSearchCount(r), 3);
  assert.equal(openRouterServerToolCalls(r), 0, 'the provider ran them: none were OpenRouter\'s');
  const plain = new CostExtractor();
  plain.feed(chunk({ id: 'gen-p', model: 'anthropic/claude-sonnet-5.5', choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, cost: 0.001 } }));
  assert.equal(openRouterServerToolCalls(plain.finish()), 0);
  const aborted = new CostExtractor();
  aborted.feed(chunk({ id: 'gen-a', model: 'anthropic/claude-sonnet-5.5', choices: [{ index: 0, delta: { content: 'hi' } }] }));
  assert.equal(openRouterServerToolCalls(aborted.finish()), undefined);
  assert.equal(openRouterServerToolCalls(undefined), undefined);
});

test('webSearchRequestsOf: OpenRouter\'s field wins, a malformed one falls back, nothing usable is undefined', () => {
  assert.equal(webSearchRequestsOf({ server_tool_use_details: { web_search_requests: 4 }, server_tool_use: { web_search_requests: 1 } }), 4);
  assert.equal(webSearchRequestsOf({ server_tool_use_details: { web_search_requests: -1 }, server_tool_use: { web_search_requests: 1 } }), 1);
  for (const usage of [null, undefined, {}, { server_tool_use: null }, { server_tool_use_details: null }, { server_tool_use_details: { web_search_requests: '2' } }]) {
    assert.equal(webSearchRequestsOf(usage), undefined, JSON.stringify(usage));
  }
});

test('openRouterSearchCount: 0 for a usage frame without a count, undefined without a usage frame', () => {
  const x = new CostExtractor();
  x.feed(chunk({ id: 'gen-s2', model: 'anthropic/claude-sonnet-5.5', choices: [], usage: { prompt_tokens: 5, completion_tokens: 1, cost: 0.001 } }));
  assert.equal(openRouterSearchCount(x.finish()), 0, 'OpenRouter omits the object when no server-side search ran');
  const aborted = new CostExtractor();
  aborted.feed(chunk({ id: 'gen-s3', model: 'anthropic/claude-sonnet-5.5', choices: [{ index: 0, delta: { content: 'hi' } }] }));
  assert.equal(openRouterSearchCount(aborted.finish()), undefined, 'no usage frame: unknown, never a guessed 0');
  assert.equal(openRouterSearchCount(undefined), undefined);
});

test('a non-zero upstream cost is reported as-is', () => {
  const x = new CostExtractor({ exactCost: true });
  x.feed(chunk({ id: 'gen-1', model: 'vendor/paid-a', choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.0004 } }));
  assert.equal(x.finish().totalCost, 0.0004);
});

test('exactCost: a :free slug at cost 0 reports 0, not the nominal line', () => {
  const frame = { id: 'gen-1', model: 'vendor/a:free', choices: [], usage: { prompt_tokens: 1000, completion_tokens: 500, cost: 0 } };
  const exact = new CostExtractor({ exactCost: true });
  exact.feed(chunk(frame));
  assert.equal(exact.finish().totalCost, 0);
  const nominal = new CostExtractor();
  nominal.feed(chunk(frame));
  assert.ok(nominal.finish().totalCost > 0);
});

test('the one-hour share of a cache write is read from either wire', () => {
  const frame = (usage) => Buffer.from('data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', model: 'm', choices: [], usage }) + '\n\n');
  // Anthropic's additive usage, as the Messages-to-chat translator synthesizes it.
  const a = new CostExtractor();
  a.feed(frame({ input_tokens: 3, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 12, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 8 } }));
  assert.equal(a.finish().cacheWriteTokens, 12);
  assert.equal(a.finish().cacheWrite1hTokens, 8);
  // The chat wire's field.
  const v = new CostExtractor();
  v.feed(frame({ prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 60, cache_creation_1h_input_tokens: 60 } }));
  assert.equal(v.finish().cacheWrite1hTokens, 60);
  // No split, or a malformed one: nothing reported.
  const n = new CostExtractor();
  n.feed(frame({ prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 60, cache_creation_1h_input_tokens: -1 } }));
  assert.equal(n.finish().cacheWrite1hTokens, undefined);
});
