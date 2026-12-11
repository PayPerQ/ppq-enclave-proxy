// Claude models on Venice's chat wire (horse-power #1571): the bindings, the
// gate and projection, the chat shaping, and the Messages translation in its
// Claude mode. The route itself is driven in venice-claude-direct.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAUDE_CHAT_WIRE_PROVIDERS,
  claudeReasoningDetails,
  evaluateDirectEligibility,
  projectAllowedFields,
} from '../src/eligibility.mjs';
import { checkBindings, checkProviderBinding, PROVIDER_MODEL_MISMATCH } from '../src/upstreamBinding.mjs';
import {
  buildChatDirectBody,
  candidateToRow,
  MESSAGES_CHAT_TRANSLATED_PROVIDERS,
  VENICE_CLAUDE_PROVIDER,
} from '../src/upstreams.mjs';
import { anthropicUsageFromChat, chatJsonToMessage, ChatToMessagesSse, messagesToChatRequest } from '../src/chatMessages.mjs';
import { MESSAGES_DIALECT } from '../src/messages.mjs';
import { mirrorReasoningLine } from '../src/reasoningMirror.mjs';

const WIRE = 'claude-sonnet-5-5';
const SLUG = 'anthropic/claude-sonnet-5.5';
const candidate = (o = {}) => ({
  provider: 'venice-claude', api_style: 'openai', host: 'api.venice.ai', path: '/api/v1/chat/completions', key_ref: 'venice',
  upstream_model: WIRE, or_slug: SLUG, supports_tools: true, supports_image_input: true, max_images_per_message: 10, zdr: false, ...o,
});
const row = (o = {}) => candidateToRow(candidate(o));
const msgs = [{ role: 'user', content: 'hi' }];
const chat = (payload, c = candidate()) => buildChatDirectBody({ model: SLUG, messages: msgs, ...payload }, c);
const SIGNED = { type: 'reasoning.text', text: 'because', signature: 'sig-abc', format: 'anthropic-claude-v1', index: 0 };

test('bindings: the anthropic/ family reaches Venice as venice-claude only, with a Claude wire id', () => {
  assert.equal(checkProviderBinding(candidate()).allowed, true);
  assert.equal(checkBindings([SLUG, 'claude-sonnet'], 'api.venice.ai', 'venice-claude').allowed, true);
  assert.equal(checkBindings([`~${SLUG}`], 'api.venice.ai', 'venice-claude').allowed, true);
  assert.equal(checkBindings([SLUG], 'api.venice.ai', 'venice').allowed, false, 'not as the uncensored provider');
  assert.equal(checkBindings([SLUG], 'api.venice.ai', undefined).allowed, false);
  assert.equal(checkBindings(['openai/gpt-5.5'], 'api.venice.ai', 'venice-claude').allowed, false, 'another family stays off Venice');
  for (const upstream_model of ['venice-uncensored', 'anthropic/claude-sonnet-5-5', 'Claude-Sonnet', '', undefined]) {
    assert.equal(checkProviderBinding(candidate({ upstream_model })).reason, PROVIDER_MODEL_MISMATCH, String(upstream_model));
  }
  assert.equal(checkProviderBinding(candidate({ key_ref: 'anthropic' })).allowed, false);
  assert.equal(checkProviderBinding(candidate({ host: 'api.anthropic.com' })).allowed, false);
  assert.equal(checkProviderBinding(candidate({ api_style: 'anthropic' })).allowed, false);
});

test('gate: what the next candidate must serve bails here', () => {
  const evalE = (extra) => evaluateDirectEligibility({ payload: { model: SLUG, messages: msgs, ...extra }, path: '/chat/completions', modelSuffixes: [], row: row() });
  assert.deepEqual(evalE({}), { eligible: true });
  assert.equal(evalE({ provider: { zdr: true } }).reason, 'zdr_requested');
  assert.equal(evalE({ plugins: [{ id: 'web' }] }).reason, 'web_search_requires_openrouter');
  assert.equal(evalE({ provider: { data_collection: 'deny' } }).eligible, false);
  for (const provider of [{ only: ['anthropic'] }, { order: ['anthropic'] }, { ignore: ['venice'] }, { ignore: ['Anthropic'] }]) {
    assert.equal(evalE({ provider }).eligible, false, JSON.stringify(provider));
  }
  assert.deepEqual(evalE({ provider: { ignore: ['amazon-bedrock'] } }), { eligible: true });
  assert.deepEqual(evalE({ provider: { only: ['venice-claude'] } }), { eligible: true });
  assert.equal(evalE({ thinking: { type: 'adaptive' } }).reason, 'unsupported_field');
  assert.equal(evalE({ response_format: { type: 'json_schema', json_schema: { name: 'x', schema: {} } } }).reason, 'response_format_unsupported');
  // Replayed reasoning parts are admitted on an assistant turn (and dropped by the shaping).
  assert.deepEqual(
    evalE({ messages: [...msgs, { role: 'assistant', content: [{ type: 'thinking', thinking: 't' }, { type: 'text', text: 'a' }] }, ...msgs] }),
    { eligible: true },
  );
});

test('claudeReasoningDetails keeps signed Claude entries only, rebuilt', () => {
  assert.equal(CLAUDE_CHAT_WIRE_PROVIDERS.has(VENICE_CLAUDE_PROVIDER), true);
  assert.deepEqual(
    claudeReasoningDetails([
      { type: 'reasoning.text', text: 'mirror', format: 'unknown', index: 0 },
      { ...SIGNED, index: 7, id: 'toolu_x', extra: 1 },
      { type: 'reasoning.text', text: 'unsigned', format: 'anthropic-claude-v1' },
      { type: 'reasoning.encrypted', data: 'x', format: 'anthropic-claude-v1' },
      { type: 'reasoning.text', signature: 'sig-2', format: 'anthropic-claude-v1' },
      null,
    ]),
    [SIGNED, { type: 'reasoning.text', text: '', signature: 'sig-2', format: 'anthropic-claude-v1', index: 1 }],
  );
  for (const none of [undefined, 'x', [], [{ type: 'reasoning.text', text: 't' }]]) assert.equal(claudeReasoningDetails(none), undefined);
});

test('projection: signed reasoning_details and message cache_control are kept for the row, the reasoning echo is not', () => {
  const payload = {
    model: SLUG,
    messages: [
      { role: 'system', content: 'sys', cache_control: { type: 'ephemeral' } },
      ...msgs,
      { role: 'assistant', content: 'a', reasoning: 'because', reasoning_details: [SIGNED, { type: 'reasoning.text', text: 'x', format: 'unknown' }], cot_id: 'c' },
      ...msgs,
    ],
  };
  const body = projectAllowedFields(payload, row());
  assert.deepEqual(body.messages[2], { role: 'assistant', content: 'a', reasoning_details: [SIGNED] });
  assert.deepEqual(body.messages[0].cache_control, { type: 'ephemeral' });
  assert.equal(payload.messages[2].reasoning, 'because', 'the caller payload is not mutated');
  // Any other chat row still drops both.
  const fw = projectAllowedFields(payload, { ...row(), provider: 'vertex' });
  assert.deepEqual(fw.messages[2], { role: 'assistant', content: 'a' });
  assert.equal(fw.messages[0].cache_control, undefined);
});

test('chat shaping: reasoning, cache marks, the system prompt flag', () => {
  const off = chat({});
  assert.deepEqual(off.body.reasoning, { enabled: false }, 'no reasoning asked for is stated');
  assert.equal(off.body.reasoning_effort, undefined);
  assert.deepEqual(off.body.venice_parameters, { include_venice_system_prompt: false });
  assert.equal(off.body.model, WIRE);
  assert.deepEqual(chat({ reasoning: { effort: 'high' } }).body.reasoning_effort, 'high');
  assert.equal(chat({ reasoning: { effort: 'high' } }).body.reasoning, undefined);
  assert.equal(chat({ reasoning_effort: 'minimal' }).body.reasoning_effort, 'low');
  assert.equal(chat({ reasoning_effort: 'xhigh' }).body.reasoning_effort, 'xhigh');
  assert.equal(chat({ reasoning_effort: 'xhigh' }, candidate({ upstream_model: 'claude-sonnet-4-6' })).body.reasoning_effort, 'high');
  assert.deepEqual(chat({ reasoning: { enabled: false } }, candidate({ reasoning_off: true })).body.reasoning, { enabled: false });
  assert.deepEqual(chat({ reasoning_effort: 'turbo' }), { skip: 'unmappable_field', offendingField: 'reasoning_effort' });

  const marked = chat({
    stream: true,
    user: 'caller-id',
    messages: [
      { role: 'system', content: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } },
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], cache_control: { type: 'ephemeral' } },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 'c' }], tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }], reasoning_content: 'r', reasoning_details: [SIGNED] },
      { role: 'tool', tool_call_id: 't1', content: 'out', cache_control: { type: 'ephemeral' } },
    ],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
    parallel_tool_calls: true,
  });
  assert.equal(marked.skip, undefined);
  assert.deepEqual(marked.body.messages, [
    { role: 'system', content: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
    { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b', cache_control: { type: 'ephemeral' } }] },
    { role: 'assistant', content: [{ type: 'text', text: 'c' }], tool_calls: [{ id: 't1', type: 'function', function: { name: 'f', arguments: '{}' } }], reasoning_details: [SIGNED] },
    { role: 'tool', tool_call_id: 't1', content: 'out', cache_control: { type: 'ephemeral' } },
  ]);
  assert.equal(marked.body.user, undefined);
  assert.equal(marked.body.parallel_tool_calls, undefined);
  assert.deepEqual(marked.body.stream_options, { include_usage: true });
});

test('chat shaping: a field Venice does not carry to Claude skips the candidate', () => {
  const tools = [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }];
  for (const [extra, field] of [
    [{ tools, tool_choice: 'required' }, 'tool_choice'],
    [{ tools, tool_choice: { type: 'function', function: { name: 'f' } } }, 'tool_choice'],
    [{ tools, tool_choice: 'none' }, 'tool_choice'],
    [{ tools, parallel_tool_calls: false }, 'parallel_tool_calls'],
    [{ n: 2 }, 'n'],
    [{ seed: 7 }, 'seed'],
    [{ frequency_penalty: 0.1 }, 'frequency_penalty'],
    [{ logprobs: true }, 'logprobs'],
    [{ logit_bias: { 1: 2 } }, 'logit_bias'],
    [{ min_p: 0.1 }, 'min_p'],
    [{ messages: [...msgs, { role: 'assistant', content: 'The' }] }, 'messages'],
    [{ messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'persistent' } }] }] }, 'cache_control'],
  ]) {
    const r = chat(extra);
    assert.equal(r.offendingField, field, JSON.stringify(extra));
    assert.equal(r.body, undefined);
  }
  assert.deepEqual(chat({ response_format: { type: 'json_object' } }), { skip: 'response_format_unsupported' });
  assert.equal(chat({ response_format: { type: 'text' }, n: 1 }).body.response_format, undefined);
  // An empty tool list takes an `auto` choice with it.
  const bare = chat({ tools: [], tool_choice: 'auto' });
  assert.equal(bare.body.tools, undefined);
  assert.equal(bare.body.tool_choice, undefined);
});

test('chat shaping: images are held to the media set and the per-message cap', () => {
  const image = (type) => ({ type: 'image_url', image_url: { url: `data:image/${type};base64,QUJD` } });
  assert.equal(chat({ messages: [{ role: 'user', content: [image('png'), image('webp')] }] }).skip, undefined);
  assert.deepEqual(chat({ messages: [{ role: 'user', content: [image('heic')] }] }), { skip: 'non_text_content', offendingField: 'image_media_type' });
  assert.deepEqual(
    chat({ messages: [{ role: 'user', content: [image('png'), image('png')] }] }, candidate({ max_images_per_message: 1 })),
    { skip: 'too_many_images', offendingField: '1' },
  );
});

const MESSAGES_BODY = (extra = {}) => ({
  model: SLUG,
  max_tokens: 1000,
  stream: true,
  system: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'Long prefix.', cache_control: { type: 'ephemeral', ttl: '1h' } }],
  thinking: { type: 'adaptive', display: 'summarized' },
  output_config: { effort: 'medium' },
  context_management: { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] },
  metadata: { user_id: 'session' },
  tools: [{ name: 'Bash', description: 'Run', input_schema: { type: 'object' }, cache_control: { type: 'ephemeral' }, eager_input_streaming: true }],
  messages: [
    { role: 'user', content: 'list files' },
    { role: 'system', content: [{ type: 'text', text: '# Environment' }] },
    { role: 'assistant', content: [
      { type: 'thinking', thinking: 'I should list.', signature: 'sig-abc' },
      { type: 'thinking', thinking: '', signature: '' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: 'Listing.' },
      { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
    ] },
    { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: 'a.txt' }], cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'and now?', cache_control: { type: 'ephemeral' } },
    ] },
  ],
  ...extra,
});

test('Messages → chat, Claude mode: cache marks, signed thinking and effort are carried', () => {
  const { payload, skip } = messagesToChatRequest(MESSAGES_BODY(), { claude: true });
  assert.equal(skip, undefined);
  assert.equal(payload.reasoning_effort, 'medium');
  assert.deepEqual(payload.messages, [
    { role: 'system', content: [{ type: 'text', text: 'You are Claude Code.' }, { type: 'text', text: 'Long prefix.', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
    { role: 'user', content: 'list files' },
    { role: 'system', content: '# Environment' },
    {
      role: 'assistant',
      content: 'Listing.',
      tool_calls: [{ id: 'toolu_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }],
      reasoning_details: [{ type: 'reasoning.text', text: 'I should list.', signature: 'sig-abc', format: 'anthropic-claude-v1', index: 0 }],
    },
    { role: 'tool', tool_call_id: 'toolu_1', content: [{ type: 'text', text: 'a.txt', cache_control: { type: 'ephemeral' } }] },
    { role: 'user', content: [{ type: 'text', text: 'and now?', cache_control: { type: 'ephemeral' } }] },
  ]);
  assert.deepEqual(payload.tools, [{ type: 'function', function: { name: 'Bash', parameters: { type: 'object' }, description: 'Run' }, cache_control: { type: 'ephemeral' } }]);
  // Without Claude mode the same body keeps the earlier behaviour.
  const plain = messagesToChatRequest({ ...MESSAGES_BODY(), tools: [{ name: 'Bash', input_schema: { type: 'object' } }] }).payload;
  assert.equal(plain.reasoning_effort, undefined);
  assert.equal(plain.messages[0].content, 'You are Claude Code.\n\nLong prefix.');
  assert.equal(plain.messages[3].reasoning_details, undefined);
  assert.equal(plain.messages[4].content, 'a.txt');
});

test('Messages → chat, Claude mode: thinking and effort', () => {
  const effort = (extra) => messagesToChatRequest({ model: SLUG, max_tokens: 10, messages: msgs, ...extra }, { claude: true });
  assert.equal(effort({}).payload.reasoning_effort, 'none');
  assert.equal(effort({ thinking: { type: 'disabled' } }).payload.reasoning_effort, 'none');
  assert.equal(effort({ thinking: { type: 'disabled' }, output_config: { effort: 'high' } }).payload.reasoning_effort, 'none');
  assert.equal(effort({ thinking: { type: 'adaptive' } }).payload.reasoning_effort, 'high');
  assert.equal(effort({ thinking: { type: 'adaptive' }, output_config: { effort: 'max' } }).payload.reasoning_effort, 'max');
  assert.equal(effort({ thinking: { type: 'enabled', budget_tokens: 1024 } }).payload.reasoning_effort, 'low');
  assert.equal(effort({ thinking: { type: 'enabled', budget_tokens: 20000 } }).payload.reasoning_effort, 'high');
  assert.deepEqual(effort({ output_config: { effort: 'low' } }), { skip: 'unmappable_field', offendingField: 'output_config.effort' });
  assert.deepEqual(effort({ thinking: { type: 'enabled', budget_tokens: 20000 }, output_config: { effort: 'low' } }), { skip: 'unmappable_field', offendingField: 'output_config.effort' });
  assert.deepEqual(effort({ thinking: { type: 'enabled' } }), { skip: 'unmappable_field', offendingField: 'thinking' });
  assert.deepEqual(effort({ thinking: 'on' }), { skip: 'unmappable_field', offendingField: 'thinking' });
});

test('Messages → chat, Claude mode: a context edit that changes what the model sees skips', () => {
  const cm = (context_management) => messagesToChatRequest({ model: SLUG, max_tokens: 10, messages: msgs, context_management }, { claude: true });
  for (const ok of [undefined, null, {}, { edits: [] }, { edits: [{ type: 'clear_thinking_20251015', keep: 'all' }] }]) {
    assert.equal(cm(ok).skip, undefined, JSON.stringify(ok));
  }
  for (const bad of [
    { edits: [{ type: 'clear_tool_uses_20250919' }] },
    { edits: [{ type: 'clear_thinking_20251015', keep: { type: 'thinking_turns', value: 1 } }] },
    { edits: [{ type: 'clear_thinking_20251015', keep: 'all', extra: 1 }] },
    { edits: 'all' },
    { other: 1 },
    'x',
  ]) {
    assert.deepEqual(cm(bad), { skip: 'unmappable_field', offendingField: 'context_management' }, JSON.stringify(bad));
  }
  // The uncensored models keep dropping it.
  assert.equal(messagesToChatRequest({ model: 'venice/x', max_tokens: 10, messages: msgs, context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] } }).skip, undefined);
});

test('the Messages relay serves the provider through the Claude mode and skips what it cannot carry', () => {
  assert.equal(MESSAGES_DIALECT.directProviders.has(VENICE_CLAUDE_PROVIDER), true);
  assert.equal(MESSAGES_CHAT_TRANSLATED_PROVIDERS.has(VENICE_CLAUDE_PROVIDER), true);
  assert.equal(MESSAGES_DIALECT.directPathFor('/api/v1/chat/completions', VENICE_CLAUDE_PROVIDER), '/api/v1/chat/completions');
  const project = (extra) => MESSAGES_DIALECT.directProject(MESSAGES_BODY(extra), row(), { candidate: candidate(), headers: {} });
  const served = project();
  assert.equal(served.skip, undefined);
  assert.equal(served.body.model, WIRE);
  assert.equal(served.body.reasoning_effort, 'medium');
  assert.deepEqual(served.body.venice_parameters, { include_venice_system_prompt: false });
  assert.equal(served.body.messages[3].reasoning_details[0].signature, 'sig-abc');
  assert.equal(served.body.metadata, undefined);
  assert.equal(project({ thinking: undefined, output_config: undefined }).body.reasoning.enabled, false);
  assert.deepEqual(project({ safeguards: [{ type: 'x' }] }), { skip: 'unmappable_field', offendingField: 'safeguards' });
  assert.equal(project({ tool_choice: { type: 'any' } }).offendingField, 'tool_choice');
  assert.equal(project({ output_config: { format: { type: 'json_schema', schema: {} } } }).offendingField, 'output_config.format');
});

const sse = (ev) => `data: ${typeof ev === 'string' ? ev : JSON.stringify(ev)}\n\n`;
const chunk = (delta, extra = {}) => ({ id: 'msg_1', object: 'chat.completion.chunk', model: WIRE, choices: [{ index: 0, delta, ...extra }] });
const parse = (buf) => buf.toString('utf8').split('\n\n').filter(Boolean).map((b) => JSON.parse(b.split('\n').find((l) => l.startsWith('data:')).slice(5)));
const THINKING_FRAMES = [
  chunk({ role: 'assistant' }),
  chunk({ reasoning_content: 'I need', reasoning_details: [{ type: 'reasoning.text', format: 'anthropic-claude-v1', index: 0, text: 'I need' }], content: '' }),
  chunk({ reasoning_content: ' a number', reasoning_details: [{ type: 'reasoning.text', format: 'anthropic-claude-v1', index: 0, text: ' a number' }], content: '' }),
  chunk({ reasoning_details: [{ type: 'reasoning.text', format: 'anthropic-claude-v1', index: 0, text: '', signature: 'sig-abc' }], content: 'Done.' }),
  chunk({ tool_calls: [{ index: 0, id: 'toolu_9', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] }),
  chunk({}, { finish_reason: 'tool_calls' }),
  { id: 'msg_1', object: 'chat.completion.chunk', model: WIRE, choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 40, cache_creation_input_tokens: 60, cache_write_tokens: 60, cache_creation_1h_input_tokens: 60 } }, cost: { usd: 0.01 } },
  '[DONE]',
];

test('chat SSE → Messages SSE: Claude thinking streams as a signed thinking block', () => {
  const t = new ChatToMessagesSse({ upstreamModel: WIRE, relayThinking: true });
  const events = parse(Buffer.concat([...THINKING_FRAMES.map((f) => t.feed(Buffer.from(sse(f)))), t.finish()]));
  assert.deepEqual(events.map((e) => e.type), [
    'message_start',
    'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'content_block_start', 'content_block_delta', 'content_block_stop',
    'message_delta', 'message_stop',
  ]);
  assert.deepEqual(events[1].content_block, { type: 'thinking', thinking: '', signature: '' });
  assert.deepEqual(events.slice(2, 5).map((e) => e.delta), [
    { type: 'thinking_delta', thinking: 'I need' },
    { type: 'thinking_delta', thinking: ' a number' },
    { type: 'signature_delta', signature: 'sig-abc' },
  ]);
  assert.deepEqual(events[6].content_block, { type: 'text', text: '' });
  assert.equal(events[9].content_block.type, 'tool_use');
  assert.deepEqual(events.map((e) => e.index).filter((i) => i !== undefined), [0, 0, 0, 0, 0, 1, 1, 1, 2, 2, 2]);
  assert.equal(events[12].delta.stop_reason, 'tool_use');
  assert.deepEqual(events[12].usage, {
    input_tokens: 20,
    output_tokens: 30,
    cache_read_input_tokens: 40,
    cache_creation_input_tokens: 60,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 60 },
  });
  // Without the option nothing of the reasoning is relayed (the uncensored models).
  const plain = new ChatToMessagesSse({ upstreamModel: WIRE });
  const plainEvents = parse(Buffer.concat([...THINKING_FRAMES.map((f) => plain.feed(Buffer.from(sse(f)))), plain.finish()]));
  assert.equal(plainEvents.some((e) => e.content_block?.type === 'thinking'), false);
});

test('chat SSE → Messages SSE: a second thinking entry opens its own block', () => {
  const t = new ChatToMessagesSse({ upstreamModel: WIRE, relayThinking: true });
  const frames = [
    chunk({ reasoning_details: [{ type: 'reasoning.text', index: 0, text: 'one', signature: 's1' }] }),
    chunk({ reasoning_details: [{ type: 'reasoning.text', index: 1, text: 'two', signature: 's2' }, { type: 'reasoning.encrypted', data: 'x' }] }),
    chunk({ content: 'ok' }, { finish_reason: 'stop' }),
    '[DONE]',
  ];
  const events = parse(Buffer.concat([...frames.map((f) => t.feed(Buffer.from(sse(f)))), t.finish()]));
  const starts = events.filter((e) => e.type === 'content_block_start').map((e) => e.content_block.type);
  assert.deepEqual(starts, ['thinking', 'thinking', 'text']);
  assert.equal(events.at(-2).delta.stop_reason, 'end_turn');
});

test('one chat.completion → one Message with the signed thinking block first', () => {
  const body = {
    id: 'msg_1', model: WIRE,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Done.', reasoning_content: 'why', reasoning_details: [{ ...SIGNED, id: 'x' }, { type: 'reasoning.text', index: 1, text: 'unsigned' }] } }],
    usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
  };
  const m = chatJsonToMessage(body, { upstreamModel: WIRE, relayThinking: true });
  assert.deepEqual(m.content, [{ type: 'thinking', thinking: 'because', signature: 'sig-abc' }, { type: 'text', text: 'Done.' }]);
  assert.equal(m.usage.cache_creation, undefined);
  // Text and signature on separate entries of one index are one block.
  const split = { ...body, choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'Done.', reasoning_details: [
    { type: 'reasoning.text', index: 0, text: 'be' }, { type: 'reasoning.text', index: 0, text: 'cause' }, { type: 'reasoning.text', index: 0, text: '', signature: 'sig-abc' },
    { type: 'reasoning.text', index: 1, text: 'second', signature: 'sig-2' }, { type: 'reasoning.text', index: 2, text: 'never signed' },
  ] } }] };
  assert.deepEqual(chatJsonToMessage(split, { upstreamModel: WIRE, relayThinking: true }).content, [
    { type: 'thinking', thinking: 'because', signature: 'sig-abc' },
    { type: 'thinking', thinking: 'second', signature: 'sig-2' },
    { type: 'text', text: 'Done.' },
  ]);
  assert.deepEqual(chatJsonToMessage(body, { upstreamModel: WIRE }).content, [{ type: 'text', text: 'Done.' }]);
  // A refusal the provider reports as a content filter.
  const refused = chatJsonToMessage({ ...body, choices: [{ index: 0, finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }] }, { upstreamModel: WIRE, relayThinking: true });
  assert.equal(refused.stop_reason, 'refusal');
});

test('usage: the cache write split is reported only when the upstream gives it', () => {
  assert.equal(anthropicUsageFromChat({ prompt_tokens: 10, completion_tokens: 1 }).cache_creation, undefined);
  assert.deepEqual(
    anthropicUsageFromChat({ prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 90, cache_creation_5m_input_tokens: 90 } }).cache_creation,
    { ephemeral_5m_input_tokens: 90, ephemeral_1h_input_tokens: 0 },
  );
});

test('the chat answer gains `reasoning` beside Venice’s own reasoning_details', () => {
  const line = `data: ${JSON.stringify(THINKING_FRAMES[1])}`;
  const d = JSON.parse(mirrorReasoningLine(line).slice(6)).choices[0].delta;
  assert.equal(d.reasoning, 'I need');
  assert.deepEqual(d.reasoning_details, THINKING_FRAMES[1].choices[0].delta.reasoning_details, 'the signed-format entry is not replaced');
});
