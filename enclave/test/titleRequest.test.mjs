import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasTitleIntent, rebuildTitlePayload, TITLE_MAX_OUTPUT_TOKENS } from '../src/titleRequest.mjs';

test('hasTitleIntent reads the header as hp does', () => {
  assert.equal(hasTitleIntent({ 'x-ppq-intent': 'title' }), true);
  assert.equal(hasTitleIntent({ 'x-ppq-intent': '  TITLE ' }), true);
  assert.equal(hasTitleIntent({ 'x-ppq-intent': ['title', 'other'] }), true);
  assert.equal(hasTitleIntent({ 'x-ppq-intent': 'titles' }), false);
  assert.equal(hasTitleIntent({ 'x-ppq-intent': '' }), false);
  assert.equal(hasTitleIntent({}), false);
  assert.equal(hasTitleIntent(undefined), false);
});

test('the body a browser sends survives unchanged', () => {
  const body = {
    model: 'openai/gpt-4o-mini',
    messages: [{ role: 'user', content: 'Name this chat' }],
    max_tokens: 30,
    stream: true,
  };
  assert.deepEqual(rebuildTitlePayload(body), body);
});

test('only model, message text, the output limit and stream are kept', () => {
  const rebuilt = rebuildTitlePayload({
    model: 'openai/gpt-4o-mini',
    messages: [{ role: 'user', content: 'hi', name: 'x', tool_calls: [{}] }],
    max_tokens: 1,
    max_completion_tokens: 16000,
    max_output_tokens: 16000,
    n: 8,
    plugins: [{ id: 'web' }],
    tools: [{ type: 'function', function: { name: 'f' } }],
    tool_choice: 'auto',
    provider: { order: ['x'] },
    reasoning: { effort: 'high' },
    response_format: { type: 'json_object' },
    stream_options: { include_usage: true },
    pii_redaction: true,
    input: 'responses-style',
  });
  assert.deepEqual(rebuilt, {
    model: 'openai/gpt-4o-mini',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1,
  });
});

test('the output limit is an integer between 1 and the ceiling, whatever was sent', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  for (const sent of [undefined, null, 0, -5, 0.5, 31.5, '16', 1e9, NaN, Infinity, [8], { v: 8 }, true]) {
    const { max_tokens } = rebuildTitlePayload({ ...base, max_tokens: sent });
    assert.ok(Number.isInteger(max_tokens) && max_tokens >= 1 && max_tokens <= TITLE_MAX_OUTPUT_TOKENS, `sent ${String(sent)} -> ${max_tokens}`);
  }
  assert.equal(rebuildTitlePayload({ ...base, max_tokens: 30 }).max_tokens, 30);
  assert.equal(rebuildTitlePayload({ ...base, max_tokens: 33 }).max_tokens, TITLE_MAX_OUTPUT_TOKENS);
});

test('message content is reduced to text; other parts and roles are dropped', () => {
  const rebuilt = rebuildTitlePayload({
    model: 'm',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'image_url', image_url: { url: 'data:x' } }, { type: 'text', text: '' }, { type: 'text', text: 'b', cache_control: {} }] },
      { role: 'assistant', content: 'reply' },
      { role: 'tool', content: 'tool output', tool_call_id: 't' },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:x' } }] },
      { role: 'developer', content: 'x' },
      null,
      'text',
    ],
  });
  assert.deepEqual(rebuilt.messages, [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'a\nb' },
    { role: 'assistant', content: 'reply' },
  ]);
});

test('stream is kept only as literal true', () => {
  const base = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(rebuildTitlePayload({ ...base, stream: true }).stream, true);
  for (const sent of [false, 'true', 1, {}]) assert.equal('stream' in rebuildTitlePayload({ ...base, stream: sent }), false);
});

test('null when there is nothing to title', () => {
  assert.equal(rebuildTitlePayload(null), null);
  assert.equal(rebuildTitlePayload([]), null);
  assert.equal(rebuildTitlePayload('x'), null);
  assert.equal(rebuildTitlePayload({ messages: [{ role: 'user', content: 'hi' }] }), null);
  assert.equal(rebuildTitlePayload({ model: 'm' }), null);
  assert.equal(rebuildTitlePayload({ model: 'm', messages: 'hi' }), null);
  assert.equal(rebuildTitlePayload({ model: 'm', messages: [{ role: 'user', content: '' }] }), null);
  assert.equal(rebuildTitlePayload({ model: 'm', input: 'responses-style' }), null);
  assert.equal(rebuildTitlePayload({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: '' }] }] }), null);
});

test('the client body is not mutated', () => {
  const body = { model: 'm', messages: [{ role: 'user', content: 'hi', name: 'x' }], tools: [{}], max_tokens: 99 };
  const copy = structuredClone(body);
  rebuildTitlePayload(body);
  assert.deepEqual(body, copy);
});
