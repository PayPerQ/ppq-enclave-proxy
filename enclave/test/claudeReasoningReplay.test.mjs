// Claude reasoning a client sends back: the direct relay sends it without a
// signature, so it is dropped from the OpenRouter body of a Claude request.
// Mirror of hp chatPayload.test.ts ("Claude reasoning a client replays").
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { CLAUDE_REASONING_FORMAT } from '../src/anthropic.mjs';
import { transformPayload } from '../src/routing.mjs';

// What the direct Claude relay sends (no signature), and what OpenRouter itself
// sends for Claude (the signature on a later entry of the same block)
const unsigned = (text, index) => ({ type: 'reasoning.text', text, format: CLAUDE_REASONING_FORMAT, index });
const assistant = (reasoning_details) => ({ role: 'assistant', content: 'Done.', reasoning_details });

test('unsigned Claude thinking is dropped from the OpenRouter body; signed blocks and other entries stay whole', () => {
  const signedBlock = [unsigned('Signed thought.', 1), { type: 'reasoning.text', text: '', signature: 'c2ln', format: CLAUDE_REASONING_FORMAT, index: 1 }];
  const encrypted = { type: 'reasoning.encrypted', data: 'ZW5j', format: CLAUDE_REASONING_FORMAT, index: 2 };
  const mixed = assistant([unsigned('Our relay.', 0), ...signedBlock, encrypted]);
  const onlyUnsigned = assistant([unsigned('Our relay.', 0)]);
  const user = { role: 'user', content: 'Next?' };
  const payload = { model: 'anthropic/claude-sonnet-5.5', messages: [user, mixed, onlyUnsigned, user] };
  transformPayload(payload);
  assert.deepEqual(payload.messages[1].reasoning_details, [...signedBlock, encrypted]);
  assert.equal('reasoning_details' in payload.messages[2], false);
  assert.equal(payload.messages[2].content, 'Done.');
  assert.equal(payload.messages[0], user);
  // The caller's own message objects are not edited
  assert.equal(mixed.reasoning_details.length, 4);
  assert.equal(onlyUnsigned.reasoning_details.length, 1);
});

test('other models keep what the client sent', () => {
  const payload = { model: 'openai/gpt-5.5', messages: [assistant([unsigned('Our relay.', 0)])] };
  transformPayload(payload);
  assert.equal(payload.messages[0].reasoning_details.length, 1);
});
