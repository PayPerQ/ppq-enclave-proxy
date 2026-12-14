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
  isOpenRouterClaudeModel,
  MAX_FRAME_CHARS,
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
/** Every `reasoning_details` entry, in order, as a client that keeps them for a replay collects them */
const detailsOf = (out) => frames(out).flatMap((f) => f.choices?.[0]?.delta?.reasoning_details ?? []);
const detailsTextOf = (out) => detailsOf(out).map((d) => d.text ?? '').join('');

/** The titles the web app reads in reasoning text: its reasoningSteps.ts TITLE_LINE, verbatim */
const WEB_APP_TITLE_LINE = /(?:^|\n|(?<=[.!?]))\*\*([^*\n]{1,120})\*\*[ \t]*(?=\n)/g;
const webAppTitles = (text) => [...text.matchAll(WEB_APP_TITLE_LINE)].map((m) => m[1]);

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
  assert.equal(titled.choices[0].delta.reasoning_details[0].format, 'anthropic-claude-v1');
  // Titles are in `reasoning` only: `reasoning_details` carry Claude's own text
  assert.equal(detailsTextOf(out), 'I’m working through the split. It holds.\n\nI’m weighing the rotation order now.\n\n');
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
  // The translator's own entries, untitled, each under its own block's index
  assert.deepEqual(
    detailsOf(out).map((d) => [d.index, d.text]),
    [
      [0, 'First block, short.'],
      [1, '\n\nSecond block, short.'],
    ],
  );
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

test('the title request: Claude Haiku 5.5 without thinking, zero data retention, bounded input and output', () => {
  const body = buildTitleRequest('x'.repeat(5000));
  assert.equal(body.model, REASONING_TITLE_MODEL);
  assert.equal(REASONING_TITLE_MODEL, 'anthropic/claude-haiku-5.5');
  // Haiku 5.5 thinks unless told not to, and rejects a non-default temperature
  assert.deepEqual(body.reasoning, { enabled: false });
  assert.equal('temperature' in body, false);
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
    assert.equal(seen[0].body.model, 'anthropic/claude-haiku-5.5');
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

// OpenRouter's own stream for a Claude model, as it came on 2026-12-14 for
// Claude Sonnet 5.5 with a web search: every frame carries `role` and an empty
// `content`, a whole thinking block arrives in one frame, the first one with
// its signature in `reasoning_details`, and the search's citations come
// between the blocks
const OR_ENVELOPE = { id: 'gen-1', object: 'chat.completion.chunk', created: 1, model: 'anthropic/claude-sonnet-5.5', provider: 'Google' };
const orFrame = (delta, extra = {}) =>
  `data: ${JSON.stringify({ ...OR_ENVELOPE, choices: [{ index: 0, delta: { role: 'assistant', content: '', ...delta }, finish_reason: null, native_finish_reason: null }], ...extra })}\n\n`;
const OR_PARA_1 = 'I need recent protocol changes, so I’ll search first.\n\n';
const OR_PARA_2 = 'I’m working out the current date and what shipped this year.\n\n';
const OR_PARA_3 = 'I’m now weighing the monetary policy of each coin.\n\n';
const OR_SIGNATURE = 'U0lHTkFUVVJFLU9QRU5ST1VURVI=';
const OR_CITATIONS = orFrame({ annotations: [{ type: 'url_citation', url_citation: { url: 'https://example.com/halving', title: 'Halving', start_index: 0, end_index: 0 } }] });

/**
 * Pushes raw chat-completions frames into a stage, as server.mjs does for
 * OpenRouter: no translator, and only frames a Claude model served
 */
async function runRaw(rawFrames, { requestTitle, timeoutMs = 200 } = {}) {
  let out = '';
  const stage = new ReasoningTitleStage({
    requestTitle,
    breaker: createTitleBreaker(),
    timeoutMs,
    acceptsModel: isOpenRouterClaudeModel,
    emit: (buf) => {
      out += buf.toString('utf8');
    },
  });
  for (const f of rawFrames) stage.push(Buffer.from(f));
  await stage.finish();
  return out;
}

test('OpenRouter’s Claude stream: each paragraph titled, citations and answer untouched and in order', async () => {
  const asked = [];
  const out = await runRaw(
    [
      orFrame({
        reasoning: OR_PARA_1,
        reasoning_details: [{ type: 'reasoning.text', text: OR_PARA_1, signature: OR_SIGNATURE, format: 'anthropic-claude-v1', index: 0 }],
      }),
      ': OPENROUTER PROCESSING\n\n',
      OR_CITATIONS,
      orFrame({ reasoning: OR_PARA_2 + OR_PARA_3 }),
      orFrame({ content: 'Bitcoin is fixed at 21M.' }),
      `data: ${JSON.stringify({ ...OR_ENVELOPE, choices: [{ index: 0, delta: { role: 'assistant', content: '', reasoning: null }, finish_reason: 'stop' }] })}\n\n`,
      orFrame({}, { usage: { prompt_tokens: 90, completion_tokens: 777, cost: 0.01 } }),
      'data: [DONE]\n\n',
    ],
    {
      requestTitle: async (p) => {
        asked.push(p);
        if (p.startsWith('I need')) return 'Searching for recent changes';
        if (p.startsWith('I’m working')) return 'Working out the date';
        return 'Weighing monetary policy';
      },
    },
  );
  assert.deepEqual(asked, [OR_PARA_1, OR_PARA_2, OR_PARA_3]);
  assert.equal(
    reasoningOf(out),
    `**Searching for recent changes**\n\n${OR_PARA_1}**Working out the date**\n\n${OR_PARA_2}**Weighing monetary policy**\n\n${OR_PARA_3}`,
  );
  assert.equal(contentOf(out), 'Bitcoin is fixed at 21M.');
  // The citations and the keepalive go out as they came, between the blocks
  assert.ok(out.includes(OR_CITATIONS), 'the citations frame is unchanged');
  assert.ok(out.includes(': OPENROUTER PROCESSING\n\n'));
  assert.ok(out.indexOf('Searching for recent changes') < out.indexOf(OR_CITATIONS));
  assert.ok(out.indexOf(OR_CITATIONS) < out.indexOf('Working out the date'));
  assert.ok(out.indexOf('Weighing monetary policy') < out.indexOf('Bitcoin is fixed'), 'the answer waits behind the reasoning');
  // The titled frames keep OpenRouter's envelope and delta shape
  const titled = frames(out).filter((f) => f.choices?.[0]?.delta?.reasoning?.startsWith('**'));
  assert.equal(titled.length, 3);
  for (const f of titled) {
    assert.equal(f.model, 'anthropic/claude-sonnet-5.5');
    assert.equal(f.provider, 'Google');
    assert.equal(f.choices[0].delta.role, 'assistant');
    assert.equal(f.choices[0].delta.content, '');
    assert.equal(f.choices[0].native_finish_reason, null);
  }
  // `reasoning_details` go out exactly as OpenRouter sent them: Claude's own
  // text, with its signature, so a replay still verifies
  assert.deepEqual(detailsOf(out), [
    { type: 'reasoning.text', text: OR_PARA_1, signature: OR_SIGNATURE, format: 'anthropic-claude-v1', index: 0 },
  ]);
  assert.deepEqual(webAppTitles(reasoningOf(out)), ['Searching for recent changes', 'Working out the date', 'Weighing monetary policy']);
  // The usage frame, which the settle reads, passes through
  assert.equal(frames(out).find((f) => f.usage)?.usage.completion_tokens, 777);
  assert.ok(out.endsWith('data: [DONE]\n\n'));
});

test('a keepalive inside a paragraph does not split it', async () => {
  const asked = [];
  const out = await runRaw(
    [orFrame({ reasoning: 'I’m checking' }), ': OPENROUTER PROCESSING\n\n', orFrame({ reasoning: ' the totals.\n\n' }), orFrame({ content: 'Done.' })],
    {
      requestTitle: async (p) => {
        asked.push(p);
        return 'Checking the totals';
      },
    },
  );
  assert.deepEqual(asked, ['I’m checking the totals.\n\n']);
  assert.equal(reasoningOf(out), '**Checking the totals**\n\nI’m checking the totals.\n\n');
});

test('a frame with text beside its reasoning, or an empty reasoning with a signature, passes through as it came', async () => {
  const withText = orFrame({ content: 'Hello', reasoning: 'Thinking.' });
  const signatureOnly = orFrame({ reasoning: '', reasoning_details: [{ type: 'reasoning.text', signature: OR_SIGNATURE, format: 'anthropic-claude-v1', index: 0 }] });
  let calls = 0;
  const out = await runRaw([withText, signatureOnly], {
    requestTitle: async () => {
      calls += 1;
      return 'Never asked';
    },
  });
  assert.equal(out, withText + signatureOnly);
  assert.equal(calls, 0);
});

test('isOpenRouterClaudeModel: Claude ids on OpenRouter, variant suffixes and `~` aliases included', () => {
  assert.equal(isOpenRouterClaudeModel('anthropic/claude-sonnet-5.5'), true);
  assert.equal(isOpenRouterClaudeModel('anthropic/claude-opus-5.5:online'), true);
  assert.equal(isOpenRouterClaudeModel('~anthropic/claude-sonnet-latest'), true);
  assert.equal(isOpenRouterClaudeModel('~openai/gpt-latest'), false);
  assert.equal(isOpenRouterClaudeModel('openai/gpt-5.5'), false);
  assert.equal(isOpenRouterClaudeModel('claude-sonnet-5-5'), false, 'a direct wire id is not an OpenRouter one');
  assert.equal(isOpenRouterClaudeModel(undefined), false);
});

test('a model OpenRouter fell back to is not Claude: its reasoning is never sent for a title, and passes through as it came', async () => {
  const deepseek = (delta, extra = {}) =>
    orFrame(delta, { model: 'deepseek/deepseek-r1', provider: 'DeepSeek', ...extra });
  const input = [
    deepseek({ reasoning: 'Private reasoning from another model.\n\n' }),
    deepseek({ reasoning: 'More of it.\n\n' }),
    deepseek({ content: 'An answer.' }),
    'data: [DONE]\n\n',
  ];
  let calls = 0;
  const out = await runRaw(input, {
    requestTitle: async () => {
      calls += 1;
      return 'Never asked';
    },
  });
  assert.equal(calls, 0);
  assert.equal(out, input.join(''));
});

test('a signature in a frame of its own: the reasoning is titled, `reasoning_details` still add up to the text it signs', async () => {
  // The order a client sees when a block's signature comes after its text
  const text1 = 'I’m checking the halving schedule.\n\n';
  const text2 = 'I’m comparing supply caps.';
  const out = await runRaw(
    [
      orFrame({ reasoning: text1, reasoning_details: [{ type: 'reasoning.text', text: text1, format: 'anthropic-claude-v1', index: 0 }] }),
      orFrame({ reasoning: text2, reasoning_details: [{ type: 'reasoning.text', text: text2, format: 'anthropic-claude-v1', index: 0 }] }),
      orFrame({ reasoning: '', reasoning_details: [{ type: 'reasoning.text', text: '', signature: OR_SIGNATURE, format: 'anthropic-claude-v1', index: 0 }] }),
      orFrame({ content: 'Answer.' }),
    ],
    { requestTitle: async (p) => (p.startsWith('I’m checking') ? 'Checking the halving' : 'Comparing supply caps') },
  );
  assert.equal(reasoningOf(out), `**Checking the halving**\n\n${text1}**Comparing supply caps**\n\n${text2}`);
  // What a client would replay for block 0: Claude's own text and signature
  const block = detailsOf(out).filter((d) => d.index === 0);
  assert.equal(block.map((d) => d.text).join(''), text1 + text2);
  assert.equal(block.filter((d) => d.signature).map((d) => d.signature).join(), OR_SIGNATURE);
});

test('CRLF frames, split anywhere: each paragraph goes out titled as soon as its title is in, not at the end', async () => {
  let out = '';
  const stage = new ReasoningTitleStage({
    requestTitle: async () => 'Checking the totals',
    breaker: createTitleBreaker(),
    timeoutMs: 200,
    acceptsModel: isOpenRouterClaudeModel,
    emit: (buf) => {
      out += buf.toString('utf8');
    },
  });
  const crlf = (frame) => frame.replace(/\n\n$/, '\r\n\r\n');
  const stream = crlf(orFrame({ reasoning: 'I’m checking the totals.\n\n' })) + ': OPENROUTER PROCESSING\r\n\r\n' + crlf(orFrame({ content: 'Done.' }));
  // Split inside the CRLF pairs, one character at a time around them
  const cuts = [];
  for (let i = 0; i < stream.length; i += 1) if (stream[i] === '\r' || stream[i] === '\n') cuts.push(i + 1);
  let last = 0;
  for (const cut of cuts) {
    stage.push(Buffer.from(stream.slice(last, cut)));
    last = cut;
  }
  stage.push(Buffer.from(stream.slice(last)));
  await new Promise((r) => setImmediate(r));
  assert.match(out, /\*\*Checking the totals\*\*/, 'titled before the stream ends');
  assert.ok(out.includes('Done.'), 'the answer is not held to the end');
  await stage.finish();
  assert.equal(reasoningOf(out), '**Checking the totals**\n\nI’m checking the totals.\n\n');
  assert.equal(contentOf(out), 'Done.');
  assert.ok(out.includes(': OPENROUTER PROCESSING\r\n\r\n'), 'the keepalive goes out as it came');
});

test('a `data:` line without the space is read as one, and so is text with a raw U+2028 in it', async () => {
  const frame = orFrame({ reasoning: 'Weighing the options.\n\n' }).replace(/^data: /, 'data:');
  const out = await runRaw([frame], { requestTitle: async () => 'Weighing options' });
  assert.equal(reasoningOf(out), '**Weighing options**\n\nWeighing the options.\n\n');
  // JSON.stringify leaves U+2028 raw, and it is a line terminator to a regex
  const separated = 'One line\u2028the next.\n\n';
  const out2 = await runRaw([orFrame({ reasoning: separated })], { requestTitle: async () => 'Reading lines' });
  assert.equal(reasoningOf(out2), `**Reading lines**\n\n${separated}`);
});

test('a frame that never ends is not held past MAX_FRAME_CHARS: it passes through untitled', async () => {
  let out = '';
  let calls = 0;
  const stage = new ReasoningTitleStage({
    requestTitle: async () => {
      calls += 1;
      return 'Never asked';
    },
    breaker: createTitleBreaker(),
    acceptsModel: isOpenRouterClaudeModel,
    emit: (buf) => {
      out += buf.toString('utf8');
    },
  });
  stage.push(Buffer.from(orFrame({ reasoning: 'Held paragraph' })));
  const endless = 'data: ' + 'x'.repeat(MAX_FRAME_CHARS);
  stage.push(Buffer.from(endless.slice(0, MAX_FRAME_CHARS / 2)));
  assert.ok(!out.includes('x'.repeat(10)), 'held while under the bound');
  stage.push(Buffer.from(endless.slice(MAX_FRAME_CHARS / 2)));
  assert.ok(out.endsWith(endless), 'out at once past the bound');
  assert.match(reasoningOf(out.slice(0, out.indexOf(endless))), /^\*\*Held paragraph\*\*\n\nHeld paragraph$/, 'what was held goes out first, with the fallback');
  stage.push(Buffer.from('more\n\n'));
  assert.ok(out.endsWith('more\n\n'), 'and later bytes pass straight through');
  await stage.finish();
  assert.equal(calls, 0);
});

test('every title starts a line of its own after a blank one, where the web app reads it', async () => {
  // Two blocks with no blank line between them, and a paragraph that opens with spaces
  const block = (text, index) =>
    orFrame({ reasoning: text, reasoning_details: [{ type: 'reasoning.text', text, format: 'anthropic-claude-v1', index }] });
  const out = await runRaw([block('First block', 0), block('Second block', 1), block('\n\n   Indented start.\n\n  Spaced.', 2)], {
    requestTitle: async (p) => ({ Fi: 'One', Se: 'Two', In: 'Three', Sp: 'Four' })[p.slice(0, 2)],
  });
  const reasoning = reasoningOf(out);
  assert.equal(
    reasoning,
    '**One**\n\nFirst block\n\n**Two**\n\nSecond block\n\n**Three**\n\nIndented start.\n\n**Four**\n\nSpaced.',
  );
  assert.deepEqual(webAppTitles(reasoning), ['One', 'Two', 'Three', 'Four']);
  // `reasoning_details` are untouched: each block's own text, under its own index
  assert.deepEqual(
    detailsOf(out).map((d) => [d.index, d.text]),
    [
      [0, 'First block'],
      [1, 'Second block'],
      [2, '\n\n   Indented start.\n\n  Spaced.'],
    ],
  );
});

test('a frame for another choice than the first passes through as it came', async () => {
  const second = `data: ${JSON.stringify({ ...OR_ENVELOPE, choices: [{ index: 1, delta: { reasoning: 'Other choice.\n\n' }, finish_reason: null }] })}\n\n`;
  let calls = 0;
  const out = await runRaw([second], {
    requestTitle: async () => {
      calls += 1;
      return 'Never asked';
    },
  });
  assert.equal(out, second);
  assert.equal(calls, 0);
});

test('a frame ended by CRs only, last in the stream, is still read and titled at the end', async () => {
  // Its last CR is the stream's last byte: held during push, as it might have
  // been half of a CRLF
  const crOnly = orFrame({ reasoning: 'Checking the totals.\n\n' }).replace(/\n\n$/, '\r\r');
  const out = await runRaw([crOnly], { requestTitle: async () => 'Checking the totals' });
  assert.equal(reasoningOf(out), '**Checking the totals**\n\nChecking the totals.\n\n');
  // A frame that never ended still goes out as it came
  const partial = 'data: {"partial';
  const out2 = await runRaw([orFrame({ content: 'Done.' }), partial], { requestTitle: async () => 'Never asked' });
  assert.ok(out2.endsWith(partial));
});

test('reasoning that passes through beside text still counts: the next title starts on a line of its own', async () => {
  const asked = [];
  const mixed = orFrame({ content: 'Hello', reasoning: 'Thinking.' });
  const out = await runRaw([mixed, orFrame({ reasoning: 'Next step.\n\n' })], {
    requestTitle: async (p) => {
      asked.push(p);
      return 'Taking the next step';
    },
  });
  assert.deepEqual(asked, ['Next step.\n\n'], 'the passed-through reasoning is never sent for a title');
  assert.ok(out.startsWith(mixed), 'the mixed frame goes out as it came');
  const reasoning = reasoningOf(out);
  assert.equal(reasoning, 'Thinking.\n\n**Taking the next step**\n\nNext step.\n\n');
  assert.deepEqual(webAppTitles(reasoning), ['Taking the next step']);
});
