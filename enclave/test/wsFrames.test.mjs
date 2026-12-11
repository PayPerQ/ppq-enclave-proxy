import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { X509Certificate, createHash } from 'node:crypto';
import {
  OPCODE,
  acceptKeyFor,
  acceptUpgrade,
  createFrameParser,
  encodeFrame,
  spkiSha256Hex,
  validateUpgradeRequest,
  wsConnect,
} from '../src/wsFrames.mjs';

// The framing is exercised over plain TCP against an in-process server, and
// the pin over real TLS with a certificate minted by the system openssl (as
// client/pinned-tls.test.mjs does).

const servers = [];
// Upgraded sockets are no longer the HTTP server's to close.
const upgraded = new Set();
const dir = mkdtempSync(join(tmpdir(), 'ws-frames-'));
function haveOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}
after(async () => {
  for (const sock of upgraded) sock.destroy();
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
  rmSync(dir, { recursive: true, force: true });
});

function mintCert(name) {
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.crt`, '-days', '2', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost'],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return { key: readFileSync(join(dir, `${name}.key`)), cert: readFileSync(join(dir, `${name}.crt`)) };
}

/** A WebSocket echo server; `onConn` sees each accepted connection. */
async function wsServer(onConn, { tlsCreds } = {}) {
  const srv = tlsCreds ? https.createServer(tlsCreds) : http.createServer();
  srv.on('upgrade', (req, socket, head) => {
    upgraded.add(socket);
    socket.once('close', () => upgraded.delete(socket));
    const conn = acceptUpgrade(req, socket, head);
    if (conn) onConn(conn, req);
  });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  servers.push(srv);
  return srv.address().port;
}

const nextMessage = (conn) => new Promise((resolve) => conn.once('message', (data, isBinary) => resolve({ data, isBinary })));
const closed = (conn) => new Promise((resolve) => conn.once('close', (code, clean) => resolve({ code, clean })));

test('acceptKeyFor matches the RFC 6455 example', () => {
  assert.equal(acceptKeyFor('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('validateUpgradeRequest accepts a handshake and names what is wrong with a bad one', () => {
  const good = { method: 'GET', headers: { upgrade: 'websocket', connection: 'keep-alive, Upgrade', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } };
  assert.deepEqual(validateUpgradeRequest(good), { ok: true, key: 'dGhlIHNhbXBsZSBub25jZQ==' });
  const bad = (patch, method = 'GET') => validateUpgradeRequest({ method, headers: { ...good.headers, ...patch } });
  assert.deepEqual(bad({}, 'POST'), { ok: false, status: 405, reason: 'method' });
  assert.deepEqual(bad({ upgrade: 'h2c' }), { ok: false, status: 400, reason: 'upgrade' });
  assert.deepEqual(bad({ connection: 'close' }), { ok: false, status: 400, reason: 'connection' });
  assert.deepEqual(bad({ 'sec-websocket-version': '8' }), { ok: false, status: 426, reason: 'version' });
  assert.deepEqual(bad({ 'sec-websocket-key': 'short' }), { ok: false, status: 400, reason: 'key' });
});

test('frames round-trip at every length encoding, masked and unmasked', () => {
  for (const len of [0, 1, 125, 126, 65535, 65536, 200_000]) {
    const payload = Buffer.alloc(len, 0xa5);
    for (const mask of [false, true]) {
      const parser = createFrameParser({ expectMasked: mask });
      const frame = encodeFrame(OPCODE.BINARY, payload, { mask });
      // Fed in two pieces: a frame is rarely one read.
      const cut = Math.min(frame.length, 3);
      const out = [...parser.push(frame.subarray(0, cut)), ...parser.push(frame.subarray(cut))];
      assert.equal(out.length, 1);
      assert.equal(out[0].opcode, OPCODE.BINARY);
      assert.ok(out[0].data.equals(payload), `len ${len} mask ${mask}`);
    }
  }
});

test('the parser assembles fragments and lets a control frame interleave', () => {
  const parser = createFrameParser({ expectMasked: false });
  const first = encodeFrame(OPCODE.TEXT, Buffer.from('hel'));
  first[0] &= 0x7f; // not final
  const ping = encodeFrame(OPCODE.PING, Buffer.from('p'));
  const last = encodeFrame(OPCODE.CONTINUATION, Buffer.from('lo'));
  const out = parser.push(Buffer.concat([first, ping, last]));
  assert.deepEqual(out.map((f) => [f.opcode, f.data.toString()]), [[OPCODE.PING, 'p'], [OPCODE.TEXT, 'hello']]);
});

test('the parser refuses protocol violations with the right close code', () => {
  const code = (fn) => {
    try {
      fn();
    } catch (e) {
      return e.closeCode;
    }
    return null;
  };
  // A server requires masked frames, a client requires unmasked ones.
  assert.equal(code(() => createFrameParser({ expectMasked: true }).push(encodeFrame(OPCODE.TEXT, Buffer.from('x')))), 1002);
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(encodeFrame(OPCODE.TEXT, Buffer.from('x'), { mask: true }))), 1002);
  // An extension bit nobody negotiated (permessage-deflate sets RSV1).
  const rsv = encodeFrame(OPCODE.TEXT, Buffer.from('x'));
  rsv[0] |= 0x40;
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(rsv)), 1002);
  // A continuation with nothing to continue, and a fragmented control frame.
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(encodeFrame(OPCODE.CONTINUATION, Buffer.from('x')))), 1002);
  const fragPing = encodeFrame(OPCODE.PING);
  fragPing[0] &= 0x7f;
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(fragPing)), 1002);
  // Over the bound: refused from the header alone, before the payload arrives.
  const big = encodeFrame(OPCODE.BINARY, Buffer.alloc(2048));
  assert.equal(code(() => createFrameParser({ expectMasked: false, maxMessageBytes: 1024 }).push(big.subarray(0, 4))), 1009);
  // A length in a wider field than it needs (§5.2).
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(Buffer.from([0x82, 126, 0, 1, 0x61]))), 1002);
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(Buffer.from([0x82, 127, 0, 0, 0, 0, 0, 0, 0, 200]))), 1002);
  // Text that is not UTF-8, whole or once its fragments are joined; a
  // character split across fragments is fine.
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(encodeFrame(OPCODE.TEXT, Buffer.from([0xff, 0xfe])))), 1007);
  const euro = Buffer.from('€');
  const a = encodeFrame(OPCODE.TEXT, euro.subarray(0, 1));
  a[0] &= 0x7f;
  assert.equal(createFrameParser({ expectMasked: false }).push(Buffer.concat([a, encodeFrame(OPCODE.CONTINUATION, euro.subarray(1))]))[0].data.toString(), '€');
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(Buffer.concat([a, encodeFrame(OPCODE.CONTINUATION, Buffer.from('x'))]))), 1007);
  // More fragments than one message may arrive in, even empty ones.
  const open = encodeFrame(OPCODE.BINARY, Buffer.alloc(0));
  open[0] &= 0x7f;
  const empty = encodeFrame(OPCODE.CONTINUATION, Buffer.alloc(0));
  empty[0] &= 0x7f;
  assert.equal(code(() => createFrameParser({ expectMasked: false }).push(Buffer.concat([open, ...Array(2000).fill(empty)]))), 1009);
  // Plain HTTP spoken at a WebSocket endpoint is not a frame.
  assert.equal(code(() => createFrameParser({ expectMasked: true }).push(Buffer.from('GET / HTTP/1.1\r\n'))), 1002);
});

test('client and server exchange text and binary, answer pings, and close cleanly', async () => {
  let serverConn;
  const port = await wsServer((conn) => {
    serverConn = conn;
    conn.on('message', (data, isBinary) => (isBinary ? conn.sendBinary(data) : conn.sendText(`echo:${data}`)));
  });
  const { conn } = await wsConnect({ port, path: '/x', plain: true });

  conn.sendText('hi');
  assert.deepEqual(await nextMessage(conn).then((m) => [m.data.toString(), m.isBinary]), ['echo:hi', false]);

  const audio = Buffer.alloc(70_000, 7);
  conn.sendBinary(audio);
  const back = await nextMessage(conn);
  assert.equal(back.isBinary, true);
  assert.ok(back.data.equals(audio));

  const pong = new Promise((resolve) => conn.once('pong', resolve));
  const sawPing = new Promise((resolve) => serverConn.once('ping', resolve));
  conn.ping();
  await Promise.all([pong, sawPing]);

  const serverClosed = closed(serverConn);
  const clientClosed = closed(conn);
  conn.close(1000);
  assert.deepEqual(await serverClosed, { code: 1000, clean: true });
  assert.deepEqual(await clientClosed, { code: 1000, clean: true });
  assert.equal(conn.isOpen(), false);
  assert.equal(conn.sendText('late'), false);
});

test('a peer that vanishes without a close frame ends the connection as unclean', async () => {
  const port = await wsServer((conn) => conn.terminate());
  const { conn } = await wsConnect({ port, path: '/x', plain: true });
  assert.deepEqual(await closed(conn), { code: 1006, clean: false });
});

test('acceptUpgrade refuses a request that is not a WebSocket handshake', async () => {
  const srv = http.createServer();
  srv.on('upgrade', (req, socket, head) => assert.equal(acceptUpgrade(req, socket, head), null));
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  servers.push(srv);
  const sock = net.connect(srv.address().port, '127.0.0.1');
  sock.write('GET /x HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 8\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
  let got = '';
  sock.on('data', (d) => (got += d));
  await once(sock, 'close');
  assert.match(got, /^HTTP\/1\.1 426 Upgrade Required\r\n/);
  assert.match(got, /sec-websocket-version: 13/);
});

test('wsConnect rejects with the status when the server declines the upgrade', async () => {
  const srv = http.createServer();
  srv.on('upgrade', (req, socket) => socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'));
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  servers.push(srv);
  await assert.rejects(wsConnect({ port: srv.address().port, path: '/x', plain: true }), (e) => e.code === 'REFUSED' && e.status === 401);
});

test('wsConnect sends the caller\'s headers and never lets one end the header block', async () => {
  let seen;
  const port = await wsServer((conn, req) => {
    seen = req.headers;
    conn.close();
  });
  const { conn } = await wsConnect({
    port,
    path: '/x?a=1',
    plain: true,
    headers: { authorization: 'Token abc', 'x-bad': 'v\r\nx-injected: 1', 'sec-websocket-extensions': 'permessage-deflate' },
  });
  await closed(conn);
  assert.equal(seen.authorization, 'Token abc');
  assert.equal(seen['x-injected'], undefined);
  assert.equal(seen['x-bad'], undefined);
  // No extension is ever offered, whatever the caller passed.
  assert.equal(seen['sec-websocket-extensions'], undefined);
});

test('wsConnect without a tunnel port fails before any socket is opened', async () => {
  await assert.rejects(wsConnect({ port: 0, path: '/x' }), (e) => e.code === 'NO_TUNNEL');
});

test('a pinned connection opens only when the served key is the pinned one', { skip: !haveOpenssl() && 'openssl not available' }, async () => {
  const good = mintCert('good');
  const other = mintCert('other');
  // The pin as an attestation states it, computed here and not by the code
  // under test: SHA-256 over the DER SubjectPublicKeyInfo.
  const spkiPin = (pem) => createHash('sha256').update(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
  const pin = spkiPin(good.cert);
  const otherPin = spkiPin(other.cert);
  assert.equal(spkiSha256Hex(new X509Certificate(good.cert)), pin);
  assert.notEqual(pin, otherPin);

  let handshakes = 0;
  const port = await wsServer(
    (conn) => {
      handshakes += 1;
      conn.sendText('hello');
    },
    { tlsCreds: good },
  );
  const tlsOptions = { ca: good.cert };

  // The right pin: connected, and the hash that was checked is reported.
  const ok = await wsConnect({ port, servername: 'localhost', path: '/v1/realtime', pinSpkiSha256: pin, tlsOptions });
  assert.equal(ok.spkiSha256, pin);
  assert.equal((await nextMessage(ok.conn)).data.toString(), 'hello');
  ok.conn.terminate();
  assert.equal(handshakes, 1);

  // Another key's pin: refused after TLS and BEFORE the request line, so the
  // server never sees an upgrade (and so never the Authorization header).
  await assert.rejects(
    wsConnect({ port, servername: 'localhost', path: '/v1/realtime', pinSpkiSha256: otherPin, tlsOptions, headers: { authorization: 'Bearer secret' } }),
    (e) => e.code === 'PIN_MISMATCH',
  );
  assert.equal(handshakes, 1);

  // The pin is in addition to the chain check, never instead of it.
  await assert.rejects(wsConnect({ port, servername: 'localhost', path: '/v1/realtime', pinSpkiSha256: pin }), (e) => e.code !== 'PIN_MISMATCH');
  // A malformed pin is a programming error, not "no pin".
  await assert.rejects(wsConnect({ port, servername: 'localhost', path: '/x', pinSpkiSha256: 'ABC', tlsOptions }), (e) => e.code === 'BAD_PIN');
});
