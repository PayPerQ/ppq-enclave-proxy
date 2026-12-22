// The pure parts of the in-enclave /v1/messages route (#275): what the
// handler reads off a body, what hp is told about its size, what the settle
// is built from, and the error shape a Messages client can parse.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MESSAGES_ENDPOINT,
  MessagesUsageExtractor,
  anthropicErrorBody,
  anthropicErrorTypeFor,
  anthropicFirstPartyId,
  applyMessagesFreeModelStrip,
  applyMessagesToolStrip,
  applyMessagesSafetyIdentifier,
  MESSAGES_DIALECT,
  measureMessagesInput,
  messagesStreamErrorFrame,
  messagesUsage,
  projectCountTokensBody,
  toChatShapeForMeasure,
  validateMessagesRequest,
} from '../src/messages.mjs';

const ok = (body) => validateMessagesRequest(body);
const minimal = { model: 'anthropic/claude-sonnet-4.6', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] };

test('validate: a minimal Messages body is accepted and only the handler’s fields are read', () => {
  const r = ok({ ...minimal, metadata: { user_id: 'x' }, temperature: 0.2, stream: true });
  assert.equal(r.kind, 'ok');
  assert.deepEqual(r.value, { model: 'anthropic/claude-sonnet-4.6', max_tokens: 64, stream: true });
  assert.equal(ok(minimal).value.stream, false, 'stream defaults to false');
});

test('validate: the fields the handler relies on are each required in their shape', () => {
  const field = (body) => { const r = ok(body); assert.equal(r.kind, 'invalid'); return r.error.field; };
  assert.equal(field(null), 'body');
  assert.equal(field('[]'), 'body');
  assert.equal(field({ ...minimal, model: '' }), 'model');
  assert.equal(field({ ...minimal, max_tokens: undefined }), 'max_tokens');
  assert.equal(field({ ...minimal, max_tokens: 0 }), 'max_tokens');
  assert.equal(field({ ...minimal, max_tokens: '64' }), 'max_tokens');
  assert.equal(field({ ...minimal, messages: [] }), 'messages');
  assert.equal(field({ ...minimal, messages: [{ content: 'x' }] }), 'messages.0.role');
  assert.equal(field({ ...minimal, messages: [{ role: '', content: 'x' }] }), 'messages.0.role');
  assert.equal(field({ ...minimal, messages: [{ role: 7, content: 'x' }] }), 'messages.0.role');
  assert.equal(field({ ...minimal, messages: [{ role: 'user', content: 5 }] }), 'messages.0.content');
  assert.equal(field({ ...minimal, system: 5 }), 'system');
  assert.equal(field({ ...minimal, stream: 'yes' }), 'stream');
});

test('validate: a system-role entry inside messages passes — OpenRouter folds it in, as the horse-power route did (#282)', () => {
  const r = ok({ ...minimal, messages: [{ role: 'user', content: 'hello' }, { role: 'system', content: 'be terse' }, { role: 'user', content: 'hi' }] });
  assert.equal(r.kind, 'ok');
});

test('validate: content blocks and a system array pass', () => {
  const r = ok({
    ...minimal,
    system: [{ type: 'text', text: 'be brief' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'found it' }] },
    ],
  });
  assert.equal(r.kind, 'ok');
});

test('measure: system, blocks, tools and media are projected the way the chat measure counts them', () => {
  const shape = toChatShapeForMeasure({
    system: 'be brief',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(4000) } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'lookup', input: { q: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'found it' }] }] },
      { role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'QUJDRA==' } }] },
    ],
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
  });
  assert.equal(shape.messages[0].role, 'system');
  assert.equal(shape.messages[0].content, 'be brief');
  // The image carries no bytes into the text count; the document carries its base64 as a file part.
  assert.deepEqual(shape.messages[1].content[1], { type: 'image' });
  assert.equal(shape.messages[4].content[0].type, 'file');
  assert.equal(shape.messages[4].content[0].file.file_data, 'QUJDRA==');
  // tool_use input and tool_result content are text the model reads.
  assert.match(shape.messages[2].content[0].text, /lookup/);
  assert.match(shape.messages[3].content[0].text, /found it/);
  assert.equal(shape.tools.length, 1);
});

test('measure: the fields hp bounds spend with, over the Anthropic body', async () => {
  const m = await measureMessagesInput({
    system: 'be brief',
    messages: [
      { role: 'user', content: 'Explain the enclave in one sentence.' },
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(4000) } }] },
      { role: 'user', content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'QUJDRA==' } }] },
    ],
  });
  assert.equal(m.endpoint, MESSAGES_ENDPOINT);
  assert.equal(m.message_count, 3, 'the caller’s messages, not the synthetic system one');
  assert.equal(m.image_parts, 1);
  assert.equal(m.file_bytes, 4);
  assert.equal(m.audio_bytes, 0);
  assert.ok(m.input_bytes > 100);
  assert.ok(Number.isInteger(m.input_tokens_o200k) && m.input_tokens_o200k > 10, `tokenized: ${m.input_tokens_o200k}`);
  assert.ok(m.input_tokens_o200k < 200, 'the 4000-char image payload was not counted as text');
});

test('measure: never throws on a malformed body', async () => {
  const m = await measureMessagesInput({ messages: 'nope', system: { bad: true } });
  assert.equal(m.message_count, 0);
  assert.equal(m.endpoint, MESSAGES_ENDPOINT);
});

test('usage (non-streaming): OpenRouter’s Messages body, additive cache buckets kept', () => {
  const u = messagesUsage({
    id: 'gen-1790000000-abc',
    type: 'message',
    model: 'anthropic/claude-sonnet-4.6',
    stop_reason: 'end_turn',
    usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 104, cache_creation_input_tokens: 0, cost: 0.00031 },
  });
  assert.deepEqual(u, {
    inputTokens: 12, outputTokens: 5, cacheReadTokens: 104, cacheWriteTokens: 0,
    totalCost: 0.00031, costReported: true, isByok: false, generationId: 'gen-1790000000-abc',
    servedModel: 'anthropic/claude-sonnet-4.6', stopReason: 'end_turn', provider: undefined,
  });
  assert.equal(messagesUsage(null).costReported, false);
  assert.equal(messagesUsage({ id: 'msg_123', usage: { input_tokens: 1 } }).generationId, '', 'only gen- ids are OpenRouter generation ids');
});

const sse = (ev) => `data: ${JSON.stringify(ev)}\n`;

test('usage (streamed): message_start carries input + cache, message_delta carries output + stop + cost; later silence never zeroes earlier numbers', () => {
  const x = new MessagesUsageExtractor();
  const lines = [
    'event: message_start',
    sse({ type: 'message_start', message: { id: 'gen-1773075693-jw8S', type: 'message', role: 'assistant', content: [], model: 'anthropic/claude-sonnet-4.6', stop_reason: null, usage: { input_tokens: 2500, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 2000 } } }),
    sse({ type: 'ping' }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7, cost: 0.0042, cost_details: { upstream_inference_cost: null } } }),
    sse({ type: 'message_stop' }),
    'data: [DONE]',
  ];
  for (const l of lines) x.feed(l);
  assert.equal(x.completed, true);
  assert.equal(x.terminal, 'message_stop');
  assert.deepEqual(x.result, {
    inputTokens: 2500, outputTokens: 7, cacheReadTokens: 2000, cacheWriteTokens: 0,
    totalCost: 0.0042, costReported: true, isByok: false, generationId: 'gen-1773075693-jw8S',
    servedModel: 'anthropic/claude-sonnet-4.6', stopReason: 'end_turn', provider: undefined,
  });
});

test('usage (streamed): a BYOK generation bills the upstream inference cost', () => {
  const x = new MessagesUsageExtractor();
  x.feed(sse({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 3 } } }));
  x.feed(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2, is_byok: true, cost: 0, cost_details: { upstream_inference_cost: 0.5 } } }));
  x.feed(sse({ type: 'message_stop' }));
  assert.equal(x.result.totalCost, 0.5);
  assert.equal(x.result.isByok, true);
});

test('isByok: false once a cost is reported without the flag, undefined while no cost has been read (horse-power #1088)', () => {
  assert.equal(messagesUsage({ id: 'gen-1', usage: { input_tokens: 1, output_tokens: 1, cost: 0.0001 } }).isByok, false);
  assert.equal(messagesUsage({ id: 'gen-1', usage: { input_tokens: 1, output_tokens: 1 } }).isByok, undefined, 'no cost, no regime');
  const x = new MessagesUsageExtractor();
  x.feed(sse({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 3 } } }));
  assert.equal(x.result.isByok, undefined, 'message_start carries no cost');
  x.feed(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2, cost: 0.0002 } }));
  assert.equal(x.result.isByok, false);
  // A BYOK flag without an upstream cost bills OpenRouter's `cost` (Exa included): not BYOK.
  const flagOnly = messagesUsage({ id: 'gen-1', usage: { input_tokens: 1, output_tokens: 1, is_byok: true, cost: 0.004 } });
  assert.equal(flagOnly.totalCost, 0.004); assert.equal(flagOnly.isByok, false);
});

test('provider (non-streaming): OpenRouter’s serving sub-provider is read off the body (#2892)', () => {
  assert.equal(messagesUsage({ id: 'gen-1', model: 'moonshotai/kimi-k3', provider: 'Fireworks', usage: { input_tokens: 1 } }).provider, 'Fireworks');
  assert.equal(messagesUsage({ id: 'gen-1', usage: { input_tokens: 1 } }).provider, undefined, 'absent stays undefined');
  assert.equal(messagesUsage(null).provider, undefined);
});

test('provider (streamed): message_start.message.provider is the source; a top-level event provider is the fallback (#2892)', () => {
  const nested = new MessagesUsageExtractor();
  nested.feed(sse({ type: 'message_start', provider: 'Ignored', message: { id: 'gen-1', model: 'moonshotai/kimi-k3', provider: 'Fireworks', usage: { input_tokens: 3 } } }));
  assert.equal(nested.result.provider, 'Fireworks', 'the message object wins over the event');

  const topLevel = new MessagesUsageExtractor();
  topLevel.feed(sse({ type: 'message_start', provider: 'DeepInfra', message: { model: 'm', usage: { input_tokens: 3 } } }));
  assert.equal(topLevel.result.provider, 'DeepInfra');

  const late = new MessagesUsageExtractor();
  late.feed(sse({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 3 } } }));
  late.feed(sse({ type: 'message_delta', provider: 'Together', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }));
  late.feed(sse({ type: 'message_stop' }));
  assert.equal(late.result.provider, 'Together', 'a provider first seen on message_delta still counts');
});

test('provider (streamed): later events silent on the provider never erase it (#2892)', () => {
  const x = new MessagesUsageExtractor();
  x.feed(sse({ type: 'message_start', message: { model: 'm', provider: 'Fireworks', usage: { input_tokens: 3 } } }));
  x.feed(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }));
  x.feed(sse({ type: 'message_delta', provider: null, usage: { output_tokens: 2 } }));
  x.feed(sse({ type: 'message_stop', provider: 42 }));
  assert.equal(x.result.provider, 'Fireworks');
  assert.equal(x.completed, true);
});

test('provider: only a plausible provider name reaches the settle (#2892)', () => {
  for (const bad of [42, null, {}, ['Fireworks'], '', 'x'.repeat(65), 'Fire<script>', 'a\nb']) {
    assert.equal(messagesUsage({ provider: bad }).provider, undefined, `JSON: ${JSON.stringify(bad)}`);
    const x = new MessagesUsageExtractor();
    x.feed(sse({ type: 'message_start', message: { provider: bad } }));
    assert.equal(x.result.provider, undefined, `stream: ${JSON.stringify(bad)}`);
  }
  assert.equal(messagesUsage({ provider: 'Google AI Studio' }).provider, 'Google AI Studio');
});

test('usage (streamed): an error event or a stream cut before message_stop is a failed generation', () => {
  const errored = new MessagesUsageExtractor();
  errored.feed(sse({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 3 } } }));
  errored.feed(sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
  errored.feed(sse({ type: 'message_stop' })); // ignored after the error
  assert.equal(errored.terminal, 'error');
  assert.equal(errored.completed, false);
  assert.equal(errored.errorMessage, 'Overloaded');

  const cut = new MessagesUsageExtractor();
  cut.feed(sse({ type: 'message_start', message: { model: 'm', usage: { input_tokens: 3 } } }));
  cut.feed('data: not json');
  cut.feed('');
  assert.equal(cut.terminal, null);
  assert.equal(cut.completed, false);
  assert.equal(cut.result.inputTokens, 3);
  assert.equal(cut.result.outputTokens, 0, 'message_start’s placeholder output count is not kept');
});

test('error shape: Anthropic’s own, with the type the status maps to', () => {
  assert.deepEqual(anthropicErrorBody('authentication_error', 'Missing credentials'), {
    type: 'error', error: { type: 'authentication_error', message: 'Missing credentials' },
  });
  assert.equal(anthropicErrorTypeFor(400), 'invalid_request_error');
  assert.equal(anthropicErrorTypeFor(401), 'authentication_error');
  assert.equal(anthropicErrorTypeFor(402), 'permission_error');
  assert.equal(anthropicErrorTypeFor(429), 'rate_limit_error');
  assert.equal(anthropicErrorTypeFor(502), 'api_error');
  const frame = messagesStreamErrorFrame();
  assert.match(frame, /^event: error\ndata: \{"type":"error","error":\{"type":"api_error","message":"upstream error"\}\}\n\n$/);
});

test('count_tokens: only the count-bearing fields are forwarded, model pinned', () => {
  const body = projectCountTokensBody(
    { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }], system: 's', tools: [{ name: 't' }], max_tokens: 10, metadata: { user_id: 'u' }, stream: true, thinking: { type: 'enabled', budget_tokens: 1024 } },
    'claude-sonnet-4-6-20260301',
  );
  assert.deepEqual(Object.keys(body).sort(), ['messages', 'model', 'system', 'thinking', 'tools']);
  assert.equal(body.model, 'claude-sonnet-4-6-20260301');
  assert.deepEqual(projectCountTokensBody(null, 'm'), { model: 'm' });
});

// Source pins on server.mjs's messagesRequest: the sealing-failure path drains
// the upstream through the same pump and settles through settleNow, so both
// must exist before the first `await` that can fail (CodeRabbit on #276).
test('source pin: in relayDialectRequest the upstream end handler schedules res.end() only after the error frame is queued', async () => {
  // On a sealed response writeOut queues on writeChain; an end scheduled
  // ahead of the cut-stream frame would drop it (CodeRabbit on #281).
  const { readFileSync } = await import('node:fs');
  const SRC = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const fn = SRC.slice(SRC.indexOf('async function relayDialectRequest('), SRC.indexOf('async function handleCountTokens('));
  const endHandler = fn.slice(fn.indexOf("upRes.on('end', () => {"), fn.indexOf("upRes.on('error', (e) => {"));
  const frameAt = endHandler.indexOf('writeOut(Buffer.from(d.streamErrorFrame(), ');
  assert.ok(frameAt > 0, 'the end handler writes the in-band error frame');
  assert.equal(endHandler.indexOf('writeChain.then(() => res.end())'), -1, 'no end scheduled ahead of the frame');
  const ends = [...endHandler.matchAll(/endAfterWrites\(\);/g)].map((m) => m.index);
  assert.equal(ends.length, 2, 'one end for the client-gone return, one after the branches');
  assert.ok(ends[1] > frameAt, 'the branch-level end is scheduled after the frame write');
});

test('source pin: in relayDialectRequest the pump and settleNow are defined before sealing can fail', async () => {
  const { readFileSync } = await import('node:fs');
  const SRC = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const fn = SRC.slice(SRC.indexOf('async function relayDialectRequest('), SRC.indexOf('async function handleCountTokens('));
  // The served path's assignment (not the refused path's `const respEnc = …`).
  const sealAt = fn.search(/\n\s*respEnc = await ehbpRecipient\.responseEncryptor\(/);
  assert.ok(sealAt > 0);
  for (const decl of ['const feedLines = ', 'const decoder = new TextDecoder()', 'let jsonBody = ', 'async function drainForSettle()', 'const settleNow = ()']) {
    const at = fn.indexOf(decl);
    assert.ok(at > 0 && at < sealAt, `${decl} is declared before the sealing attempt`);
  }
  // drainForSettle has its own data listener (before); the live one comes after.
  assert.ok(fn.lastIndexOf("upRes.on('data'") > sealAt, 'the live data listener attaches after sealing succeeded');
  // Both readers are the same function, so a JSON answer is kept for its
  // usage block on the drain path as on the live one (CodeRabbit on #276).
  const drain = fn.slice(fn.indexOf('async function drainForSettle()'), fn.indexOf('const settleNow = ()'));
  assert.match(drain, /upRes\.on\('data', readUpstream\)/);
  const live = fn.slice(fn.lastIndexOf("upRes.on('data'"));
  assert.match(live.split('\n').slice(0, 3).join('\n'), /readUpstream\(raw\)/);
});

test('count_tokens: the first-party id comes from hp’s Anthropic candidate, else from the slug, else nothing', () => {
  const direct = [{ provider: 'anthropic', api_style: 'anthropic', upstream_model: 'claude-sonnet-4-6-20260301' }];
  assert.equal(anthropicFirstPartyId('anthropic/claude-sonnet-4.6', direct), 'claude-sonnet-4-6-20260301');
  // No direct row (dev; direct providers off): the undated alias from the slug.
  assert.equal(anthropicFirstPartyId('anthropic/claude-sonnet-4.6', [{ provider: 'openrouter', api_style: 'openai' }]), 'claude-sonnet-4-6');
  assert.equal(anthropicFirstPartyId('anthropic/claude-haiku-4.5:nitro', []), 'claude-haiku-4-5');
  // Anthropic's own form passes through.
  assert.equal(anthropicFirstPartyId('claude-sonnet-4-6', []), 'claude-sonnet-4-6');
  // Not a Claude model: no first-party id.
  assert.equal(anthropicFirstPartyId('openai/gpt-5.5', []), null);
  assert.equal(anthropicFirstPartyId('deepseek/deepseek-v4-flash', []), null);
  assert.equal(anthropicFirstPartyId('', []), null);
});

// Oct 17-19 security reports (saputraginan222): a `document` block whose source
// is text, nested content or a URL lost its payload in the projection and
// measured at ~0 tokens (an 8,045-token document as 26) while the verbatim
// body was billed in full upstream.
test('measure: text, content and url document sources are counted, not dropped', async () => {
  const essay = 'The enclave terminates TLS and opens the seal in measured code. '.repeat(400);
  const control = await measureMessagesInput({
    messages: [{ role: 'user', content: [{ type: 'text', text: essay }] }],
  });
  const asTextDoc = await measureMessagesInput({
    messages: [{ role: 'user', content: [{ type: 'document', title: 'notes', source: { type: 'text', media_type: 'text/plain', data: essay } }] }],
  });
  const asContentDoc = await measureMessagesInput({
    messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'content', content: [{ type: 'text', text: essay }] } }] }],
  });
  assert.ok(control.input_tokens_o200k > 5000, `control: ${control.input_tokens_o200k}`);
  assert.ok(asTextDoc.input_tokens_o200k >= control.input_tokens_o200k, `text source: ${asTextDoc.input_tokens_o200k} vs ${control.input_tokens_o200k}`);
  assert.ok(asTextDoc.input_tokens_o200k <= control.input_tokens_o200k + 40);
  assert.ok(asContentDoc.input_tokens_o200k >= control.input_tokens_o200k, `content source: ${asContentDoc.input_tokens_o200k}`);
  assert.equal(asTextDoc.url_parts, 0);

  const asUrlDoc = await measureMessagesInput({
    messages: [{ role: 'user', content: [{ type: 'document', title: 'remote', source: { type: 'url', url: 'https://example.com/big.pdf' } }] }],
  });
  assert.equal(asUrlDoc.url_parts, 1, 'a URL source is flagged for hp');
  assert.equal(asUrlDoc.file_bytes, 0);

  const shape = toChatShapeForMeasure({
    messages: [{ role: 'user', content: [{ type: 'document', title: 'remote', source: { type: 'url', url: 'https://example.com/big.pdf' } }] }],
  });
  assert.deepEqual(shape.messages[0].content[0], { type: 'file', file: { filename: 'remote', file_url: 'https://example.com/big.pdf' } });
});

// CodeRabbit on #326: a document assembled from content blocks (and a tool
// result) may carry images. Serializing the nested blocks into one JSON string
// turned each image into a few characters of text and `image_parts` never saw
// it; nested blocks are flattened into sibling parts instead.
test('measure: images nested in a content document or a tool result reach image_parts', async () => {
  const nested = [
    { type: 'text', text: 'figure one' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
    { type: 'image', source: { type: 'url', url: 'https://example.com/fig2.png' } },
  ];
  const shape = toChatShapeForMeasure({
    messages: [
      { role: 'user', content: [{ type: 'document', source: { type: 'content', content: nested } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: nested }] },
    ],
  });
  assert.deepEqual(shape.messages[0].content, [{ type: 'text', text: 'figure one' }, { type: 'image' }, { type: 'image' }]);
  assert.deepEqual(shape.messages[1].content, [{ type: 'text', text: 'figure one' }, { type: 'image' }, { type: 'image' }]);
  const m = await measureMessagesInput({
    messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'content', content: nested } }] }],
  });
  assert.equal(m.image_parts, 2);
  assert.ok(m.input_tokens_o200k < 40, `nested images must not be counted as text: ${m.input_tokens_o200k}`);
});

// ── free-model / tool strips in the Messages shape (Oct 17-19 security reports) ──

test('free strip: plugins and every web_search tool go, other tools stay, a choice naming the removed tool goes', () => {
  const body = {
    model: 'ppq/free',
    plugins: [{ id: 'web', max_results: 10 }],
    tools: [
      { type: 'web_search_20250305', name: 'web_search', max_uses: 5 },
      { type: 'openrouter:web_search' },
      { name: 'get_weather', input_schema: { type: 'object' } },
    ],
    tool_choice: { type: 'tool', name: 'web_search' },
  };
  applyMessagesFreeModelStrip(body);
  assert.equal('plugins' in body, false);
  assert.deepEqual(body.tools, [{ name: 'get_weather', input_schema: { type: 'object' } }]);
  assert.equal('tool_choice' in body, false);
});

test('free strip: a tools array emptied by the strip is deleted with its tool_choice; a choice for a kept tool stays', () => {
  const emptied = { tools: [{ type: 'web_search_20250305', name: 'web_search' }], tool_choice: { type: 'any' } };
  applyMessagesFreeModelStrip(emptied);
  assert.equal('tools' in emptied, false);
  assert.equal('tool_choice' in emptied, false);
  const kept = { tools: [{ type: 'web_search_20250305', name: 'web_search' }, { name: 'f', input_schema: {} }], tool_choice: { type: 'tool', name: 'f' } };
  applyMessagesFreeModelStrip(kept);
  assert.deepEqual(kept.tool_choice, { type: 'tool', name: 'f' });
  const untouched = { tools: [{ name: 'f', input_schema: {} }], tool_choice: 'auto' };
  applyMessagesFreeModelStrip(untouched);
  assert.equal(untouched.tools.length, 1);
  assert.equal(untouched.tool_choice, 'auto');
  applyMessagesFreeModelStrip(null);
});

test('tool strip: a non-empty tools array and its tool_choice go; an empty one is left as sent', () => {
  const body = { tools: [{ name: 'f', input_schema: {} }], tool_choice: 'auto' };
  applyMessagesToolStrip(body);
  assert.equal('tools' in body, false);
  assert.equal('tool_choice' in body, false);
  const empty = { tools: [], tool_choice: 'auto' };
  applyMessagesToolStrip(empty);
  assert.deepEqual(empty, { tools: [], tool_choice: 'auto' });
});

test('the dialect object exposes both strips to the relay', () => {
  assert.equal(MESSAGES_DIALECT.applyFreeModelStrip, applyMessagesFreeModelStrip);
  assert.equal(MESSAGES_DIALECT.applyToolStrip, applyMessagesToolStrip);
});

test('identity: metadata.user_id = HMAC(credit) on a body that may reach OpenAI; other metadata kept (horse-power #922)', async () => {
  const { createHmac } = await import('node:crypto');
  const want = createHmac('sha256', 'secret').update('credit-1').digest('hex');
  assert.equal(MESSAGES_DIALECT.applyIdentity, applyMessagesSafetyIdentifier);
  for (const model of ['openai/gpt-5.5', '~openai/gpt-luna-latest', 'openrouter/auto']) {
    const body = { model, max_tokens: 8, messages: [], metadata: { user_id: 'caller', trace: 't' }, user: 'caller', safety_identifier: 'caller' };
    applyMessagesSafetyIdentifier(body, 'credit-1', 'secret');
    assert.deepEqual(body.metadata, { user_id: want, trace: 't' }, model);
    assert.equal('user' in body || 'safety_identifier' in body, false);
  }
  const bare = { model: 'openai/gpt-5.5', max_tokens: 8, messages: [] };
  applyMessagesSafetyIdentifier(bare, 'credit-1', 'secret');
  assert.deepEqual(bare.metadata, { user_id: want });
  const claude = { model: 'anthropic/claude-sonnet-4.6', max_tokens: 8, messages: [], metadata: { user_id: 'caller' } };
  applyMessagesSafetyIdentifier(claude, 'credit-1', 'secret');
  assert.deepEqual(claude.metadata, { user_id: 'caller' });
  const oss = { model: 'openai/gpt-oss-120b', max_tokens: 8, messages: [] };
  applyMessagesSafetyIdentifier(oss, 'credit-1', 'secret');
  assert.equal(oss.metadata, undefined);
  const odd = { model: 'openai/gpt-5.5', max_tokens: 8, messages: [], metadata: 'x', user: 'caller' };
  applyMessagesSafetyIdentifier(odd, 'credit-1', 'secret');
  assert.equal(odd.metadata, 'x');
  assert.equal('user' in odd, false);
  const nul = { model: 'openai/gpt-5.5', max_tokens: 8, messages: [], metadata: null, user: 'caller', safety_identifier: 'caller' };
  applyMessagesSafetyIdentifier(nul, 'credit-1', 'secret');
  assert.deepEqual(nul.metadata, { user_id: want });
  assert.equal('user' in nul || 'safety_identifier' in nul, false);
  const noSecret = { model: 'openai/gpt-5.5', max_tokens: 8, messages: [] };
  applyMessagesSafetyIdentifier(noSecret, 'credit-1', '');
  assert.equal(noSecret.metadata, undefined);
});

// horse-power billing-leak fix: the searches OpenRouter's usage frame counted
// reach the settle's `web_search_calls`, for the per-search fee and the
// Gemini re-price add-back. Messages keeps Anthropic's `server_tool_use`.
test('webSearchRequests: the cumulative count on message_delta, absent while none is reported', () => {
  const x = new MessagesUsageExtractor();
  x.feed(sse({ type: 'message_start', message: { id: 'gen-1', model: 'anthropic/claude-sonnet-5.5', usage: { input_tokens: 3, output_tokens: 1, server_tool_use: null } } }));
  assert.equal(x.result.webSearchRequests, undefined, 'message_start carries server_tool_use: null');
  x.feed(sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9, cost: 0.002, server_tool_use: { web_search_requests: 2 } } }));
  x.feed(sse({ type: 'message_stop' }));
  assert.equal(x.result.webSearchRequests, 2);
  assert.equal(messagesUsage({ id: 'gen-2', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001, server_tool_use: { web_search_requests: 1 } } }).webSearchRequests, 1);
  assert.equal(messagesUsage({ id: 'gen-3', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001 } }).webSearchRequests, undefined);
  // The tool calls OpenRouter ran itself ride beside the count.
  assert.equal(x.result.serverToolCalls, 0, 'a count without tool_calls_requested: the provider searched');
  assert.equal(messagesUsage({ id: 'gen-4', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001, server_tool_use: { web_search_requests: 2, tool_calls_requested: 2, tool_calls_executed: 2 } } }).serverToolCalls, 2);
  assert.equal(messagesUsage({ id: 'gen-5', usage: { input_tokens: 1, output_tokens: 1, cost: 0.001, server_tool_use: null } }).serverToolCalls, undefined);
});

test('messages free strip removes other upstream-run tools', () => {
  const keep = { name: 'f', input_schema: { type: 'object' } };
  const body = { model: 'openrouter/free', tools: [{ type: 'openrouter:web_fetch' }, { type: 'web_fetch_20250910', name: 'web_fetch' }, keep] };
  applyMessagesFreeModelStrip(body);
  assert.deepEqual(body.tools, [keep]);
});

test('the one-hour share of a cache write is read off a Messages usage', () => {
  const x = new MessagesUsageExtractor();
  x.feed('data: ' + JSON.stringify({ type: 'message_start', message: { id: 'msg_1', model: 'claude-opus-5-6', usage: { input_tokens: 2, output_tokens: 1, cache_read_input_tokens: 10, cache_creation_input_tokens: 12, cache_creation: { ephemeral_5m_input_tokens: 4, ephemeral_1h_input_tokens: 8 } } } }));
  x.feed('data: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }));
  assert.equal(x.result.cacheWriteTokens, 12);
  assert.equal(x.result.cacheWrite1hTokens, 8);
  assert.equal(x.result.outputTokens, 7);
});
