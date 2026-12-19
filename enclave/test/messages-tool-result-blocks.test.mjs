// What Claude Code puts inside a `tool_result` on /v1/messages besides text:
// an image or a PDF a tool read, and a `tool_reference` to a deferred tool a
// search loaded. Admitted for a provider on Anthropic's own wire, sent as is.
// Fireworks takes the image, and only the image.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateDirectEligibility, projectAllowedFields } from '../src/eligibility.mjs';
import { MESSAGES_DIALECT } from '../src/messages.mjs';

const row = (provider, upstreamModelId = 'claude-opus-5-5', extra = {}) => ({ provider, upstreamModelId, serviceTier: '', supportsTools: true, supportsImageInput: true, enabled: true, enabledOverride: null, ...extra });
const ANTHROPIC = row('anthropic');
const RESPAN = row('respan', 'anthropic/claude-opus-5-5');
const FIREWORKS = row('fireworks', 'accounts/fireworks/models/kimi-k3p1-pro');
const SPOT = row('fireworks-spot', 'accounts/fireworks/routers/kimi-k3p1-pro-spot');
const OTHERS = [row('openai', 'gpt-5.5'), row('venice', 'x'), row('foundry', 'FW-Kimi-K3.1-Pro')];
const onMessages = (payload, r) => evaluateDirectEligibility({ payload, path: '/messages', modelSuffixes: [], row: r });

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } };
const PDF = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERi0xLjEK' } };
const REFERENCE = { type: 'tool_reference', tool_name: 'NotebookEdit' };
const TEXT = { type: 'text', text: 'PDF file read' };

const result = (...content) => ({ type: 'tool_result', tool_use_id: 'toolu_01A', content });
const body = (...blocks) => ({
  model: 'anthropic/claude-opus-5.5',
  max_tokens: 100,
  messages: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_01A', name: 'Read', input: {} }] },
    { role: 'user', content: blocks },
  ],
});

test('an image, a PDF and a tool_reference in a tool result are admitted on Anthropic’s wire only', () => {
  for (const inner of [[IMAGE], [TEXT, PDF], [REFERENCE], [TEXT, IMAGE, PDF, REFERENCE]]) {
    for (const r of [ANTHROPIC, RESPAN]) assert.deepEqual(onMessages(body(result(...inner)), r), { eligible: true }, `${r.provider} ${JSON.stringify(inner.map((b) => b.type))}`);
    for (const r of OTHERS) assert.equal(onMessages(body(result(...inner)), r).reason, 'non_text_content', r.provider);
  }
  // Text in a tool result stays admitted on every row.
  for (const r of [ANTHROPIC, RESPAN, FIREWORKS, SPOT, ...OTHERS]) assert.deepEqual(onMessages(body(result(TEXT)), r), { eligible: true }, r.provider);
});

test('Fireworks, Standard and Spot, takes the image and nothing else', () => {
  for (const r of [FIREWORKS, SPOT]) {
    for (const inner of [[IMAGE], [TEXT, IMAGE], [IMAGE, IMAGE]]) {
      assert.deepEqual(onMessages(body(result(...inner)), r), { eligible: true }, `${r.provider} ${JSON.stringify(inner.map((b) => b.type))}`);
    }
    for (const inner of [[TEXT, PDF], [REFERENCE], [TEXT, IMAGE, PDF], [IMAGE, REFERENCE]]) {
      assert.equal(onMessages(body(result(...inner)), r).reason, 'non_text_content', `${r.provider} ${JSON.stringify(inner.map((b) => b.type))}`);
    }
    // Held to the same shape, row gate and total as on Anthropic's wire.
    assert.equal(onMessages(body(result({ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } })), r).reason, 'non_text_content');
    assert.equal(onMessages(body(result({ type: 'image', source: { type: 'base64', media_type: 'image/gif', data: PNG } })), r).reason, 'non_text_content');
    assert.equal(onMessages(body(result(IMAGE)), { ...r, supportsImageInput: false }).reason, 'non_text_content');
    const big = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(6 * 1024 * 1024) } };
    assert.deepEqual(onMessages(body(result(big), result(big)), r), { eligible: true });
    assert.equal(onMessages(body(result(big), result(big), result(big)), r).reason, 'non_text_content');
    // Sent as it came.
    const out = MESSAGES_DIALECT.directProject(body(result(TEXT, IMAGE)), r, { headers: {} });
    assert.equal(out.skip, undefined, r.provider);
    assert.deepEqual(out.body.messages[2].content, [result(TEXT, IMAGE)], r.provider);
  }
  // An image in an assistant turn's tool result is not this shape.
  const assistantTurn = { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'go' }, { role: 'assistant', content: [result(IMAGE)] }] };
  assert.equal(onMessages(assistantTurn, FIREWORKS).reason, 'non_text_content');
});

test('Spot takes a user-turn image on both dialects', () => {
  assert.deepEqual(onMessages(body(IMAGE), SPOT), { eligible: true });
  const chat = { model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } }] }] };
  assert.deepEqual(evaluateDirectEligibility({ payload: chat, path: '/chat/completions', modelSuffixes: [], row: SPOT }), { eligible: true });
  assert.equal(evaluateDirectEligibility({ payload: chat, path: '/chat/completions', modelSuffixes: [], row: { ...SPOT, supportsImageInput: false } }).reason, 'non_text_content');
});

test('each is held to its shape', () => {
  const bad = [
    { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } },
    { type: 'image', source: { type: 'base64', media_type: 'image/heic', data: PNG } },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'not base64!' } },
    { type: 'document', source: { type: 'url', url: 'https://example.com/a.pdf' } },
    { type: 'document', source: { type: 'base64', media_type: 'text/plain', data: 'aGk=' } },
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'not base64!' } },
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf' } },
    { type: 'document' },
    { type: 'tool_reference' },
    { type: 'tool_reference', tool_name: '' },
    { type: 'tool_reference', tool_name: 3 },
    { type: 'search_result', title: 'x' },
    { type: 'tool_result', content: 'nested' },
    null,
    'text',
  ];
  for (const b of bad) assert.equal(onMessages(body(result(b)), ANTHROPIC).reason, 'non_text_content', JSON.stringify(b));
  // An image only for a row that takes images.
  assert.equal(onMessages(body(result(IMAGE)), row('anthropic', 'claude-opus-5-5', { supportsImageInput: false })).reason, 'non_text_content');
  // A PDF or a tool_reference outside a tool result is not this shape.
  assert.equal(onMessages(body(PDF), ANTHROPIC).reason, 'non_text_content');
  assert.equal(onMessages(body(REFERENCE), ANTHROPIC).reason, 'non_text_content');
});

test('images inside tool results count toward the request’s image ceiling', () => {
  // 3 x 4.5MB decoded is under the per-image limit and over the 14M-char total.
  const big = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(6 * 1024 * 1024) } };
  assert.deepEqual(onMessages(body(result(big), result(big)), ANTHROPIC), { eligible: true });
  assert.equal(onMessages(body(result(big), result(big), result(big)), ANTHROPIC).reason, 'non_text_content');
  assert.equal(onMessages(body(result(big, big), big), ANTHROPIC).reason, 'non_text_content');
});

test('the projection sends the tool result as it came', () => {
  const sent = projectAllowedFields(body(result(TEXT, IMAGE, PDF, REFERENCE)), RESPAN, '/messages');
  assert.deepEqual(sent.messages[2].content, [result(TEXT, IMAGE, PDF, REFERENCE)]);
  // And so does the relay, for both providers on the wire, with no beta named.
  for (const r of [ANTHROPIC, RESPAN]) {
    const out = MESSAGES_DIALECT.directProject(body(result(TEXT, IMAGE, PDF, REFERENCE)), r, { headers: {} });
    assert.equal(out.skip, undefined, r.provider);
    assert.deepEqual(out.body.messages[2].content, [result(TEXT, IMAGE, PDF, REFERENCE)], r.provider);
  }
});
