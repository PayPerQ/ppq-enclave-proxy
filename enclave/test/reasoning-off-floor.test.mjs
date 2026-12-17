// reasoningOffFloor.mjs: which bodies ask for reasoning off, and what a
// candidate with a floor is built from instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REASONING_OFF_FLOORS,
  reasoningOffDirective,
  reasoningOffFloorOf,
  withReasoningOffFloor,
} from '../src/reasoningOffFloor.mjs';

test('reasoningOffFloorOf: only the two efforts hp may name, as exact strings', () => {
  assert.deepEqual([...REASONING_OFF_FLOORS], ['minimal', 'low']);
  assert.equal(reasoningOffFloorOf({ reasoning_off_as: 'minimal' }), 'minimal');
  assert.equal(reasoningOffFloorOf({ reasoning_off_as: 'low' }), 'low');
  for (const v of ['none', 'medium', 'high', 'MINIMAL', ' low', '', true, 1, null, undefined, ['low'], { toString: () => 'low' }]) {
    assert.equal(reasoningOffFloorOf({ reasoning_off_as: v }), undefined, JSON.stringify(v));
  }
  assert.equal(reasoningOffFloorOf(undefined), undefined);
  assert.equal(reasoningOffFloorOf({}), undefined);
});

test('reasoningOffDirective: the three ways a chat body asks for no reasoning', () => {
  assert.equal(reasoningOffDirective({ reasoning_effort: 'none' }), 'legacy');
  assert.equal(reasoningOffDirective({ reasoning: { effort: 'none' } }), 'object');
  assert.equal(reasoningOffDirective({ reasoning: { enabled: false } }), 'object');
  assert.equal(reasoningOffDirective({ reasoning: { enabled: false, effort: 'none' } }), 'object');
  assert.equal(reasoningOffDirective({ reasoning: { enabled: false, exclude: true } }), 'object');
});

test('reasoningOffDirective: a configuring object outranks the legacy field', () => {
  assert.equal(reasoningOffDirective({ reasoning_effort: 'none', reasoning: { effort: 'high' } }), null);
  assert.equal(reasoningOffDirective({ reasoning_effort: 'high', reasoning: { enabled: false } }), 'object');
  // An object that configures nothing leaves the legacy field in charge.
  for (const reasoning of [null, {}, { exclude: true }, 'none', ['none'], { effort: null }]) {
    assert.equal(reasoningOffDirective({ reasoning_effort: 'none', reasoning }), 'legacy', JSON.stringify(reasoning));
  }
});

test('reasoningOffDirective: anything else is not an "off"', () => {
  for (const payload of [
    {},
    null,
    'none',
    { reasoning_effort: 'minimal' },
    { reasoning_effort: 'NONE' },
    { reasoning_effort: null },
    { reasoning: { effort: 'low' } },
    { reasoning: { enabled: true } },
    { reasoning: { max_tokens: 2048 } },
    // Contradictions are the upstream's to judge, as before.
    { reasoning: { enabled: false, effort: 'high' } },
    { reasoning: { enabled: false, max_tokens: 1024 } },
    { reasoning: { enabled: true, effort: 'none' } },
    { reasoning: { effort: 'none', max_tokens: 1024 } },
    { reasoning: { enabled: 'false' } },
  ]) {
    assert.equal(reasoningOffDirective(payload), null, JSON.stringify(payload));
  }
});

test('withReasoningOffFloor: no floor, or no "off", returns the same object', () => {
  const off = { model: 'm', reasoning_effort: 'none' };
  assert.equal(withReasoningOffFloor(off, undefined), off);
  assert.equal(withReasoningOffFloor(off, 'none'), off);
  assert.equal(withReasoningOffFloor(off, 'medium'), off);
  const high = { model: 'm', reasoning_effort: 'high' };
  assert.equal(withReasoningOffFloor(high, 'minimal'), high);
  const none = { model: 'm' };
  assert.equal(withReasoningOffFloor(none, 'minimal'), none);
});

test('withReasoningOffFloor: the legacy field becomes the floor, on a copy', () => {
  const payload = { model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'none' };
  const out = withReasoningOffFloor(payload, 'minimal');
  assert.deepEqual(out, { model: 'm', messages: payload.messages, reasoning_effort: 'minimal' });
  assert.equal(payload.reasoning_effort, 'none', 'the input is not edited');
  assert.equal(withReasoningOffFloor(payload, 'low').reasoning_effort, 'low');
});

test('withReasoningOffFloor: the object names the floor, loses `enabled`, keeps the rest', () => {
  const payload = { model: 'm', reasoning: { enabled: false, exclude: true } };
  const out = withReasoningOffFloor(payload, 'minimal');
  assert.deepEqual(out, { model: 'm', reasoning: { exclude: true, effort: 'minimal' } });
  assert.deepEqual(payload.reasoning, { enabled: false, exclude: true }, 'the input is not edited');
  assert.deepEqual(withReasoningOffFloor({ reasoning: { effort: 'none' } }, 'low'), { reasoning: { effort: 'low' } });
});

test('withReasoningOffFloor: a legacy field the object shadowed goes with it', () => {
  const out = withReasoningOffFloor({ model: 'm', reasoning_effort: 'high', reasoning: { enabled: false } }, 'minimal');
  assert.deepEqual(out, { model: 'm', reasoning: { effort: 'minimal' } });
});

test('withReasoningOffFloor: an object that configures nothing is left in place beside the rewritten legacy field', () => {
  const out = withReasoningOffFloor({ reasoning_effort: 'none', reasoning: { exclude: true } }, 'minimal');
  assert.deepEqual(out, { reasoning_effort: 'minimal', reasoning: { exclude: true } });
});

// The chat-dialect direct builder (Fireworks, Foundry): without the rewrite a
// bare `enabled: false` skips the candidate; with it the candidate is built.
const glmCandidate = {
  provider: 'fireworks',
  api_style: 'openai',
  host: 'api.fireworks.ai',
  path: '/inference/v1/chat/completions',
  key_ref: 'fireworks',
  upstream_model: 'accounts/fireworks/models/glm-5p3-prime',
  or_slug: 'z-ai/glm-5.3-prime',
  supports_tools: true,
  tier: 'default',
  reasoning_off_as: 'minimal',
};
const chat = { model: 'z-ai/glm-5.3-prime', stream: true, messages: [{ role: 'user', content: 'hi' }] };

test('chat-dialect direct body: an "off" becomes the candidate floor instead of a skip or a refused value', async () => {
  const { buildChatDirectBody } = await import('../src/upstreams.mjs');
  const floor = reasoningOffFloorOf(glmCandidate);

  const objectOff = { ...chat, reasoning: { enabled: false } };
  assert.equal(buildChatDirectBody(objectOff, glmCandidate).skip, 'unmappable_field', 'as sent, the candidate is skipped');
  const built = buildChatDirectBody(withReasoningOffFloor(objectOff, floor), glmCandidate);
  assert.equal(built.skip, undefined);
  assert.equal(built.body.reasoning_effort, 'minimal');
  assert.equal('reasoning' in built.body, false);

  const legacy = buildChatDirectBody(withReasoningOffFloor({ ...chat, reasoning_effort: 'none' }, floor), glmCandidate);
  assert.equal(legacy.body.reasoning_effort, 'minimal');

  const high = buildChatDirectBody(withReasoningOffFloor({ ...chat, reasoning_effort: 'high' }, floor), glmCandidate);
  assert.equal(high.body.reasoning_effort, 'high');
});
