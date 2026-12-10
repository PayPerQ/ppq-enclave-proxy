/**
 * A small RFC 6455 WebSocket endpoint, both roles, for the one WebSocket route
 * the enclave serves itself: `/ws/transcribe` (transcribe.mjs).
 *
 * WHY THIS IS HAND-WRITTEN
 * ------------------------
 * Everything in `enclave/` is measured: a dependency is code whose every
 * release changes PCR0 and has to be read before it is trusted. The route
 * needs a narrow slice of the protocol (text and binary messages, ping/pong,
 * a close handshake, no extensions), which is a few hundred lines that can be
 * read in one sitting. So it lives here rather than in a package.
 *
 * WHAT IT DOES NOT DO
 * -------------------
 * No extensions (permessage-deflate is never offered and never accepted: a
 * peer that sets an RSV bit is closed with 1002), no subprotocols, no
 * automatic reconnect. Messages are bounded (`maxMessageBytes`), and a peer
 * that will not drain what it is sent is dropped rather than buffered for.
 *
 * Two entry points:
 *  - `acceptUpgrade(req, socket, head)`: the server half, on a socket Node's
 *    HTTP server handed to an `upgrade` listener.
 *  - `wsConnect(opts)`: the client half, over TLS through one of the enclave's
 *    outbound tunnels, optionally PINNED to a public key: the handshake is
 *    refused unless the SHA-256 of the peer certificate's SubjectPublicKeyInfo
 *    is the one named (how Tinfoil's realtime endpoint is bound to its
 *    attestation; EHBP has nothing for a WebSocket).
 */
import { isUtf8 } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import tls from 'node:tls';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OPCODE = Object.freeze({ CONTINUATION: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa });

/** One megabyte: far above any message this route exchanges, and a bound on what one peer can make us hold. */
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024;
/** A peer this far behind on reading is dropped, not buffered for. */
export const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
/** How long a close we sent waits for the peer's before the socket is destroyed. */
export const CLOSE_TIMEOUT_MS = 2_000;
/** The handshake response is read up to this; a peer that sends more headers than this is not a WebSocket server. */
export const MAX_HANDSHAKE_BYTES = 16 * 1024;
/** Frames one message may arrive in. */
export const MAX_FRAGMENTS = 1024;
export const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

/** `Sec-WebSocket-Accept` for a `Sec-WebSocket-Key` (RFC 6455 §4.2.2). */
export function acceptKeyFor(key) {
  return createHash('sha1').update(String(key) + GUID).digest('base64');
}

const tokens = (v) =>
  String(v || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

/**
 * Is this an acceptable WebSocket opening handshake (§4.2.1)?
 * Returns `{ ok: true, key }` or `{ ok: false, status, reason }`; the reason
 * names a header, never a value.
 */
export function validateUpgradeRequest(req) {
  const h = req?.headers || {};
  if (req?.method !== 'GET') return { ok: false, status: 405, reason: 'method' };
  if (!tokens(h.upgrade).includes('websocket')) return { ok: false, status: 400, reason: 'upgrade' };
  if (!tokens(h.connection).includes('upgrade')) return { ok: false, status: 400, reason: 'connection' };
  if (String(h['sec-websocket-version'] || '').trim() !== '13') return { ok: false, status: 426, reason: 'version' };
  const key = String(h['sec-websocket-key'] || '').trim();
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) return { ok: false, status: 400, reason: 'key' };
  return { ok: true, key };
}

/** The 101 that completes the handshake. No extension or subprotocol is ever named. */
export function handshakeResponse(key) {
  return (
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${acceptKeyFor(key)}\r\n\r\n`
  );
}

/** A close-framed plain HTTP refusal for a socket that never became a WebSocket. */
export function refusalResponse(status, statusText, extraHeaders = '') {
  const body = JSON.stringify({ error: statusText });
  return (
    `HTTP/1.1 ${status} ${statusText}\r\n` +
    'content-type: application/json\r\n' +
    `content-length: ${Buffer.byteLength(body)}\r\n` +
    extraHeaders +
    'connection: close\r\n\r\n' +
    body
  );
}

/**
 * Encode one unfragmented frame. A client masks (§5.3), a server must not.
 * `maskKey` is injectable for tests only.
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { mask = false, maskKey } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(Math.floor(len / 2 ** 32), 2);
    header.writeUInt32BE(len >>> 0, 6);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  if (!mask) return Buffer.concat([header, data]);
  header[1] |= 0x80;
  const key = maskKey || randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = data[i] ^ key[i & 3];
  return Buffer.concat([header, key, masked]);
}

class ProtocolError extends Error {
  constructor(message, closeCode = 1002) {
    super(message);
    this.closeCode = closeCode;
  }
}

/**
 * Incremental frame parser. `push(chunk)` returns the complete MESSAGES and
 * control frames the bytes so far contain, as `{ opcode, data }`, and throws
 * a ProtocolError (with the close code to answer with) on a violation.
 *
 * `expectMasked`: a server requires every client frame to be masked and a
 * client requires every server frame not to be (§5.1); either violation is a
 * protocol error, which is also what stops a peer speaking plain HTTP at us.
 */
export function createFrameParser({ expectMasked, maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES } = {}) {
  let buf = Buffer.alloc(0);
  let fragments = null; // { opcode, chunks, bytes, count }

  // §5.6: a text message is UTF-8 as a whole (a character may span fragments).
  function complete(opcode, data) {
    if (opcode === OPCODE.TEXT && !isUtf8(data)) throw new ProtocolError('text is not UTF-8', 1007);
    return { opcode, data };
  }

  function push(chunk) {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    const out = [];
    for (;;) {
      if (buf.length < 2) break;
      const b0 = buf[0];
      const b1 = buf[1];
      if (b0 & 0x70) throw new ProtocolError('reserved bits set');
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (masked !== Boolean(expectMasked)) throw new ProtocolError('unexpected masking');
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) break;
        len = buf.readUInt16BE(2);
        // §5.2: the minimal encoding, always.
        if (len < 126) throw new ProtocolError('non-minimal length');
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) break;
        const hi = buf.readUInt32BE(2);
        const lo = buf.readUInt32BE(6);
        // Anything with the high word set is over every bound here.
        if (hi !== 0) throw new ProtocolError('message too large', 1009);
        len = lo;
        if (len < 65536) throw new ProtocolError('non-minimal length');
        offset = 10;
      }
      const isControl = (opcode & 0x8) !== 0;
      if (isControl && (len > 125 || !fin)) throw new ProtocolError('bad control frame');
      if (len > maxMessageBytes) throw new ProtocolError('message too large', 1009);
      const maskOffset = offset;
      if (masked) offset += 4;
      if (buf.length < offset + len) break;
      let data = buf.subarray(offset, offset + len);
      if (masked) {
        const key = buf.subarray(maskOffset, maskOffset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = data[i] ^ key[i & 3];
        data = unmasked;
      } else {
        data = Buffer.from(data);
      }
      buf = buf.subarray(offset + len);

      if (isControl) {
        if (opcode !== OPCODE.CLOSE && opcode !== OPCODE.PING && opcode !== OPCODE.PONG) {
          throw new ProtocolError('unknown control opcode');
        }
        out.push({ opcode, data });
        continue;
      }
      if (opcode === OPCODE.CONTINUATION) {
        if (!fragments) throw new ProtocolError('continuation without a message');
        fragments.bytes += data.length;
        if (fragments.bytes > maxMessageBytes) throw new ProtocolError('message too large', 1009);
        // An empty fragment adds nothing to the message and is not kept; the
        // count is bounded too, so bookkeeping cannot outgrow the payload budget.
        fragments.count += 1;
        if (fragments.count > MAX_FRAGMENTS) throw new ProtocolError('message too fragmented', 1009);
        if (data.length) fragments.chunks.push(data);
        if (fin) {
          out.push(complete(fragments.opcode, Buffer.concat(fragments.chunks)));
          fragments = null;
        }
        continue;
      }
      if (opcode !== OPCODE.TEXT && opcode !== OPCODE.BINARY) throw new ProtocolError('unknown opcode');
      if (fragments) throw new ProtocolError('new message inside a fragmented one');
      if (fin) out.push(complete(opcode, data));
      else fragments = { opcode, chunks: data.length ? [data] : [], bytes: data.length, count: 1 };
    }
    return out;
  }

  return { push };
}

/**
 * Wrap an established socket (the handshake already done) as a WebSocket.
 *
 * Events: `message` (data: Buffer, isBinary: boolean), `ping` and `pong`
 * (liveness only, no payload), and `close` (code, clean), emitted exactly once. There is no `error` event: every failure ends in
 * `close`, with 1006 when the peer never sent a close frame.
 *
 * @param {import('node:net').Socket} socket
 * @param {{role: 'server'|'client', head?: Buffer, maxMessageBytes?: number, closeTimeoutMs?: number}} opts
 */
export function createWsConnection(socket, { role, head, maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES, closeTimeoutMs = CLOSE_TIMEOUT_MS } = {}) {
  if (role !== 'server' && role !== 'client') throw new Error('ws role must be server or client');
  const isServer = role === 'server';
  const emitter = new EventEmitter();
  // Events are held until the turn that created the connection has finished.
  // A peer may send right behind its handshake (those bytes arrive as `head`)
  // or close at once, and whoever awaited the connection attaches listeners
  // only once its promise has resolved; without this those first events would
  // be emitted to nobody. Bytes are still PARSED in arrival order, at once.
  let started = false;
  const pending = [];
  const emit = (...args) => (started ? emitter.emit(...args) : pending.push(args));
  setImmediate(() => {
    started = true;
    for (const args of pending.splice(0)) emitter.emit(...args);
  });
  const parser = createFrameParser({ expectMasked: isServer, maxMessageBytes });
  let state = 'open'; // open | closing | closed
  let closeTimer = null;

  // `graceful`: let what is already written (a close frame) flush first.
  function finish(code, clean, graceful = false) {
    if (state === 'closed') return;
    state = 'closed';
    if (closeTimer) clearTimeout(closeTimer);
    if (graceful && socket.writable) {
      socket.destroySoon();
      // destroySoon waits for the peer to read. One that never does must not
      // keep the socket after its session is gone.
      const hard = setTimeout(() => socket.destroy(), closeTimeoutMs);
      hard.unref?.();
      socket.once('close', () => clearTimeout(hard));
    } else socket.destroy();
    emit('close', code, clean);
  }

  function write(opcode, payload) {
    if (state === 'closed' || !socket.writable) return false;
    socket.write(encodeFrame(opcode, payload, { mask: !isServer }));
    if (socket.writableLength > MAX_BUFFERED_BYTES) {
      // The peer stopped reading. Holding more for it is how one slow client
      // becomes this worker's memory.
      finish(1006, false);
      return false;
    }
    return true;
  }

  function sendClose(code) {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code, 0);
    write(OPCODE.CLOSE, payload);
  }

  function fail(err) {
    if (state === 'closed') return;
    sendClose(err?.closeCode || 1002);
    finish(1006, false, true);
  }

  function onData(chunk) {
    if (state === 'closed') return;
    let frames;
    try {
      frames = parser.push(chunk);
    } catch (e) {
      return fail(e);
    }
    for (const f of frames) {
      if (state === 'closed') return;
      if (f.opcode === OPCODE.PING) {
        write(OPCODE.PONG, f.data);
        emit('ping');
      } else if (f.opcode === OPCODE.PONG) {
        emit('pong');
      } else if (f.opcode === OPCODE.CLOSE) {
        // §5.5.1 / §7.4: empty, or a sendable status and a UTF-8 reason.
        if (f.data.length === 1) return fail(new ProtocolError('bad close payload'));
        if (f.data.length >= 2) {
          const c = f.data.readUInt16BE(0);
          const sendable = (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1014) || (c >= 3000 && c <= 4999);
          if (!sendable) return fail(new ProtocolError('bad close status'));
          if (!isUtf8(f.data.subarray(2))) return fail(new ProtocolError('close reason is not UTF-8', 1007));
        }
        const code = f.data.length >= 2 ? f.data.readUInt16BE(0) : 1005;
        // Echo unless this is the answer to a close we sent.
        if (state === 'open') sendClose(f.data.length >= 2 ? code : 1000);
        return finish(code, true, true);
      } else if (state === 'open') {
        emit('message', f.data, f.opcode === OPCODE.BINARY);
      }
    }
  }

  socket.on('data', onData);
  socket.on('error', () => finish(1006, false));
  // Node's HTTP server hands over sockets with half-open allowed: a FIN raises
  // 'end' and never 'close', so both mean the conversation is over.
  socket.on('end', () => finish(1006, false));
  socket.on('close', () => finish(1006, false));
  socket.setNoDelay?.(true);
  socket.setTimeout?.(0);

  const api = {
    on: (event, fn) => (emitter.on(event, fn), api),
    once: (event, fn) => (emitter.once(event, fn), api),
    isOpen: () => state === 'open',
    sendText(text) {
      return state === 'open' && write(OPCODE.TEXT, Buffer.from(String(text), 'utf8'));
    },
    sendBinary(data) {
      return state === 'open' && write(OPCODE.BINARY, data);
    },
    ping() {
      return state === 'open' && write(OPCODE.PING, Buffer.alloc(0));
    },
    /** Start the close handshake; the socket is destroyed if the peer does not answer. */
    close(code = 1000) {
      if (state !== 'open') return;
      state = 'closing';
      sendClose(code);
      closeTimer = setTimeout(() => finish(1006, false), closeTimeoutMs);
      closeTimer.unref?.();
    },
    /** Drop the socket now, no close frame. */
    terminate() {
      finish(1006, false);
    },
  };

  // Bytes the peer sent right behind its handshake belong to the first frame.
  if (head && head.length) onData(head);
  return api;
}

/**
 * The server half. Answers the handshake on `socket` and returns the
 * connection, or writes a refusal, destroys the socket and returns null.
 */
export function acceptUpgrade(req, socket, head, opts = {}) {
  const v = validateUpgradeRequest(req);
  if (!v.ok) {
    const text = v.status === 426 ? 'Upgrade Required' : v.status === 405 ? 'Method Not Allowed' : 'Bad Request';
    const extra = v.status === 426 ? 'sec-websocket-version: 13\r\n' : '';
    if (socket.writable) socket.end(refusalResponse(v.status, text, extra));
    else socket.destroy();
    return null;
  }
  socket.write(handshakeResponse(v.key));
  return createWsConnection(socket, { ...opts, role: 'server', head });
}

/** SHA-256 of a certificate's SubjectPublicKeyInfo, lowercase hex: the value an attestation commits a TLS key by. */
export function spkiSha256Hex(x509) {
  const der = x509.publicKey.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

function connectError(message, fields = {}) {
  return Object.assign(new Error(message), fields);
}

/**
 * The client half: TLS to `127.0.0.1:port` (an outbound tunnel) validated
 * against `servername`, then the opening handshake.
 *
 * `pinSpkiSha256`: when given, the peer certificate's public key must hash to
 * exactly this (lowercase hex) or NOTHING is written: not the request line,
 * not the key in `headers`. The ordinary chain and name checks still apply;
 * the pin is in addition to them. A mismatch rejects with `code: 'PIN_MISMATCH'`.
 *
 * Rejects with `status` set when the server answered the handshake with
 * anything but a valid 101.
 *
 * @returns {Promise<{conn: ReturnType<typeof createWsConnection>, spkiSha256: string|null}>}
 */
export function wsConnect({
  port,
  host = '127.0.0.1',
  servername,
  path,
  headers = {},
  pinSpkiSha256 = null,
  timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
  // Tests only: a plain TCP peer, or extra TLS options (a private CA).
  plain = false,
  tlsOptions = {},
}) {
  return new Promise((resolve, reject) => {
    if (!port) return reject(connectError('no tunnel for this upstream', { code: 'NO_TUNNEL' }));
    if (pinSpkiSha256 != null && !/^[0-9a-f]{64}$/.test(pinSpkiSha256)) {
      return reject(connectError('pin is not a SHA-256 in lowercase hex', { code: 'BAD_PIN' }));
    }
    if (pinSpkiSha256 && plain) return reject(connectError('a pin needs TLS', { code: 'BAD_PIN' }));
    let settled = false;
    let spkiSha256 = null;
    const key = randomBytes(16).toString('base64');
    const socket = plain
      ? net.connect({ host, port })
      : tls.connect({ host, port, servername, ALPNProtocols: ['http/1.1'], ...tlsOptions });

    const done = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      if (err) {
        socket.destroy();
        reject(err);
      } else {
        resolve(value);
      }
    };
    const timer = setTimeout(() => done(connectError('connect timeout', { code: 'TIMEOUT' })), timeoutMs);
    timer.unref?.();
    const onError = (e) => done(connectError(`connect failed: ${e.message}`, { code: e.code || 'CONNECT' }));
    const onClose = () => done(connectError('closed during handshake', { code: 'CLOSED' }));

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buf.length > MAX_HANDSHAKE_BYTES) done(connectError('handshake response too large', { code: 'HANDSHAKE' }));
        return;
      }
      // The same bound when the terminator came in this read; what follows it
      // is not header and is not counted.
      if (end + 4 > MAX_HANDSHAKE_BYTES) return done(connectError('handshake response too large', { code: 'HANDSHAKE' }));
      const lines = buf.subarray(0, end).toString('latin1').split('\r\n');
      const head = buf.subarray(end + 4);
      const status = Number((/^HTTP\/1\.1 (\d{3})/.exec(lines[0]) || [])[1] || 0);
      if (status !== 101) return done(connectError(`upgrade refused with ${status || 'no status'}`, { code: 'REFUSED', status }));
      const resHeaders = {};
      for (const line of lines.slice(1)) {
        const i = line.indexOf(':');
        if (i > 0) resHeaders[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
      }
      if (resHeaders['sec-websocket-accept'] !== acceptKeyFor(key)) {
        return done(connectError('bad Sec-WebSocket-Accept', { code: 'HANDSHAKE' }));
      }
      // §4.1: the rest of what makes a 101 a WebSocket handshake.
      if (
        (resHeaders.upgrade || '').toLowerCase() !== 'websocket' ||
        !(resHeaders.connection || '').toLowerCase().split(',').some((t) => t.trim() === 'upgrade')
      ) {
        return done(connectError('not a WebSocket upgrade', { code: 'HANDSHAKE' }));
      }
      // We offered no extension and no subprotocol; a server that names one
      // is not speaking the protocol this parser reads.
      if (resHeaders['sec-websocket-protocol']) {
        return done(connectError('server selected a subprotocol', { code: 'HANDSHAKE' }));
      }
      if (resHeaders['sec-websocket-extensions']) {
        return done(connectError('server negotiated an extension', { code: 'HANDSHAKE' }));
      }
      const conn = createWsConnection(socket, { role: 'client', head, maxMessageBytes });
      done(null, { conn, spkiSha256 });
    };

    const sendHandshake = () => {
      const lines = [`GET ${path} HTTP/1.1`, `Host: ${servername || host}`];
      for (const [k, v] of Object.entries(headers)) {
        if (v === undefined || v === null) continue;
        const name = k.toLowerCase();
        if (name === 'host' || name === 'connection' || name === 'upgrade' || name.startsWith('sec-websocket-')) continue;
        for (const one of Array.isArray(v) ? v : [v]) {
          // A header value is never allowed to end the header block.
          if (/[\r\n]/.test(String(one)) || /[\r\n:]/.test(k)) continue;
          lines.push(`${k}: ${one}`);
        }
      }
      lines.push('Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${key}`);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    };

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
    socket.once(plain ? 'connect' : 'secureConnect', () => {
      if (!plain) {
        const cert = socket.getPeerX509Certificate?.();
        spkiSha256 = cert ? spkiSha256Hex(cert) : null;
        if (pinSpkiSha256 && spkiSha256 !== pinSpkiSha256) {
          return done(connectError('peer key is not the attested key', { code: 'PIN_MISMATCH' }));
        }
      }
      sendHandshake();
    });
  });
}
