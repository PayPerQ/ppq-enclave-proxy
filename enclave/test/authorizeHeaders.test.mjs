import { test } from 'node:test';
import assert from 'node:assert/strict';
import { authorizeHeaders, AUTHORIZE_FORWARDED_HEADERS } from '../src/authorizeHeaders.mjs';
import { enclaveClientIpMac } from '../src/passthrough.mjs';

const base = { host: 'hp.example', bodyLength: 42 };
// 2026-09-17T12:00:30Z → unix minute 29827800
const NOW = 29_827_800 * 60_000 + 30_000;

test('carries the credential allow-list and the fixed envelope; the intent header only for a title request', () => {
  const h = authorizeHeaders(
    {
      authorization: 'Bearer sk-1',
      'x-api-key': 'sk-2',
      'x-credit-id': 'c-3',
      'x-query-source': 'web',
      'x-ppq-intent': 'title',
      'user-agent': 'pentest-harness/1.0',
      cookie: 'not forwarded',
    },
    { ...base, titleIntent: true },
  );
  assert.deepEqual(h, {
    'content-type': 'application/json',
    'content-length': 42,
    host: 'hp.example',
    authorization: 'Bearer sk-1',
    'x-api-key': 'sk-2',
    'x-credit-id': 'c-3',
    'x-query-source': 'web',
    'x-ppq-intent': 'title',
    // The caller's User-Agent rides under its own name, bounded (below).
    'x-ppq-client-user-agent': 'pentest-harness/1.0',
  });
  assert.deepEqual([...AUTHORIZE_FORWARDED_HEADERS], ['authorization', 'x-api-key', 'x-credit-id', 'x-query-source']);
});

test('x-ppq-intent is dropped unless the caller declares a title request', () => {
  const client = { 'x-credit-id': 'c-3', 'x-ppq-intent': 'title' };
  assert.equal('x-ppq-intent' in authorizeHeaders(client, base), false);
  assert.equal('x-ppq-intent' in authorizeHeaders(client, { ...base, titleIntent: false }), false);
  assert.equal('x-ppq-intent' in authorizeHeaders(client, { ...base, titleIntent: 'yes' }), false);
  assert.equal(authorizeHeaders(client, { ...base, titleIntent: true })['x-ppq-intent'], 'title');
  assert.equal('x-ppq-intent' in authorizeHeaders({ 'x-credit-id': 'c-3' }, { ...base, titleIntent: true }), false);
});

test('adds the MAC pair only when BOTH the socket address and the secret are present', () => {
  const withBoth = authorizeHeaders({}, { ...base, clientIp: '203.0.113.9', secret: 's3cret', now: NOW });
  assert.equal(withBoth['x-ppq-client-ip'], '203.0.113.9');
  assert.equal(withBoth['x-ppq-client-ip-mac'], enclaveClientIpMac('203.0.113.9', 29_827_800, 's3cret'));

  const noSecret = authorizeHeaders({}, { ...base, clientIp: '203.0.113.9', secret: '', now: NOW });
  assert.equal(noSecret['x-ppq-client-ip'], undefined);
  assert.equal(noSecret['x-ppq-client-ip-mac'], undefined);

  const noIp = authorizeHeaders({}, { ...base, clientIp: undefined, secret: 's3cret', now: NOW });
  assert.equal(noIp['x-ppq-client-ip'], undefined);
  assert.equal(noIp['x-ppq-client-ip-mac'], undefined);

  const v6 = authorizeHeaders({}, { ...base, clientIp: '2001:db8::1', secret: 's3cret', now: NOW });
  assert.equal(v6['x-ppq-client-ip'], '2001:db8::1');
  assert.equal(v6['x-ppq-client-ip-mac'], enclaveClientIpMac('2001:db8::1', 29_827_800, 's3cret'));
});

test('presents the settle secret as x-enclave-secret whenever one is configured (hp #1069)', () => {
  const h = authorizeHeaders({ 'x-enclave-secret': 'from-client' }, { ...base, secret: 's3cret', now: NOW });
  assert.equal(h['x-enclave-secret'], 's3cret');
  // Without a socket address the secret still goes: identity does not depend on the MAC pair.
  assert.equal(h['x-ppq-client-ip'], undefined);

  // No secret configured: nothing is sent, and a client cannot smuggle one in.
  for (const none of ['', undefined, 7]) {
    const h2 = authorizeHeaders({ 'x-enclave-secret': 'from-client' }, { ...base, secret: none });
    assert.equal('x-enclave-secret' in h2, false, String(none));
  }
});

test('the MAC is over the current unix minute, so it rolls with the clock (hp accepts current or previous)', () => {
  const a = authorizeHeaders({}, { ...base, clientIp: '1.2.3.4', secret: 'k', now: NOW });
  const b = authorizeHeaders({}, { ...base, clientIp: '1.2.3.4', secret: 'k', now: NOW + 60_000 });
  assert.notEqual(a['x-ppq-client-ip-mac'], b['x-ppq-client-ip-mac']);
  assert.equal(a['x-ppq-client-ip-mac'], enclaveClientIpMac('1.2.3.4', Math.floor(NOW / 60_000), 'k'));
});

test('a client-supplied x-ppq-client-ip pair never reaches hp, with or without a socket address', () => {
  const forged = { 'x-ppq-client-ip': '9.9.9.9', 'x-ppq-client-ip-mac': 'deadbeef', 'x-forwarded-for': '9.9.9.9', 'x-real-ip': '9.9.9.9' };
  const without = authorizeHeaders(forged, { ...base, secret: 's3cret', now: NOW });
  assert.equal(without['x-ppq-client-ip'], undefined);
  assert.equal(without['x-ppq-client-ip-mac'], undefined);
  assert.equal(without['x-forwarded-for'], undefined);
  assert.equal(without['x-real-ip'], undefined);

  const withSocket = authorizeHeaders(forged, { ...base, clientIp: '203.0.113.9', secret: 's3cret', now: NOW });
  assert.equal(withSocket['x-ppq-client-ip'], '203.0.113.9');
  assert.equal(withSocket['x-ppq-client-ip-mac'], enclaveClientIpMac('203.0.113.9', 29_827_800, 's3cret'));
});

test('non-string or empty header values are not forwarded', () => {
  const h = authorizeHeaders({ authorization: ['a', 'b'], 'x-credit-id': '', 'x-api-key': 7 }, base);
  assert.equal(h.authorization, undefined);
  assert.equal(h['x-credit-id'], undefined);
  assert.equal(h['x-api-key'], undefined);
  // And a missing headers object is tolerated.
  assert.equal(authorizeHeaders(undefined, base).host, 'hp.example');
});

test('sets x-request-id from the explicit id the enclave resolved', () => {
  const h = authorizeHeaders({}, { ...base, requestId: 'enc-1759000000000-abc123' });
  assert.equal(h['x-request-id'], 'enc-1759000000000-abc123');
  const client = authorizeHeaders({}, { ...base, requestId: 'req-client.1_2' });
  assert.equal(client['x-request-id'], 'req-client.1_2');
});

test('sends no x-request-id when no id is given, even if the client sent one', () => {
  assert.equal('x-request-id' in authorizeHeaders({}, base), false);
  assert.equal('x-request-id' in authorizeHeaders({ 'x-request-id': 'from-client' }, base), false);
  assert.equal('x-request-id' in authorizeHeaders({}, { ...base, requestId: '' }), false);
});

test('the explicit id wins over a different client-supplied x-request-id', () => {
  const h = authorizeHeaders({ 'x-request-id': 'from-client' }, { ...base, requestId: 'enc-1759000000000-zz' });
  assert.equal(h['x-request-id'], 'enc-1759000000000-zz');
});

test('an id outside the accepted correlation-id shape is left out, never truncated', () => {
  for (const bad of ['a'.repeat(65), 'has space', 'semi;colon', 'line\nbreak', '../x/y', 42, null]) {
    assert.equal('x-request-id' in authorizeHeaders({}, { ...base, requestId: bad }), false, String(bad));
  }
  assert.equal(authorizeHeaders({}, { ...base, requestId: 'a'.repeat(64) })['x-request-id'], 'a'.repeat(64));
});

test('the client User-Agent is bounded like the trace copy: 200 printable-ASCII characters or nothing', () => {
  assert.equal(authorizeHeaders({ 'user-agent': 'a'.repeat(500) }, base)['x-ppq-client-user-agent'], 'a'.repeat(200));
  assert.equal('x-ppq-client-user-agent' in authorizeHeaders({ 'user-agent': 'line\r\nx-enclave-secret: forged' }, base), false);
  assert.equal('x-ppq-client-user-agent' in authorizeHeaders({ 'user-agent': 'caf\u00e9' }, base), false);
  assert.equal('x-ppq-client-user-agent' in authorizeHeaders({}, base), false);
  // A client cannot set the forwarded header directly.
  assert.equal('x-ppq-client-user-agent' in authorizeHeaders({ 'x-ppq-client-user-agent': 'forged' }, base), false);
});
