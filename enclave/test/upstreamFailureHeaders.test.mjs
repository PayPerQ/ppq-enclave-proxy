// What a failed attempt's response headers may add to a trace: an opaque id,
// a bounded wait and a limit name from a closed list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureHeaderFields, failureHeaderMembers, RATE_LIMIT_KINDS, retryAfterSeconds, upstreamRequestId } from '../src/upstreamFailureHeaders.mjs';
import { sanitizeTrace } from '../src/trace.mjs';
import { TINFOIL_PROVIDER } from '../src/tinfoil.mjs';

test('the provider request id is taken from the first header that carries an id-shaped value', () => {
  assert.deepEqual(failureHeaderFields({ 'request-id': 'req_011CiYFNg8q1uzMALFERAp1m' }, 400, 'anthropic'), { request_id: 'req_011CiYFNg8q1uzMALFERAp1m' });
  assert.deepEqual(failureHeaderFields({ 'x-request-id': ['a1b2c3d4-e5f6-7890-abcd-ef0123456789'] }, 500, 'openai'), {
    request_id: 'a1b2c3d4-e5f6-7890-abcd-ef0123456789',
  });
  assert.deepEqual(failureHeaderFields({ 'request-id': 'has spaces in it', 'x-request-id': 'short' }, 400, 'anthropic'), {});
  assert.equal(upstreamRequestId('x'.repeat(97)), undefined);
  assert.equal(upstreamRequestId('<script>alert(1)</script>'), undefined);
});

test('a 429 adds the wait and which limit was spent; other statuses do not', () => {
  const headers = {
    'request-id': 'req_011CiYFNg8q1uzMALFERAp1m',
    'retry-after': '37',
    'anthropic-ratelimit-requests-remaining': '12',
    'anthropic-ratelimit-input-tokens-remaining': '0',
    'anthropic-ratelimit-output-tokens-remaining': '0',
  };
  assert.deepEqual(failureHeaderFields(headers, 429, 'anthropic'), { request_id: 'req_011CiYFNg8q1uzMALFERAp1m', retry_after: 37, limit: 'input_tokens' });
  assert.deepEqual(failureHeaderFields(headers, 400, 'anthropic'), { request_id: 'req_011CiYFNg8q1uzMALFERAp1m' });
  assert.deepEqual(failureHeaderFields({ 'retry-after': '1.2' }, 429, 'respan'), { retry_after: 2 });
});

test('retry-after is whole seconds within a day, or nothing', () => {
  assert.equal(retryAfterSeconds('0'), 0);
  assert.equal(retryAfterSeconds('86400'), 86400);
  for (const bad of ['86401', '-1', 'Wed, 21 Oct 2026 07:28:00 GMT', '1e9', '', '12 seconds', null, undefined, NaN, Infinity]) {
    assert.equal(retryAfterSeconds(bad), undefined, String(bad));
  }
});

test('nothing is read without a provider, for a status-only provider, or without headers', () => {
  const headers = { 'request-id': 'req_011CiYFNg8q1uzMALFERAp1m', 'retry-after': '5' };
  assert.deepEqual(failureHeaderFields(headers, 429, undefined), {});
  assert.deepEqual(failureHeaderFields(headers, 429, TINFOIL_PROVIDER), {});
  assert.deepEqual(failureHeaderFields(undefined, 429, 'anthropic'), {});
});

test('the trace boundary keeps the three members only in their bounded shapes', () => {
  assert.deepEqual(failureHeaderMembers({ provider: 'anthropic', status: 429, request_id: 'req_011CiYFNg8q1uzMALFERAp1m', retry_after: 12, limit: 'requests' }), {
    request_id: 'req_011CiYFNg8q1uzMALFERAp1m',
    retry_after: 12,
    limit: 'requests',
  });
  assert.deepEqual(failureHeaderMembers({ provider: 'anthropic', status: 429, request_id: 'the user said hello', retry_after: 9e9, limit: 'everything' }), {});
  for (const kind of RATE_LIMIT_KINDS) assert.equal(failureHeaderMembers({ provider: 'anthropic', status: 429, limit: kind }).limit, kind);
  // The wait and the limit belong to a 429; a status-only provider keeps nothing.
  assert.deepEqual(failureHeaderMembers({ provider: 'anthropic', status: 400, request_id: 'req_011CiYFNg8q1uzMALFERAp1m', retry_after: 12, limit: 'requests' }), {
    request_id: 'req_011CiYFNg8q1uzMALFERAp1m',
  });
  assert.deepEqual(failureHeaderMembers({ provider: TINFOIL_PROVIDER, status: 429, request_id: 'req_011CiYFNg8q1uzMALFERAp1m', retry_after: 12 }), {});
  assert.deepEqual(failureHeaderMembers({ request_id: 'req_011CiYFNg8q1uzMALFERAp1m' }), {});
  const trace = sanitizeTrace({
    route: {
      chosen: 'openrouter',
      failed: [
        { provider: 'anthropic', status: 429, request_id: 'req_011CiYFNg8q1uzMALFERAp1m', retry_after: 30, limit: 'output_tokens' },
        { provider: 'respan', status: 429, request_id: 'a b', retry_after: '5 minutes', limit: 'prompt text' },
      ],
    },
  });
  assert.deepEqual(trace.route.failed[0], { provider: 'anthropic', status: 429, class: 'http_4xx', request_id: 'req_011CiYFNg8q1uzMALFERAp1m', retry_after: 30, limit: 'output_tokens' });
  assert.deepEqual(trace.route.failed[1], { provider: 'respan', status: 429, class: 'http_4xx' });
});

test('a 5xx body gets the short wait, a 4xx the default', async () => {
  const { failureBodyOptions, FAILURE_BODY_5XX_TIMEOUT_MS } = await import('../src/directFailureBody.mjs');
  assert.deepEqual(failureBodyOptions(503), { timeoutMs: FAILURE_BODY_5XX_TIMEOUT_MS });
  assert.equal(FAILURE_BODY_5XX_TIMEOUT_MS <= 250, true);
  for (const s of [400, 404, 499, undefined, '503']) assert.equal(failureBodyOptions(s), undefined, String(s));
});
