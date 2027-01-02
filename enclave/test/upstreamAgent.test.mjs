import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createAttemptUpstream, createUpstreamAgent, UPSTREAM_IDLE_MS } from '../src/upstreamAgent.mjs';

/**
 * A local upstream. `onRequest(req, res, nthOnSocket)` decides each answer;
 * the default echoes the body. Counts requests and connections.
 */
async function upstream(onRequest) {
  const seen = { requests: 0, connections: 0 };
  const perSocket = new WeakMap();
  const server = http.createServer((req, res) => {
    seen.requests += 1;
    const nth = (perSocket.get(req.socket) || 0) + 1;
    perSocket.set(req.socket, nth);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      if (onRequest && onRequest(req, res, nth, body) === true) return;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(body);
    });
  });
  server.on('connection', () => {
    seen.connections += 1;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const agent = new http.Agent({ keepAlive: true });
  return {
    seen,
    agent,
    opts: { host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/' },
    close: async () => {
      agent.destroy();
      server.closeAllConnections();
      server.close();
      await once(server, 'close');
    },
  };
}

const read = async (res) => {
  const chunks = [];
  for await (const c of res) chunks.push(c);
  return Buffer.concat(chunks).toString();
};

test('the agent keeps idle connections for the stated window', () => {
  const agent = createUpstreamAgent();
  assert.equal(agent.options.keepAlive, true);
  assert.equal(agent.options.timeout, UPSTREAM_IDLE_MS);
  assert.equal(UPSTREAM_IDLE_MS, 45_000);
  assert.equal(createUpstreamAgent({ idleMs: 1_000 }).options.timeout, 1_000);
  agent.destroy();
});

test('a second request reuses the pooled connection, with no retry', async () => {
  const up = await upstream();
  let retries = 0;
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request, onRetry: () => retries++ });
  try {
    const a = await attempt(up.opts, 'one');
    assert.equal(a.ok, true);
    assert.equal(await read(a.res), 'one');
    const b = await attempt(up.opts, 'two');
    assert.equal(await read(b.res), 'two');
    assert.equal(up.seen.connections, 1);
    assert.equal(retries, 0);
  } finally {
    await up.close();
  }
});

test('a pooled connection the far side closed is retried once on a fresh one', async () => {
  // The second request on a connection is dropped without an answer: what a
  // client sees when it writes onto a connection closed while idle.
  const up = await upstream((req, _res, nth) => {
    if (nth === 2) {
      req.socket.destroy();
      return true;
    }
    return false;
  });
  const retried = [];
  const handed = [];
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request, onRetry: (e) => retried.push(e.code) });
  try {
    await read((await attempt(up.opts, 'warm')).res);
    const b = await attempt(up.opts, 'again', (r) => handed.push(r));
    assert.equal(b.ok, true);
    assert.equal(await read(b.res), 'again');
    assert.equal(retried.length, 1);
    assert.equal(handed.length, 2, 'the caller is handed the retry too, so it can still cancel');
    assert.notEqual(handed[0], handed[1]);
    assert.equal(up.seen.connections, 2);
    assert.equal(up.seen.requests, 3);
  } finally {
    await up.close();
  }
});

test('a retry that fails too is the attempt failing: no second retry', async () => {
  let drop = false;
  const up = await upstream((req) => {
    if (drop) {
      req.socket.destroy();
      return true;
    }
    return false;
  });
  let retries = 0;
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request, onRetry: () => retries++ });
  try {
    await read((await attempt(up.opts, 'warm')).res);
    drop = true;
    const b = await attempt(up.opts, 'again');
    assert.equal(b.ok, false);
    assert.ok(b.error);
    assert.equal(retries, 1);
    assert.equal(up.seen.requests, 3);
  } finally {
    await up.close();
  }
});

test('a reused connection that fails after the stale window is not retried: the upstream may have the request', async () => {
  let dropAfterMs = 0;
  const up = await upstream((req) => {
    if (!dropAfterMs) return false;
    setTimeout(() => req.socket.destroy(), dropAfterMs);
    return true;
  });
  let retries = 0;
  const attempt = createAttemptUpstream({
    agent: up.agent,
    requestImpl: http.request,
    onRetry: () => retries++,
    staleWindowMs: 40,
  });
  try {
    await read((await attempt(up.opts, 'warm')).res);
    dropAfterMs = 150;
    const b = await attempt(up.opts, 'again');
    assert.equal(b.ok, false);
    assert.ok(b.error);
    assert.equal(retries, 0);
    assert.equal(up.seen.requests, 2);
  } finally {
    await up.close();
  }
});

test('only a reset is read as a closed connection', async () => {
  // A request whose reused socket fails some other way.
  const fakeRequest = (opts, onResponse) => {
    const r = http.request(opts, onResponse);
    Object.defineProperty(r, 'reusedSocket', { get: () => true });
    setImmediate(() => r.emit('error', Object.assign(new Error('bad record mac'), { code: 'ERR_SSL_BAD_RECORD_MAC' })));
    return r;
  };
  const up = await upstream(() => true);
  let retries = 0;
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: fakeRequest, onRetry: () => retries++ });
  try {
    const a = await attempt(up.opts, 'x');
    assert.equal(a.ok, false);
    assert.equal(a.error.code, 'ERR_SSL_BAD_RECORD_MAC');
    assert.equal(retries, 0);
  } finally {
    await up.close();
  }
});

test('a request the caller cancels on a reused connection is not sent again', async () => {
  let hold = false;
  const up = await upstream(() => hold);
  let retries = 0;
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request, onRetry: () => retries++ });
  try {
    await read((await attempt(up.opts, 'warm')).res);
    hold = true;
    const b = await attempt(up.opts, 'again', (r) => setTimeout(() => r.destroy(), 30));
    assert.equal(b.ok, false);
    assert.ok(b.error);
    assert.equal(retries, 0);
    assert.equal(up.seen.requests, 2);
  } finally {
    await up.close();
  }
});

test('the deadline ends an attempt on a reused connection without a retry', async () => {
  let hold = false;
  const up = await upstream(() => hold);
  let retries = 0;
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request, onRetry: () => retries++ });
  try {
    await read((await attempt(up.opts, 'warm')).res);
    hold = true;
    const b = await attempt(up.opts, 'again', undefined, 40);
    assert.equal(b.ok, false);
    assert.equal(b.deadline, true);
    assert.equal(retries, 0);
    assert.equal(up.seen.requests, 2);
  } finally {
    await up.close();
  }
});

test('a failure on a fresh connection is not retried', async () => {
  const up = await upstream((req) => {
    req.socket.destroy();
    return true;
  });
  let retries = 0;
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request, onRetry: () => retries++ });
  try {
    const a = await attempt(up.opts, 'first');
    assert.equal(a.ok, false);
    assert.equal(retries, 0);
    assert.equal(up.seen.requests, 1);
  } finally {
    await up.close();
  }
});

test('a call that names its own agent is left on it', async () => {
  const up = await upstream();
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request });
  try {
    await read((await attempt({ ...up.opts, agent: false }, 'one')).res);
    await read((await attempt({ ...up.opts, agent: false }, 'two')).res);
    assert.equal(up.seen.connections, 2);
  } finally {
    await up.close();
  }
});

test('a non-2xx status resolves with its status and is not retried', async () => {
  const up = await upstream((_req, res) => {
    res.writeHead(429);
    res.end('slow down');
    return true;
  });
  let retries = 0;
  const attempt = createAttemptUpstream({ agent: up.agent, requestImpl: http.request, onRetry: () => retries++ });
  try {
    await read((await attempt(up.opts, 'warm')).res);
    const b = await attempt(up.opts, 'again');
    assert.equal(b.ok, false);
    assert.equal(b.statusCode, 429);
    assert.equal(retries, 0);
  } finally {
    await up.close();
  }
});

test('the idle bound closes a pooled connection, and never a request in flight', async () => {
  let delayMs = 0;
  const up = await upstream((_req, res, _nth, body) => {
    if (!delayMs) return false;
    setTimeout(() => {
      res.writeHead(200);
      res.end(body);
    }, delayMs);
    return true;
  });
  const agent = createUpstreamAgent({ idleMs: 80, AgentImpl: http.Agent });
  const attempt = createAttemptUpstream({ agent, requestImpl: http.request });
  try {
    // Silent for four times the idle bound before answering.
    delayMs = 320;
    const slow = await attempt(up.opts, 'slow');
    assert.equal(slow.ok, true);
    assert.equal(await read(slow.res), 'slow');
    // Idle past the bound: the pooled connection is gone, the next is new.
    delayMs = 0;
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(Object.keys(agent.freeSockets).length, 0);
    await read((await attempt(up.opts, 'next')).res);
    assert.equal(up.seen.connections, 2);
  } finally {
    agent.destroy();
    await up.close();
  }
});
