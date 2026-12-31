import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import {
  CHAT_MAX_REQUEST_BODY_BYTES,
  RequestTooLargeError,
  closeAfter,
  discardBound,
  isTooLarge,
  readRequestBody,
  tooLargeMessage,
  unreadableReason,
} from '../src/requestBody.mjs';
import { buildErrorReport, ERROR_CODES } from '../src/errorReport.mjs';

function fakeReq(headers = {}) {
  const req = new EventEmitter();
  req.headers = headers;
  req.destroyed = false;
  req.destroy = () => {
    req.destroyed = true;
  };
  return req;
}

test('the chat limit matches the other dialects', () => {
  assert.equal(CHAT_MAX_REQUEST_BODY_BYTES, 32 * 1024 * 1024);
});

test('a body within the limit is returned whole', async () => {
  const req = fakeReq();
  const p = readRequestBody(req, 10);
  req.emit('data', Buffer.from('hello'));
  req.emit('data', Buffer.from('world'));
  req.emit('end');
  assert.equal((await p).toString(), 'helloworld');
  assert.equal(req.destroyed, false);
});

test('a body over the limit is read to the end, kept nowhere, and rejected as delivered', async () => {
  const req = fakeReq();
  const p = readRequestBody(req, 10, { discardMaxBytes: 100 });
  req.emit('data', Buffer.alloc(8));
  req.emit('data', Buffer.alloc(8));
  req.emit('data', Buffer.alloc(50));
  req.emit('end');
  await assert.rejects(p, (e) => {
    assert.ok(isTooLarge(e));
    assert.equal(e.delivered, true);
    assert.equal(e.limitBytes, 10);
    return true;
  });
  assert.equal(req.destroyed, false);
});

test('the discard gives up past its byte bound: reading stops, nothing is destroyed yet', async () => {
  const req = fakeReq();
  let paused = false;
  req.pause = () => {
    paused = true;
  };
  const p = readRequestBody(req, 10, { discardMaxBytes: 20 });
  req.emit('data', Buffer.alloc(11));
  req.emit('data', Buffer.alloc(30));
  await assert.rejects(p, (e) => isTooLarge(e) && e.delivered === false);
  assert.equal(paused, true);
  assert.equal(req.destroyed, false);
});

test('the discard bound is the route limit again, capped at 32 MB', () => {
  assert.equal(discardBound(1024 * 1024), 1024 * 1024);
  assert.equal(discardBound(32 * 1024 * 1024), 32 * 1024 * 1024);
  assert.equal(discardBound(64 * 1024 * 1024), 32 * 1024 * 1024);
});

test('closeAfter closes the connection once an undelivered answer is flushed, and only then', async () => {
  const res = new EventEmitter();
  const req = fakeReq();
  closeAfter(req, res, new RequestTooLargeError(10, { delivered: false }), { lingerMs: 0 });
  assert.equal(req.destroyed, false);
  res.emit('finish');
  // Left open for the linger so a client still writing can read the answer.
  assert.equal(req.destroyed, false);
  const hold = setTimeout(() => {}, 500);
  await new Promise((r) => setTimeout(r, 10));
  clearTimeout(hold);
  assert.equal(req.destroyed, true);

  const req2 = fakeReq();
  const res2 = new EventEmitter();
  closeAfter(req2, res2, new RequestTooLargeError(10, { delivered: true }));
  closeAfter(req2, res2, new SyntaxError('x'));
  res2.emit('finish');
  assert.equal(req2.destroyed, false);
});

test('a declared length past the discard bound is refused without reading', async () => {
  const req = fakeReq({ 'content-length': '1000' });
  await assert.rejects(readRequestBody(req, 10, { discardMaxBytes: 20 }), (e) => isTooLarge(e) && !e.delivered);
  assert.equal(req.destroyed, false);
});

test('the discard gives up after its time bound', async () => {
  const req = fakeReq();
  const p = readRequestBody(req, 10, { discardMaxBytes: 1000, discardMaxMs: 20 });
  req.emit('data', Buffer.alloc(11));
  // The discard timer is unref'd; hold the loop open past it.
  const hold = setTimeout(() => {}, 500);
  await assert.rejects(p, (e) => isTooLarge(e) && e.delivered === false);
  clearTimeout(hold);
  assert.equal(req.destroyed, false);
});

test('a stream error rejects with that error', async () => {
  const req = fakeReq();
  const p = readRequestBody(req, 10);
  const err = new Error('aborted');
  req.emit('error', err);
  await assert.rejects(p, (e) => e === err);
});

test('the message names the limit and quotes nothing from the body', () => {
  assert.match(tooLargeMessage(32 * 1024 * 1024), /limit is 32 MB/);
  assert.match(tooLargeMessage(1024 * 1024), /limit is 1 MB/);
  assert.match(tooLargeMessage(64 * 1024), /limit is 64 KB/);
});

test('unreadable reasons are a closed set', () => {
  assert.equal(unreadableReason(new RequestTooLargeError(10, { delivered: true })), 'too_large');
  assert.equal(unreadableReason(new SyntaxError('x')), 'bad_json');
  assert.equal(unreadableReason(new Error('EHBP not initialised')), 'not_initialised');
  assert.equal(unreadableReason(new Error('anything else')), undefined);
});

test('the error report carries a known unreadable reason and drops any other', () => {
  const ok = buildErrorReport(ERROR_CODES.REQUEST_UNREADABLE, { reason: 'too_large' });
  assert.equal(ok.reason, 'too_large');
  assert.equal(buildErrorReport(ERROR_CODES.REQUEST_UNREADABLE, { reason: 'something the body said' }).reason, undefined);
  assert.equal(buildErrorReport(ERROR_CODES.STREAM_FAILED, { reason: 'too_large' }).reason, undefined);
});

test('over a real socket the client reads a 413 after uploading an over-limit body', async () => {
  const server = http.createServer(async (req, res) => {
    try {
      await readRequestBody(req, 64 * 1024);
      res.writeHead(200).end('ok');
    } catch (e) {
      const body = JSON.stringify({ error: { message: e.message, code: 413 } });
      res.writeHead(isTooLarge(e) ? 413 : 400, { 'content-type': 'application/json' }).end(body);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address();
    const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', body: Buffer.alloc(4 * 1024 * 1024, 97) });
    assert.equal(r.status, 413);
    const j = await r.json();
    assert.match(j.error.message, /limit is 64 KB/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

/** A server answering as the routes do: read, then 413 with closeAfter. */
function sizeServer(limit, opts) {
  const server = http.createServer(async (req, res) => {
    try {
      await readRequestBody(req, limit, opts);
      res.writeHead(200).end('ok');
    } catch (e) {
      closeAfter(req, res, e, { lingerMs: 100 });
      res.writeHead(isTooLarge(e) ? 413 : 400, { 'content-type': 'application/json' }).end('{}');
    }
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
}

/** One raw HTTP/1.1 exchange on `socket`: writes `head` + `body`, resolves with the status line. */
function exchange(socket, bytes) {
  return new Promise((resolve, reject) => {
    let got = '';
    const onData = (d) => {
      got += d.toString('latin1');
      if (got.includes('\r\n\r\n')) {
        socket.off('data', onData);
        resolve(got.split('\r\n')[0]);
      }
    };
    socket.on('data', onData);
    // A write can fail once the server has answered and closed; the answer is what is asserted.
    socket.on('error', () => {});
    socket.once('close', () => reject(new Error('closed before an answer')));
    socket.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${bytes}\r\n\r\n`);
    socket.write(Buffer.alloc(bytes, 97));
  });
}

test('a discarded body is answered 413 after the client finished writing, and the connection is reusable', async () => {
  const net = await import('node:net');
  const server = await sizeServer(64 * 1024, { discardMaxBytes: 64 * 1024 });
  const socket = net.connect(server.address().port, '127.0.0.1');
  try {
    await new Promise((r) => socket.once('connect', r));
    assert.match(await exchange(socket, 65 * 1024), / 413 /);
    // Same connection, a body within the limit.
    assert.match(await exchange(socket, 1024), / 200 /);
  } finally {
    socket.destroy();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('past the discard bound the 413 is delivered and the server then closes the connection', async () => {
  const net = await import('node:net');
  const server = await sizeServer(64 * 1024, { discardMaxBytes: 64 * 1024 });
  const socket = net.connect(server.address().port, '127.0.0.1');
  try {
    await new Promise((r) => socket.once('connect', r));
    const closed = new Promise((r) => socket.once('close', r));
    socket.on('error', () => {});
    assert.match(await exchange(socket, 4 * 1024 * 1024), / 413 /);
    await closed;
  } finally {
    socket.destroy();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
