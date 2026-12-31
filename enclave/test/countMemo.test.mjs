import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MEMO_MIN_CHARS, createCountMemo } from '../src/countMemo.mjs';
import { MAX_MEASURE_CHARS, MAX_TOKENIZE_CHARS, MAX_WARM_CHARS, measureInput } from '../src/inputEstimate.mjs';

const CRED = 'a'.repeat(64);
const long = (seed, n = 3000) => `${seed} `.repeat(Math.ceil(n / (seed.length + 1))).slice(0, n);
const conversation = (turns) =>
  Array.from({ length: turns }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: [{ type: 'text', text: long(`turn ${i} lorem ipsum {"k":${i}} `, 2500 + i * 37) }],
  }));

test('a remembered count equals a fresh count, turn after turn', async () => {
  const memo = createCountMemo();
  const tools = [{ type: 'function', function: { name: 'read', description: long('reads a file', 900), parameters: { type: 'object' } } }];
  for (let turns = 1; turns <= 12; turns++) {
    const payload = { messages: conversation(turns), tools };
    const fresh = await measureInput(payload);
    const view = memo.forCredential(CRED);
    const remembered = await measureInput(payload, { memo: view });
    view.commit();
    assert.deepEqual(remembered, fresh, `turn ${turns}`);
  }
  const s = memo.snapshot();
  assert.ok(s.hits > 50, `hits ${s.hits}`);
  // Each turn adds one message; the tools text is counted once.
  assert.equal(s.misses, 12 + 1);
});

test('media tallies are produced on a memo hit too', async () => {
  const memo = createCountMemo();
  const payload = {
    messages: [{ role: 'user', content: [{ type: 'text', text: long('see image', 2000) }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
  };
  const fresh = await measureInput(payload);
  for (let i = 0; i < 2; i++) {
    const view = memo.forCredential(CRED);
    assert.deepEqual(await measureInput(payload, { memo: view }), fresh);
    view.commit();
  }
  assert.equal(fresh.image_parts, 1);
});

test('entries are per credential and stored only on commit', async () => {
  const memo = createCountMemo();
  const text = long('shared text', 4000);
  const a = memo.forCredential(CRED);
  const key = a.keyOf(text);
  a.note(key, 123);
  // Not committed: a later request does not see it.
  assert.equal(memo.forCredential(CRED).get(memo.forCredential(CRED).keyOf(text)), undefined);
  a.commit();
  assert.equal(memo.forCredential(CRED).get(memo.forCredential(CRED).keyOf(text)), 123);
  const other = memo.forCredential('b'.repeat(64));
  assert.notEqual(other.keyOf(text), key);
  assert.equal(other.get(other.keyOf(text)), undefined);
  // A second process (another salt) derives another key for the same input.
  assert.notEqual(createCountMemo().forCredential(CRED).keyOf(text), key);
});

test('no credential, short text and bad counts keep nothing', () => {
  const memo = createCountMemo();
  assert.equal(memo.forCredential(null), null);
  assert.equal(memo.forCredential(''), null);
  const v = memo.forCredential(CRED);
  assert.equal(v.keyOf('x'.repeat(MEMO_MIN_CHARS - 1)), null);
  assert.equal(v.get(null), undefined);
  v.note(null, 5);
  v.note(v.keyOf(long('t', 1000)), -1);
  v.note(v.keyOf(long('u', 1000)), 1.5);
  v.commit();
  assert.equal(memo.snapshot().entries, 0);
});

test('an unused entry is gone after two rotations; a used one survives', () => {
  let t = 0;
  const memo = createCountMemo({ rotateMs: 1000, now: () => t });
  const put = (text, n) => { const v = memo.forCredential(CRED); v.note(v.keyOf(text), n); v.commit(); };
  const read = (text) => { const v = memo.forCredential(CRED); return v.get(v.keyOf(text)); };
  const kept = long('kept', 1000);
  const dropped = long('dropped', 1000);
  put(kept, 1);
  put(dropped, 2);
  t = 1000;
  assert.equal(read(kept), 1); // promoted into the new generation
  t = 2000;
  assert.equal(read(kept), 1);
  assert.equal(read(dropped), undefined);
});

test('after two quiet periods nothing is left, even for the request that ends the quiet', () => {
  let t = 0;
  const memo = createCountMemo({ rotateMs: 1000, now: () => t });
  const text = long('quiet', 1000);
  const v = memo.forCredential(CRED);
  v.note(v.keyOf(text), 7);
  v.commit();
  t = 2000;
  const later = memo.forCredential(CRED);
  assert.equal(later.get(later.keyOf(text)), undefined);
  assert.equal(memo.snapshot().entries, 0);
});

test('an entry is gone within two periods of its last use, whatever other requests arrive', () => {
  let t = 0;
  const memo = createCountMemo({ rotateMs: 1000, now: () => t });
  const text = long('entry A', 1000);
  const v = memo.forCredential(CRED);
  v.note(v.keyOf(text), 7);
  v.commit();
  // Another credential's request late in the next period must not restart A's clock.
  t = 1900;
  memo.forCredential('b'.repeat(64));
  t = 2000;
  const later = memo.forCredential(CRED);
  assert.equal(later.get(later.keyOf(text)), undefined);
});

test('a full generation rotates early, bounding entries', () => {
  const memo = createCountMemo({ maxEntries: 10 });
  for (let i = 0; i < 100; i++) {
    const v = memo.forCredential(CRED);
    v.note(v.keyOf(long(`text ${i}`, 600)), i);
    v.commit();
  }
  assert.ok(memo.snapshot().entries <= 20, String(memo.snapshot().entries));
});

test('a conversation over the per-request bound is measured once its history is known', async () => {
  const memo = createCountMemo();
  const messages = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: long(`m${i} word`, 100_000) }));
  const total = messages.reduce((n, m) => n + JSON.stringify(m).length + 1, 0);
  assert.ok(total > MAX_TOKENIZE_CHARS && total < MAX_MEASURE_CHARS);
  // Without a memo: unmeasured, as before.
  assert.equal((await measureInput({ messages })).input_tokens_o200k, undefined);
  let turns = 0;
  let measured;
  for (; turns < 10 && measured === undefined; turns++) {
    const view = memo.forCredential(CRED);
    measured = (await measureInput({ messages }, { memo: view })).input_tokens_o200k;
    view.commit();
  }
  assert.ok(turns > 1 && turns <= Math.ceil((total - MAX_TOKENIZE_CHARS) / MAX_WARM_CHARS) + 2, `turns ${turns}`);
  // Equal to counting each message alone (the bound never applies per message here).
  let expected = messages.length - 1;
  for (const m of messages) expected += (await measureInput({ messages: [m] })).input_tokens_o200k;
  assert.equal(measured, expected);
});

test('nothing is hashed or counted above the measure ceiling', async () => {
  const memo = createCountMemo();
  const view = memo.forCredential(CRED);
  const messages = Array.from({ length: 9 }, () => ({ role: 'user', content: 'x '.repeat(500_000) }));
  const m = await measureInput({ messages }, { memo: view });
  view.commit();
  assert.equal(m.input_tokens_o200k, undefined);
  assert.deepEqual(memo.snapshot(), { entries: 0, hits: 0, misses: 0, rotations: 0 });
});

test('an unauthorized request leaves no entries', async () => {
  const memo = createCountMemo();
  const view = memo.forCredential(CRED);
  await measureInput({ messages: conversation(5) }, { memo: view });
  // No commit: horse-power refused.
  assert.equal(memo.snapshot().entries, 0);
});
