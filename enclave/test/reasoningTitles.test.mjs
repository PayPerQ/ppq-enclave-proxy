// The title stage: Claude's reasoning paragraphs go out behind a `**Title**`
// line, in Claude's order, and a title that does not come falls back to the
// paragraph's opening words.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MessagesToChatSse } from '../src/anthropic.mjs';
import {
  REASONING_TITLE_MODEL,
  TITLE_EARLY_CHARS,
  buildTitleRequest,
  cleanTitle,
  createOpenRouterTitler,
  createTitleBreaker,
  fallbackTitle,
  ReasoningTitleStage,
  wantsReasoningTitles,
} from '../src/reasoningTitles.mjs';

const sse = (obj) => `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;

/** A Messages stream: thinking deltas, then an answer */
function claudeStream(thinkingDeltas, answer = 'The answer') {
  return [
    sse({ type: 'message_start', message: { id: 'm', model: 'claude-sonnet-5-5', usage: { input_tokens: 3 } } }),
    sse({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    ...thinkingDeltas.map((t) => sse({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: t } })),
    sse({ type: 'content_block_stop', index: 0 }),
    sse({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    sse({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: answer } }),
    sse({ type: 'content_block_stop', index: 1 }),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }),
    sse({ type: 'message_stop' }),
  ];
}

/** Runs events through the translator and a stage; returns what the client would get */
async function run(events, { requestTitle, breaker = createTitleBreaker(), timeoutMs = 200, maxTitled, onTitle } = {}) {
  const translator = new MessagesToChatSse({ upstreamModel: 'claude-sonnet-5-5', relayThinking: true });
  let out = '';
  const stage = new ReasoningTitleStage({
    requestTitle,
    breaker,
    timeoutMs,
    ...(maxTitled !== undefined ? { maxTitled } : {}),
    ...(onTitle ? { onTitle } : {}),
    emit: (buf) => {
      out += buf.toString('utf8');
    },
  });
  for (const e of events) stage.push(translator.feed(Buffer.from(e)));
  await stage.finish();
  return out;
}

const frames = (out) =>
  out
    .split('\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)));
const reasoningOf = (out) =>
  frames(out)
    .map((f) => f.choices?.[0]?.delta?.reasoning ?? '')
    .join('');
const contentOf = (out) =>
  frames(out)
    .map((f) => f.choices?.[0]?.delta?.content ?? '')
    .join('');

test('each paragraph goes out behind its title, in Claude’s order, the answer after', async () => {
  const asked = [];
  const titles = { 'I’m working': 'Solving for each field', 'I’m weighing': 'Weighing the rotation order' };
  const out = await run(
    claudeStream(['I’m working through the split.', ' It holds.\n', '\nI’m weighing the rotation', ' order now.\n\n']),
    {
      requestTitle: async (p) => {
        asked.push(p);
        return titles[Object.keys(titles).find((k) => p.startsWith(k))];
      },
    },
  );
  assert.deepEqual(asked, ['I’m working through the split. It holds.\n\n', 'I’m weighing the rotation order now.\n\n']);
  assert.equal(
    reasoningOf(out),
    '**Solving for each field**\n\nI’m working through the split. It holds.\n\n' +
      '**Weighing the rotation order**\n\nI’m weighing the rotation order now.\n\n',
  );
  assert.equal(contentOf(out), 'The answer');
  assert.ok(out.indexOf('Weighing the rotation') < out.indexOf('The answer'), 'the answer waits behind the reasoning');
  assert.ok(out.endsWith('data: [DONE]\n\n'));
  // The re-made frames keep the translator's envelope and OpenRouter's shape
  const titled = frames(out).find((f) => f.choices?.[0]?.delta?.reasoning?.startsWith('**'));
  assert.equal(titled.object, 'chat.completion.chunk');
  assert.equal(titled.model, 'claude-sonnet-5-5');
  assert.equal(titled.choices[0].delta.reasoning_details[0].text, titled.choices[0].delta.reasoning);
  assert.equal(titled.choices[0].delta.reasoning_details[0].format, 'anthropic-claude-v1');
});

test('the last paragraph, with no blank line after it, is titled when the thinking ends', async () => {
  const out = await run(claudeStream(['Checking the totals add up']), { requestTitle: async () => 'Checking the totals' });
  assert.equal(reasoningOf(out), '**Checking the totals**\n\nChecking the totals add up');
});

test('OpenAI down: the title falls back to the opening of the paragraph, and the rest of the reply stops asking', async () => {
  let calls = 0;
  const outcomes = [];
  const out = await run(claudeStream(['I’m working through the split: with C as the base.\n\n', 'Now I’m laying out the rotation, field by field.\n\n']), {
    requestTitle: async () => {
      calls += 1;
      throw new Error('503');
    },
    onTitle: (o) => outcomes.push(o),
  });
  assert.equal(
    reasoningOf(out),
    '**I’m working through the split**\n\nI’m working through the split: with C as the base.\n\n' +
      '**Now I’m laying out the rotation, field by field**\n\nNow I’m laying out the rotation, field by field.\n\n',
  );
  assert.ok(calls <= 2, 'at most one call per paragraph already in flight');
  assert.deepEqual(outcomes, ['fallback', 'fallback']);
});

test('a title that does not come in time falls back, and the stream does not wait for it', async () => {
  const started = Date.now();
  const out = await run(claudeStream(['Weighing the options carefully.\n\n']), {
    requestTitle: () => new Promise(() => {}),
    timeoutMs: 50,
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(reasoningOf(out), '**Weighing the options carefully**\n\nWeighing the options carefully.\n\n');
  assert.equal(contentOf(out), 'The answer');
});

test('an unusable answer (empty, all markup) is a failure: fallback', async () => {
  const out = await run(claudeStream(['Checking it.\n\n']), { requestTitle: async () => '***' });
  assert.equal(reasoningOf(out), '**Checking it**\n\nChecking it.\n\n');
});

test('a long paragraph is titled from its opening; the rest streams behind the title', async () => {
  const opening = 'a'.repeat(TITLE_EARLY_CHARS) + ' ';
  let asked = null;
  const out = await run(claudeStream([opening, 'and the rest of it.\n\n', 'Next step.\n\n']), {
    requestTitle: async (p) => {
      asked ??= p;
      return asked === p ? 'Long step' : 'Next step';
    },
  });
  assert.equal(asked, opening, 'the title model saw the opening only');
  assert.equal(reasoningOf(out), `**Long step**\n\n${opening}and the rest of it.\n\n**Next step**\n\nNext step.\n\n`);
});

test('a long paragraph whose blank line is split across deltas still ends there: the next one gets its own title', async () => {
  const opening = 'a'.repeat(TITLE_EARLY_CHARS) + '\n';
  const out = await run(claudeStream([opening, '\nNext step.\n\n']), {
    requestTitle: async (p) => (p.startsWith('Next') ? 'Next step' : 'Long step'),
  });
  assert.equal(reasoningOf(out), `**Long step**\n\n${'a'.repeat(TITLE_EARLY_CHARS)}\n\n**Next step**\n\nNext step.\n\n`);
});

test('two thinking blocks: each paragraph keeps its own block’s `reasoning_details` index', async () => {
  const thinking = (index, text) => [
    sse({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '' } }),
    sse({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: text } }),
    sse({ type: 'content_block_stop', index }),
  ];
  const events = [
    sse({ type: 'message_start', message: { id: 'm', model: 'claude-sonnet-5-5', usage: { input_tokens: 3 } } }),
    ...thinking(0, 'First block, short.'),
    ...thinking(1, 'Second block, short.'),
    sse({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } }),
    sse({ type: 'message_stop' }),
  ];
  const out = await run(events, { requestTitle: async (p) => (p.startsWith('First') ? 'One' : 'Two') });
  assert.equal(reasoningOf(out), '**One**\n\nFirst block, short.\n\n**Two**\n\nSecond block, short.');
  const details = frames(out)
    .map((f) => f.choices?.[0]?.delta?.reasoning_details?.[0])
    .filter(Boolean)
    .map((d) => [d.index, d.text]);
  assert.deepEqual(details, [
    [0, '**One**\n\nFirst block, short.'],
    [1, '\n\n'],
    [1, '**Two**\n\nSecond block, short.'],
  ]);
});

test('a paragraph that already opens with a bold title keeps it', async () => {
  let calls = 0;
  const out = await run(claudeStream(['**Own title**\nBody.\n\n']), {
    requestTitle: async () => {
      calls += 1;
      return 'Other';
    },
  });
  assert.equal(calls, 0);
  assert.equal(reasoningOf(out), '**Own title**\nBody.\n\n');
});

test('past maxTitled paragraphs, the fallback without a call', async () => {
  let calls = 0;
  const out = await run(claudeStream(['One.\n\n', 'Two.\n\n', 'Three.\n\n']), {
    requestTitle: async () => {
      calls += 1;
      return 'Modelled';
    },
    maxTitled: 2,
  });
  assert.equal(calls, 2);
  assert.equal(reasoningOf(out), '**Modelled**\n\nOne.\n\n**Modelled**\n\nTwo.\n\n**Three**\n\nThree.\n\n');
});

test('one breaker failure per response, however many paragraphs were in flight', async () => {
  const breaker = createTitleBreaker({ threshold: 2, coolOffMs: 60_000 });
  let calls = 0;
  const requestTitle = async () => {
    calls += 1;
    throw new Error('503');
  };
  // Three paragraphs in one delta: all three ask before the first failure lands
  await run(claudeStream(['One.\n\nTwo.\n\nThree.\n\n']), { breaker, requestTitle });
  assert.equal(calls, 3);
  assert.equal(breaker.allows(), true);
  // A second failing response is a second failure: the breaker opens
  await run(claudeStream(['Four.\n\n']), { breaker, requestTitle });
  assert.equal(breaker.allows(), false);
});

test('an open breaker skips the call; it opens after repeated failures and closes after its cool-off', async () => {
  let now = 0;
  const breaker = createTitleBreaker({ threshold: 2, coolOffMs: 1000, now: () => now });
  assert.equal(breaker.allows(), true);
  breaker.failure();
  assert.equal(breaker.allows(), true);
  breaker.failure();
  assert.equal(breaker.allows(), false);
  let calls = 0;
  const out = await run(claudeStream(['Step.\n\n']), {
    breaker,
    requestTitle: async () => {
      calls += 1;
      return 'x';
    },
  });
  assert.equal(calls, 0);
  assert.equal(reasoningOf(out), '**Step**\n\nStep.\n\n');
  now = 1000;
  assert.equal(breaker.allows(), true);
  breaker.failure();
  breaker.success();
  breaker.failure();
  assert.equal(breaker.allows(), true, 'a success resets the run of failures');
});

test('abort: held paragraphs go out at once with the fallback, and later frames pass straight through', async () => {
  const translator = new MessagesToChatSse({ upstreamModel: 'x', relayThinking: true });
  let out = '';
  let answer;
  const outcomes = [];
  const stage = new ReasoningTitleStage({
    requestTitle: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
    breaker: createTitleBreaker(),
    timeoutMs: 60_000,
    onTitle: (o) => outcomes.push(o),
    emit: (b) => {
      out += b.toString('utf8');
    },
  });
  const events = claudeStream(['Held paragraph.\n\n']);
  for (const e of events.slice(0, 4)) stage.push(translator.feed(Buffer.from(e)));
  assert.ok(!out.includes('Held paragraph'), 'held while its title is pending');
  stage.abort();
  assert.ok(out.includes('**Held paragraph**'), 'out at once, fallback title');
  for (const e of events.slice(4)) stage.push(translator.feed(Buffer.from(e)));
  assert.match(out, /"usage"/, 'the usage frame still reaches the stages behind');
  assert.ok(out.endsWith('data: [DONE]\n\n'));
  await stage.finish();
  // The model's answer comes after all: the paragraph already went out with
  // the fallback, and that is what is counted
  answer('Too late');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(outcomes, ['fallback']);
  assert.ok(!out.includes('Too late'));
});

test('abort with the translator’s error: reasoning in the same chunk gets the fallback, the error is not held, no title is asked', async () => {
  const translator = new MessagesToChatSse({ upstreamModel: 'x', relayThinking: true });
  let out = '';
  let calls = 0;
  let answer;
  const outcomes = [];
  const stage = new ReasoningTitleStage({
    requestTitle: () => {
      calls += 1;
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
    breaker: createTitleBreaker(),
    timeoutMs: 60_000,
    onTitle: (o) => outcomes.push(o),
    emit: (b) => {
      out += b.toString('utf8');
    },
  });
  const events = claudeStream(['Held paragraph.\n\n', 'Half a thought']).slice(0, 4);
  for (const e of events.slice(0, 3)) stage.push(translator.feed(Buffer.from(e)));
  // The second paragraph and an in-band error arrive in one chunk
  const last = translator.feed(Buffer.from(events[3] + sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } })));
  assert.ok(translator.failed);
  stage.abort(last);
  assert.equal(reasoningOf(out), '**Held paragraph**\n\nHeld paragraph.\n\n**Half a thought**\n\nHalf a thought');
  assert.ok(out.endsWith('"code":502}}\n\n'), 'the error frame goes out last');
  await stage.finish();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1, 'only the paragraph held before the error asked');
  answer('Too late');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(outcomes, ['fallback', 'fallback']);
});

test('fallbackTitle: first clause, cut at a word, markup removed', () => {
  assert.equal(fallbackTitle("I'm working through the split: with C as the base unit"), "I'm working through the split");
  assert.equal(fallbackTitle('**Bold** start, then text.'), 'Bold start, then text');
  assert.equal(
    fallbackTitle('A very long opening sentence that keeps going well past the sixty character limit without stopping'),
    'A very long opening sentence that keeps going well past the…',
  );
  assert.equal(fallbackTitle('漢'.repeat(80)), '漢'.repeat(60) + '…');
  assert.equal(fallbackTitle('   '), 'Thinking');
  assert.ok(!fallbackTitle('a *b* c\nd').includes('*'));
  assert.ok(!fallbackTitle('a *b* c\nd').includes('\n'));
});

test('cleanTitle: one plain line, no quotes or final punctuation, never a `*`', () => {
  assert.equal(cleanTitle('"Checking the yield math."'), 'Checking the yield math');
  assert.equal(cleanTitle('**Weighing options**\nmore'), 'Weighing options');
  assert.equal(cleanTitle('Title: Planning the trip'), 'Planning the trip');
  assert.equal(cleanTitle(''), null);
  assert.equal(cleanTitle(null), null);
  assert.equal(cleanTitle('x'.repeat(200)).length, 81);
});

test('the request header: 1 or true, case-insensitive', () => {
  assert.equal(wantsReasoningTitles({ 'x-ppq-reasoning-titles': '1' }), true);
  assert.equal(wantsReasoningTitles({ 'x-ppq-reasoning-titles': ' TRUE ' }), true);
  assert.equal(wantsReasoningTitles({ 'x-ppq-reasoning-titles': ['1', '0'] }), true);
  assert.equal(wantsReasoningTitles({ 'x-ppq-reasoning-titles': '0' }), false);
  assert.equal(wantsReasoningTitles({}), false);
  assert.equal(wantsReasoningTitles(undefined), false);
});

test('the title request: gpt-4o-mini, zero data retention, bounded input and output', () => {
  const body = buildTitleRequest('x'.repeat(5000));
  assert.equal(body.model, REASONING_TITLE_MODEL);
  assert.deepEqual(body.provider, { zdr: true });
  assert.equal(body.stream, false);
  assert.ok(body.max_tokens <= 32);
  assert.equal(body.messages[1].content.length, 1200);
});

function haveOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('the OpenRouter titler: path, auth, body, and the answer read back', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reasoning-titler-'));
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', keyPath, '-out', certPath], { stdio: 'pipe' });
  const seen = [];
  let status = 200;
  const server = https.createServer({ key: readFileSync(keyPath), cert: readFileSync(certPath) }, (req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '"Checking the math."' } }] }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const agentRequest = (opts, cb) => https.request({ ...opts, rejectUnauthorized: false }, cb);
  try {
    const titler = createOpenRouterTitler({ port, host: 'localhost', key: 'or-key', request: agentRequest });
    assert.equal(await titler('Some reasoning.'), 'Checking the math');
    assert.equal(seen[0].path, '/api/v1/chat/completions');
    assert.equal(seen[0].auth, 'Bearer or-key');
    assert.equal(seen[0].body.model, 'openai/gpt-4o-mini');
    assert.equal(seen[0].body.messages[1].content, 'Some reasoning.');
    status = 503;
    await assert.rejects(titler('Again.'), /status 503/);
    await assert.rejects(createOpenRouterTitler({ port, host: 'localhost', key: '' })('x'), /no openrouter/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
