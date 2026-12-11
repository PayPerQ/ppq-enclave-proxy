// Claude's reasoning reaches the client: the request asks for a summarized
// display on the adaptive-thinking models (which otherwise stream it empty),
// and the translator relays thinking_delta as `delta.reasoning` plus one
// `reasoning_details` entry, OpenRouter's shape for Claude. A caller that
// opts out of reasoning gets neither.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAUDE_REASONING_FORMAT,
  buildAnthropicRequest,
  claudeThinkingDisplayFor,
  MessagesToChatSse,
  toMessagesRequest,
} from '../src/anthropic.mjs';

const CANDIDATE = {
  provider: 'anthropic',
  api_style: 'anthropic',
  host: 'api.anthropic.com',
  path: '/v1/messages',
  key_ref: 'anthropic',
  upstream_model: 'claude-sonnet-5-5',
  or_slug: 'anthropic/claude-sonnet-5.5',
  supports_tools: true,
  supports_image_input: false,
  context_length: 1000000,
};
const PORTS = { 'api.anthropic.com': 9448 };
const KEYS = { anthropic: 'sk-ant-test-key' };

const sse = (obj) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;
const frames = (out) =>
  out
    .split('\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)));
const reasoningOf = (out) =>
  frames(out)
    .map((f) => f.choices?.[0]?.delta?.reasoning ?? '')
    .join('');

function build(payload) {
  return buildAnthropicRequest({
    candidate: CANDIDATE,
    basePayload: {
      model: 'anthropic/claude-sonnet-5.5',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
      reasoning_effort: 'high',
      ...payload,
    },
    ports: PORTS,
    keys: KEYS,
  });
}

test('an adaptive-thinking model is asked for a summarized display', () => {
  const built = build({});
  const body = JSON.parse(built.bodyStr);
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.equal(body.output_config.effort, 'high');
  assert.equal(built.relayThinking, true, 'the translator relays it');
});

test('a budget-form model needs no display: it summarizes by default', () => {
  const { body } = toMessagesRequest(
    { model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'hi' }], stream: true, reasoning_effort: 'medium' },
    { thinkingDisplay: 'summarized' },
  );
  assert.deepEqual(body.thinking, { type: 'enabled', budget_tokens: 4096 });
});

test('no thinking requested: no thinking field at all, display or not', () => {
  const built = build({ reasoning_effort: undefined });
  const body = JSON.parse(built.bodyStr);
  assert.equal(body.thinking, undefined);
});

test('the caller’s opt-outs: no display asked for, nothing relayed', () => {
  for (const optOut of [{ include_reasoning: false }, { reasoning: { exclude: true } }]) {
    assert.equal(claudeThinkingDisplayFor(optOut), undefined);
    const built = build(optOut);
    if (built.skip) continue; // the shared gate may refuse the shape: then there is no request to check
    const body = JSON.parse(built.bodyStr);
    assert.deepEqual(body.thinking, { type: 'adaptive' }, JSON.stringify(optOut));
    assert.equal(built.relayThinking, false, JSON.stringify(optOut));
  }
  assert.equal(claudeThinkingDisplayFor({}), 'summarized');
  assert.equal(claudeThinkingDisplayFor(undefined), 'summarized');
});

test('thinking deltas become reasoning deltas in OpenRouter’s Claude shape', () => {
  const stream = [
    sse({ type: 'message_start', message: { id: 'm', model: 'claude-sonnet-5-5', usage: { input_tokens: 3 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: "I'm working " } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'through it.\n\n' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'The answer' } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  const out = new MessagesToChatSse({ upstreamModel: 'claude-sonnet-5-5', relayThinking: true })
    .feed(Buffer.from(stream))
    .toString('utf8');
  const reasoning = frames(out).filter((f) => f.choices?.[0]?.delta?.reasoning !== undefined);
  assert.equal(reasoning.length, 2);
  assert.deepEqual(reasoning[0].choices[0].delta, {
    reasoning: "I'm working ",
    reasoning_details: [{ type: 'reasoning.text', text: "I'm working ", format: CLAUDE_REASONING_FORMAT, index: 0 }],
  });
  assert.equal(reasoningOf(out), "I'm working through it.\n\n");
  assert.ok(!out.includes('c2lnbmF0dXJl'), 'a signature is never relayed');
  // Reasoning first, then the answer, in the upstream's order
  assert.ok(out.indexOf('through it') < out.indexOf('The answer'));
});

test('a second thinking block starts its own paragraph', () => {
  const stream = [
    sse({ type: 'message_start', message: { id: 'm', model: 'x', usage: { input_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'First block.' } }),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'thinking', thinking: '' } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'Second block.' } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  const out = new MessagesToChatSse({ upstreamModel: 'x', relayThinking: true }).feed(Buffer.from(stream)).toString('utf8');
  assert.equal(reasoningOf(out), 'First block.\n\nSecond block.');
  const indexes = frames(out)
    .map((f) => f.choices?.[0]?.delta?.reasoning_details?.[0]?.index)
    .filter((i) => i !== undefined);
  assert.deepEqual(indexes, [0, 1], 'each block keeps its own reasoning_details index');
});

test('empty thinking (display omitted) and a translator without relayThinking put nothing out', () => {
  const stream = [
    sse({ type: 'message_start', message: { id: 'm', model: 'x', usage: { input_tokens: 1 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '' } }),
    sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'secret plan' } }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
    sse({ type: 'message_stop' }),
  ].join('');
  const relayed = new MessagesToChatSse({ upstreamModel: 'x', relayThinking: true }).feed(Buffer.from(stream)).toString('utf8');
  assert.equal(reasoningOf(relayed), 'secret plan', 'only the non-empty delta');
  const silent = new MessagesToChatSse({ upstreamModel: 'x' }).feed(Buffer.from(stream)).toString('utf8');
  assert.ok(!silent.includes('secret plan'));
  assert.ok(!silent.includes('"reasoning"'));
});
