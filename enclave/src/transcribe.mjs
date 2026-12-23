/**
 * `/ws/transcribe` — live speech-to-text, served IN the enclave
 * (mobile-app #47; the streaming half of #402).
 *
 * WHAT CHANGED
 * ------------
 * Until this module the enclave spliced any `Upgrade` on api.ppq.ai straight
 * to horse-power (passthrough.mjs), so a user's dictated audio was readable by
 * PayPerQ's backend, which decoded every frame to meter it and relayed it to
 * the speech provider. With this route enabled the client's WebSocket ends
 * here: the audio goes from the enclave to the provider and nowhere else.
 *
 * WHO SEES WHAT
 * -------------
 *  - Deepgram (the default provider): Deepgram receives the audio, as it
 *    always has. PayPerQ does not.
 *  - Tinfoil (`provider: 'tinfoil'`, Voxtral realtime): the enclave verifies
 *    the router's SEV-SNP attestation itself (tinfoil.mjs) and PINS the
 *    realtime socket's TLS key to the attested one (wsFrames.mjs) before the
 *    API key or any audio is written. EHBP cannot seal a WebSocket, so the pin
 *    is the binding. Neither PayPerQ nor the speech provider sees the audio.
 *    The audio IS plaintext inside this enclave, briefly, in measured code:
 *    the guarantee every in-enclave chat request has, and not device-to-Tinfoil
 *    encryption.
 *  - horse-power learns, over a METERED control session, the caller's API key
 *    (it authorizes with it, as it does for every route), the provider, the
 *    model, and BYTE COUNTS. It reserves, settles and renews the session's
 *    budget exactly as it does for a session it serves itself, from those
 *    counts. No audio and no transcript is ever sent to it.
 *
 * THE METERED CONTROL SESSION
 * ---------------------------
 * For each client session the enclave opens its own WebSocket to horse-power's
 * `/ws/transcribe`, with `x-enclave-secret` and `x-ppq-enclave-metered: 1`.
 * On it the enclave sends the client's `auth`, then `{type:'meter', bytes}`
 * for audio already handed to the provider, then `close`. horse-power answers
 * `auth_result` (which must say `metered: true`, or the session is refused: a
 * horse-power that predates the mode would open its own provider connection
 * and never bill what the enclave served) and may end the session with an
 * `error` at any time (budget, key revoked, account frozen); those are relayed.
 *
 * THE SEALED SESSION (optional, for clients that cannot inspect their TLS peer)
 * ---------------------------------------------------------------------------
 * A browser or React Native client can verify `/attestation` perfectly and
 * still have nothing to compare its connection against. So a client may open
 * with `{type:'hello', v:1, enc}`: an HPKE encapsulation to the enclave's
 * attested key (the EHBP identity, the same key `/attestation` commits to).
 * Both sides export one AES-256-GCM key per direction and every later message,
 * either way, is `{type:'sealed', d}`. The first thing the client receives is
 * a sealed `hello_ack`, which only the holder of the attested private key can
 * produce, so the API key and the audio are sent only to the attested enclave.
 * There is no downgrade: after a hello, a plain message ends the session.
 *
 * This module holds the pure parts and the session state machine, with every
 * connection injected. server.mjs owns the wiring (tunnels, keys, attestor).
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { BODY_FIELDS, canonicalPath, routeDecision } from './passthrough.mjs';

export const TRANSCRIBE_PATH = '/ws/transcribe';
/** Header pair that marks the enclave's control session to horse-power. */
export const METERED_HEADER = 'x-ppq-enclave-metered';
export const ENCLAVE_SECRET_HEADER = 'x-enclave-secret';

export const SEAL_VERSION = 1;
/** HPKE `info`, and the prefix of both exporter labels. */
export const SEAL_INFO = 'ppq-ws-transcribe/v1';
export const SEAL_KEY_BYTES = 32;

export const PROVIDERS = Object.freeze(['deepgram', 'tinfoil']);
/** The one path each provider is spoken to on: constants, never horse-power's to choose. */
export const DEEPGRAM_LISTEN_PATH = '/v1/listen';
export const TINFOIL_REALTIME_PATH = '/v1/realtime';
export const DEEPGRAM_DEFAULT_MODEL = 'nova-3';
/** Tinfoil's only streaming speech model; nothing else is accepted on the realtime path. */
export const TINFOIL_STT_MODEL = 'voxtral-mini-4b-realtime';

/** One audio frame, decoded. The app sends ~3 KB (100 ms of 16 kHz PCM16); this allows an uploader a lot of slack. */
export const MAX_AUDIO_FRAME_BYTES = 256 * 1024;
/** horse-power bounds one `meter` message; larger totals are split. */
export const MAX_METER_BYTES = 1024 * 1024;
export const DEFAULTS = Object.freeze({
  /** From the socket opening to a successful auth. */
  authTimeoutMs: 20_000,
  /** No client message at all for this long ends the session. */
  idleTimeoutMs: 5 * 60_000,
  /** How often accumulated byte counts are reported to horse-power. */
  meterFlushMs: 250,
  /** A provider flush that never answers is confirmed to the client after this (horse-power's bound). */
  finalizeTimeoutMs: 2_000,
  /** Tinfoil's `session.created` must arrive within this of the socket opening. */
  providerReadyTimeoutMs: 10_000,
  /** Deepgram's KeepAlive cadence (it asks for one every 3 to 5 s of silence). */
  deepgramKeepAliveMs: 4_000,
  /** Client message bytes accepted but not yet processed. */
  maxQueuedBytes: 2 * 1024 * 1024,
});

/** What one waiting message costs beyond its payload (its closure and promise chain). */
const QUEUED_MESSAGE_OVERHEAD = 1024;

const MODEL_RE = /^[\w.:-]{1,64}$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const utf8 = (s) => new TextEncoder().encode(s);
/** A string from horse-power or a provider, bounded before it is relayed. */
const bounded = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : undefined);

/**
 * What to do with an Upgrade on the api path.
 *  - `serve`: the route as typed, and the feature is on.
 *  - `refuse`: a near-miss spelling of it (case, doubled slash, escapes, a
 *    trailing slash). horse-power's router would read those as the route and
 *    serve them itself, audio in the clear, over a connection whose
 *    certificate says "enclave" (the #324 class of bug). Refused instead.
 *  - `proxy`: anything else, and everything while the feature is off.
 */
export function transcribeUpgradeDecision(url, enabled) {
  if (!enabled) return 'proxy';
  if (canonicalPath(url) !== TRANSCRIBE_PATH) return 'proxy';
  const literal = String(url || '').split(/[?#]/, 1)[0];
  return literal === TRANSCRIBE_PATH ? 'serve' : 'refuse';
}

/**
 * The one decision server.mjs's handleUpgrade makes for an Upgrade on the api
 * port, whatever its method:
 *  - `serve`: `/ws/transcribe` as typed, with the feature on.
 *  - `refuse`: a near-miss spelling of it, or a target `routeDecision` reads
 *    as one of the enclave's own routes or a near-miss spelling of one. None
 *    of those routes is upgradable; the enclave answers 404 itself and
 *    horse-power never sees the handshake.
 *  - `bad-target`: a request-target that is not origin-form and is none of
 *    the above; the enclave answers 400 itself, as it does for an ordinary
 *    request (`routeDecision`).
 *  - `proxy`: anything else, horse-power's. Any other verdict `routeDecision`
 *    may return is read as `refuse`, so only `proxy` is ever forwarded.
 * The transcription verdict comes first and is `transcribeUpgradeDecision`'s,
 * unchanged. Exported as one function so the test suite exercises exactly the
 * check the server runs.
 */
export function upgradeDecision(method, url, transcribeEnabled) {
  const transcribe = transcribeUpgradeDecision(url, transcribeEnabled);
  if (transcribe !== 'proxy') return transcribe;
  const route = routeDecision(method, url);
  if (route === 'proxy' || route === 'bad-target') return route;
  return 'refuse';
}

/** As horse-power's `parseProvider`: anything but `tinfoil` is Deepgram. */
export function parseProvider(value) {
  return value === 'tinfoil' ? 'tinfoil' : 'deepgram';
}

/** A model id safe to put in a URL or a JSON field, or the fallback. */
export function safeModel(value, fallback) {
  return typeof value === 'string' && MODEL_RE.test(value) ? value : fallback;
}

/**
 * Deepgram's streaming URL path for a session. Mirror of horse-power's
 * `deepgramStreamUrl`: always opted out of Deepgram's Model Improvement
 * Partnership, whatever the client sent (horse-power #1178).
 */
export function deepgramListenPath({ model } = {}) {
  const params = new URLSearchParams({
    model: safeModel(model, DEEPGRAM_DEFAULT_MODEL),
    language: 'multi',
    smart_format: 'true',
    punctuate: 'true',
    interim_results: 'true',
    vad_events: 'true',
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    mip_opt_out: 'true',
  });
  return `${DEEPGRAM_LISTEN_PATH}?${params}`;
}

/** Tinfoil's realtime path. `?model=` selects vLLM's native dialect, which is what this module speaks. */
export function tinfoilRealtimePath() {
  return `${TINFOIL_REALTIME_PATH}?model=${TINFOIL_STT_MODEL}`;
}

/**
 * Headers for the enclave's control session to horse-power: the client's own
 * (attribution, user agent), cleaned as the passthrough cleans them, minus
 * everything that belongs to the CLIENT's handshake or describes a request
 * body, plus the pair that marks the session as metered. `base` is
 * `outboundHeaders(...)` from passthrough.mjs.
 */
export function controlHeaders(base, secret) {
  const out = {};
  for (const [k, v] of Object.entries(base || {})) {
    const key = k.toLowerCase();
    if (key.startsWith('sec-websocket-') || key === 'connection' || key === 'upgrade') continue;
    // The control handshake is sent without a body.
    if (BODY_FIELDS.includes(key)) continue;
    // Never the client's to state.
    if (key === METERED_HEADER || key === ENCLAVE_SECRET_HEADER) continue;
    out[key] = v;
  }
  out[ENCLAVE_SECRET_HEADER] = secret;
  out[METERED_HEADER] = '1';
  return out;
}

// ─── The sealed session ─────────────────────────────────────────────────────

function counterNonce(seq) {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(seq, 4);
  return n;
}

/**
 * One AES-256-GCM key per direction, a 64-bit message counter as the nonce
 * (4 zero bytes, then the counter big-endian), no associated data. `seal` and
 * `open` are synchronous, so the order of calls is the order of counters.
 */
export function createSealedChannel({ openKey, sealKey }) {
  let openSeq = 0n;
  let sealSeq = 0n;
  return {
    /** JSON text → base64(ciphertext || tag). */
    seal(text) {
      const cipher = createCipheriv('aes-256-gcm', sealKey, counterNonce(sealSeq));
      const ct = Buffer.concat([cipher.update(Buffer.from(text, 'utf8')), cipher.final(), cipher.getAuthTag()]);
      sealSeq += 1n;
      return ct.toString('base64');
    },
    /** base64(ciphertext || tag) → JSON text. Throws on anything that does not authenticate. */
    open(d) {
      if (typeof d !== 'string' || !d || !BASE64_RE.test(d)) throw new Error('sealed frame is not base64');
      const buf = Buffer.from(d, 'base64');
      if (buf.length < 16) throw new Error('sealed frame too short');
      const decipher = createDecipheriv('aes-256-gcm', openKey, counterNonce(openSeq));
      decipher.setAuthTag(buf.subarray(buf.length - 16));
      const pt = Buffer.concat([decipher.update(buf.subarray(0, buf.length - 16)), decipher.final()]);
      openSeq += 1n;
      return pt.toString('utf8');
    },
  };
}

/**
 * The recipient half of the hello: HPKE base mode to the enclave's EHBP
 * identity with `info = SEAL_INFO`, then two exported keys.
 * @param {import('./ehbp-server.mjs').EhbpRecipient} recipient
 * @param {string} encHex  the client's encapsulated key, 32 bytes of lowercase hex
 */
export async function openSealedChannel(recipient, encHex) {
  if (typeof encHex !== 'string' || !HEX_32.test(encHex)) throw new Error('encapsulated key is not 32 bytes of hex');
  const ctx = await recipient.suite.SetupRecipient(recipient.privateKey, new Uint8Array(Buffer.from(encHex, 'hex')), {
    info: utf8(SEAL_INFO),
  });
  const c2s = Buffer.from(new Uint8Array(await ctx.Export(utf8(`${SEAL_INFO} c2s`), SEAL_KEY_BYTES)));
  const s2c = Buffer.from(new Uint8Array(await ctx.Export(utf8(`${SEAL_INFO} s2c`), SEAL_KEY_BYTES)));
  return createSealedChannel({ openKey: c2s, sealKey: s2c });
}

/**
 * Open Tinfoil's realtime socket PINNED to the attested TLS key.
 *
 * `attestor.get()` yields a verified `{ tlsPublicKeyFingerprint }`;
 * `connect(pin)` opens the socket with that pin and rejects with
 * `code: 'PIN_MISMATCH'` when the served key is another one. A mismatch is
 * what a router restart with a new key looks like, so the attestation is
 * dropped and verified again, ONCE: a second mismatch is a peer that is not
 * the attested router, and nothing is sent to it. `legacyBundle(pin)` may add
 * the older bundle format for the same key, for clients that verify that.
 */
export async function connectPinnedTinfoil({ attestor, connect, legacyBundle }) {
  for (let attempt = 0; ; attempt++) {
    const att = await attestor.get();
    const pin = att?.tlsPublicKeyFingerprint;
    if (typeof pin !== 'string' || !HEX_32.test(pin)) {
      throw Object.assign(new Error('attestation carries no TLS key to pin'), { code: 'NO_PIN' });
    }
    // Before the socket opens: the router speaks first, and nothing may be
    // awaited between the connect and the caller wiring its listeners.
    const bundle = legacyBundle ? await legacyBundle(pin).catch(() => undefined) : undefined;
    try {
      const { conn } = await connect(pin);
      return { conn, bundle, tlsPublicKey: pin };
    } catch (e) {
      if (e?.code === 'PIN_MISMATCH' && attempt === 0) {
        attestor.invalidate();
        continue;
      }
      throw e;
    }
  }
}

// ─── Provider dialects ──────────────────────────────────────────────────────

function parseJson(data) {
  try {
    const v = JSON.parse(data.toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * One Deepgram message → the client messages it becomes, plus whether it
 * completes a pending finalize. Mirror of horse-power's `connectToDeepgram`.
 */
export function mapDeepgramMessage(msg) {
  const out = { send: [], finalizes: false };
  if (!msg) return out;
  if (msg.type === 'Results') {
    const alt = msg.channel?.alternatives?.[0];
    if (alt && typeof alt.transcript === 'string' && alt.transcript) {
      out.send.push({
        type: 'transcript',
        text: alt.transcript,
        is_final: msg.is_final === true,
        confidence: typeof alt.confidence === 'number' ? alt.confidence : 0,
        ...(Array.isArray(alt.words) ? { words: alt.words } : {}),
      });
    }
    // Only the answer to our Finalize acknowledges it: an ordinary final
    // segment may already have been on its way when the flush was asked for.
    if (msg.from_finalize === true) out.finalizes = true;
  } else if (msg.type === 'SpeechStarted') {
    out.send.push({ type: 'speech_started' });
  } else if (msg.type === 'UtteranceEnd') {
    out.send.push({ type: 'speech_ended' });
  } else if (msg.type === 'Metadata') {
    out.finalizes = true;
  }
  return out;
}

/**
 * Tinfoil's native realtime dialect (vLLM behind the router): deltas are
 * fragments, accumulated into a running interim; `transcription.done` carries
 * the whole text once. Mirror of horse-power's tinfoilAudioProvider.
 */
export function createTinfoilDialect() {
  let interim = '';
  return {
    /** Sent once `session.created` arrives: the model, then the readiness commit the backend will not transcribe without. */
    handshake: () => [
      { type: 'session.update', model: TINFOIL_STT_MODEL },
      { type: 'input_audio_buffer.commit' },
    ],
    audio: (base64) => ({ type: 'input_audio_buffer.append', audio: base64 }),
    finalize: () => ({ type: 'input_audio_buffer.commit', final: true }),
    map(msg) {
      const out = { send: [], finalizes: false, created: false, failed: false };
      if (!msg) return out;
      if (msg.type === 'session.created') {
        out.created = true;
      } else if (msg.type === 'transcription.delta') {
        if (typeof msg.delta === 'string' && msg.delta) {
          interim += msg.delta;
          out.send.push({ type: 'transcript', text: interim, is_final: false, confidence: 1 });
        }
      } else if (msg.type === 'transcription.done') {
        const text = typeof msg.transcript === 'string' ? msg.transcript : typeof msg.text === 'string' ? msg.text : interim;
        interim = '';
        out.send.push({ type: 'transcript', text, is_final: true, confidence: 1 });
        out.finalizes = true;
      } else if (msg.type === 'error') {
        out.failed = true;
        out.finalizes = true;
      }
      return out;
    },
  };
}

// ─── The session ────────────────────────────────────────────────────────────

/**
 * Run one client session. Every connection is injected:
 *
 * @param {object} o
 * @param {object} o.client  the client's WebSocket (wsFrames server connection)
 * @param {object|null} o.recipient  the enclave's EHBP identity; null refuses a hello
 * @param {() => Promise<object>} o.connectControl  the metered session to horse-power
 * @param {(a: {model: string}) => Promise<object>} o.connectDeepgram
 * @param {() => Promise<{conn: object, bundle: object, tlsPublicKey: string}>} o.connectTinfoil
 *   resolves only once the socket is PINNED to the attested key; `bundle` is the
 *   attestation the pin came from, handed to the client so it can check it too
 * @param {(m: string) => void} [o.log]  never given content
 * @param {(summary: object) => void} [o.onEnd]  content-free: reason, provider, byte count, sealed
 * @param {object} [o.limits]  overrides of DEFAULTS (tests)
 */
export function createTranscriptionSession({
  client,
  recipient = null,
  connectControl,
  connectDeepgram,
  connectTinfoil,
  log = () => {},
  onEnd = () => {},
  limits = {},
}) {
  const lim = { ...DEFAULTS, ...limits };
  let ended = false;
  let phase = 'new'; // new | authing | authed
  let sealed = null;
  let helloSeen = false;
  let sealNonce = null;
  let keepAliveTimer = null;
  let control = null;
  let providerKind = null;
  let provider = null; // { conn, ready }
  let tinfoil = null;
  let audioBytes = 0;
  let pendingMeter = 0;
  let meterTimer = null;
  let awaitingFinalization = false;
  let finalizeTimer = null;
  let providerReadyTimer = null;
  let idleTimer = null;
  let queue = Promise.resolve();

  const authTimer = setTimeout(() => end('auth_timeout'), lim.authTimeoutMs);
  authTimer.unref?.();
  const touch = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => end('idle'), lim.idleTimeoutMs);
    idleTimer.unref?.();
  };
  touch();

  function send(obj) {
    if (ended) return;
    const text = JSON.stringify(obj);
    client.sendText(sealed ? JSON.stringify({ type: 'sealed', d: sealed.seal(text) }) : text);
  }

  function flushMeter() {
    if (meterTimer) {
      clearTimeout(meterTimer);
      meterTimer = null;
    }
    while (pendingMeter > 0 && control?.isOpen()) {
      const bytes = Math.min(pendingMeter, MAX_METER_BYTES);
      if (!control.sendText(JSON.stringify({ type: 'meter', bytes }))) break;
      pendingMeter -= bytes;
    }
  }

  function meter(bytes) {
    audioBytes += bytes;
    pendingMeter += bytes;
    if (pendingMeter >= MAX_METER_BYTES) return flushMeter();
    if (!meterTimer) {
      meterTimer = setTimeout(flushMeter, lim.meterFlushMs);
      meterTimer.unref?.();
    }
  }

  function completeFinalization() {
    if (!awaitingFinalization) return;
    awaitingFinalization = false;
    if (finalizeTimer) clearTimeout(finalizeTimer);
    finalizeTimer = null;
    send({ type: 'finalized' });
  }

  function end(reason) {
    if (ended) return;
    // What the provider was given is owed whatever ended the session, so the
    // count goes to horse-power before anything is closed.
    flushMeter();
    ended = true;
    for (const t of [authTimer, idleTimer, meterTimer, finalizeTimer, providerReadyTimer]) if (t) clearTimeout(t);
    if (keepAliveTimer) clearInterval(keepAliveTimer);
    if (control?.isOpen()) {
      control.sendText(JSON.stringify({ type: 'close' }));
      control.close();
    }
    if (provider?.conn?.isOpen()) provider.conn.close();
    if (client.isOpen()) client.close();
    log(`transcribe: session ended (${reason}) provider=${providerKind || 'none'} bytes=${audioBytes} sealed=${Boolean(sealed)}`);
    onEnd({ reason, provider: providerKind, audio_bytes: audioBytes, sealed: Boolean(sealed) });
  }

  /** Tell the client why, then end. The message is one of a closed set, never content. */
  function fail(reason, message, extra = {}) {
    if (ended) return;
    send({ type: 'error', message, ...extra });
    end(reason);
  }

  // ── horse-power's control session ──
  // Opened at once, as the splice it replaces did, so the client's `auth`
  // does not wait on a TLS handshake.
  const controlReady = Promise.resolve()
    .then(connectControl)
    .then((conn) => {
      if (ended) {
        conn.terminate();
        return null;
      }
      control = conn;
      conn.on('message', (data, isBinary) => {
        if (!isBinary) onControlMessage(parseJson(data));
      });
      conn.on('close', () => end('control_closed'));
      return conn;
    })
    .catch((e) => {
      log(`transcribe: control session failed (${e?.code || 'error'})`);
      return null;
    });

  function onControlMessage(msg) {
    if (ended || !msg) return;
    if (msg.type === 'auth_result') {
      if (phase !== 'authing') return;
      if (msg.success !== true) {
        send({
          type: 'auth_result',
          success: false,
          ...(bounded(msg.error) ? { error: bounded(msg.error) } : {}),
          ...(bounded(msg.code, 64) ? { code: bounded(msg.code, 64) } : {}),
        });
        return end('auth_refused');
      }
      // Fail closed on a horse-power that did not take the session as metered:
      // it has opened its own provider connection and will bill none of what
      // this enclave serves.
      if (msg.metered !== true || msg.upstream?.provider !== providerKind) {
        log('transcribe: horse-power did not confirm a metered session');
        return fail('not_metered', 'Transcription service error');
      }
      phase = 'authed';
      clearTimeout(authTimer);
      send({ type: 'auth_result', success: true });
      startProvider(msg.upstream?.model);
    } else if (msg.type === 'error') {
      // Budget, key, account: horse-power's own words for its own refusals.
      send({
        type: 'error',
        message: bounded(msg.message) || 'Transcription service error',
        ...(bounded(msg.code, 64) ? { code: bounded(msg.code, 64) } : {}),
      });
    } else if (msg.type === 'closed') {
      send({ type: 'closed' });
    }
  }

  // ── the provider ──
  function wireProvider(conn, onMessage) {
    conn.on('message', (data, isBinary) => {
      if (ended || isBinary) return;
      onMessage(parseJson(data));
    });
    conn.on('close', () => {
      if (ended) return;
      if (provider) provider.ready = false;
      completeFinalization();
      send({ type: 'closed' });
    });
  }

  function startProvider(model) {
    if (providerKind === 'tinfoil') {
      connectTinfoil()
        .then(({ conn, bundle, tlsPublicKey }) => {
          if (ended) return conn.terminate();
          tinfoil = createTinfoilDialect();
          provider = { conn, ready: false };
          providerReadyTimer = setTimeout(
            () => fail('provider_timeout', 'Private transcription service unavailable'),
            lim.providerReadyTimeoutMs,
          );
          providerReadyTimer.unref?.();
          wireProvider(conn, (msg) => {
            const r = tinfoil.map(msg);
            if (r.created && !provider.ready) {
              clearTimeout(providerReadyTimer);
              providerReadyTimer = null;
              // Every one, in order; `ready` only if the router was given all of them.
              if (!tinfoil.handshake().every((m) => conn.sendText(JSON.stringify(m)))) {
                return fail('provider_unreachable', 'Private transcription service unavailable');
              }
              provider.ready = true;
              // The attested key this socket is pinned to, for a client that
              // wants to check it against its own verification of the router
              // (`/private/.well-known/tinfoil-attestation`); `bundle` is the
              // legacy format, absent when there is none for this key.
              send({ type: 'ready', tinfoil: { ...(bundle ? { bundle } : {}), tls_public_key: tlsPublicKey } });
            }
            for (const m of r.send) send(m);
            if (r.failed) send({ type: 'error', message: 'Transcription service error' });
            if (r.finalizes) completeFinalization();
          });
        })
        .catch((e) => {
          log(`transcribe: tinfoil connect failed (${e?.code || 'error'})`);
          // Never Deepgram instead: a private session that cannot reach
          // Tinfoil fails.
          fail('provider_unreachable', 'Private transcription service unavailable');
        });
      return;
    }
    connectDeepgram({ model: safeModel(model, DEEPGRAM_DEFAULT_MODEL) })
      .then((conn) => {
        if (ended) return conn.terminate();
        // A peer that closed right behind its 101 is not a provider to be ready on.
        if (!conn.isOpen()) return fail('provider_unreachable', 'Transcription service error');
        provider = { conn, ready: true };
        // Deepgram closes a socket that carries neither audio nor this for
        // about ten seconds; a recording may pause for longer.
        keepAliveTimer = setInterval(() => {
          if (conn.isOpen()) conn.sendText('{"type":"KeepAlive"}');
        }, lim.deepgramKeepAliveMs);
        keepAliveTimer.unref?.();
        conn.on('close', () => clearInterval(keepAliveTimer));
        wireProvider(conn, (msg) => {
          const r = mapDeepgramMessage(msg);
          for (const m of r.send) send(m);
          if (r.finalizes) completeFinalization();
        });
        send({ type: 'ready' });
      })
      .catch((e) => {
        log(`transcribe: deepgram connect failed (${e?.code || 'error'})`);
        fail('provider_unreachable', 'Transcription service error');
      });
  }

  // ── the client ──
  async function onAuth(msg) {
    if (phase !== 'new') return;
    if (typeof msg.api_key !== 'string' || msg.api_key.trim() === '' || msg.api_key.length > 512) {
      send({ type: 'auth_result', success: false, error: 'API key required' });
      return end('bad_auth');
    }
    phase = 'authing';
    providerKind = parseProvider(msg.provider);
    const conn = await controlReady;
    if (ended) return;
    if (!conn) return fail('control_unreachable', 'Transcription service error');
    conn.sendText(
      JSON.stringify({
        type: 'auth',
        api_key: msg.api_key,
        ...(typeof msg.tool_id === 'string' && /^[\w:.-]{1,64}$/.test(msg.tool_id) ? { tool_id: msg.tool_id } : {}),
        provider: providerKind,
        ...(typeof msg.model === 'string' && MODEL_RE.test(msg.model) ? { model: msg.model } : {}),
        mip_opt_out: true,
      }),
    );
  }

  function onAudio(msg) {
    if (typeof msg.data !== 'string' || !msg.data || !provider?.ready || !provider.conn.isOpen()) return;
    if (!BASE64_RE.test(msg.data)) return;
    const buf = Buffer.from(msg.data, 'base64');
    if (!buf.length || buf.length > MAX_AUDIO_FRAME_BYTES) return;
    const sent =
      providerKind === 'tinfoil'
        ? provider.conn.sendText(JSON.stringify(tinfoil.audio(buf.toString('base64'))))
        : provider.conn.sendBinary(buf);
    // Metered by exactly the bytes handed to the provider.
    if (sent) meter(buf.length);
  }

  function onFinalize() {
    if (!provider?.ready || !provider.conn.isOpen()) return send({ type: 'finalized' });
    awaitingFinalization = true;
    provider.conn.sendText(JSON.stringify(providerKind === 'tinfoil' ? tinfoil.finalize() : { type: 'Finalize' }));
    if (finalizeTimer) clearTimeout(finalizeTimer);
    finalizeTimer = setTimeout(completeFinalization, lim.finalizeTimeoutMs);
    finalizeTimer.unref?.();
  }

  async function onClientMessage(data, isBinary) {
    if (ended) return;
    touch();
    let msg = isBinary ? null : parseJson(data);
    if (sealed) {
      // After a hello nothing travels in the clear, in either direction.
      if (!msg || msg.type !== 'sealed') return fail('unsealed_after_hello', 'Sealed session violated');
      try {
        msg = parseJson(Buffer.from(sealed.open(msg.d), 'utf8'));
      } catch {
        return fail('seal_open_failed', 'Sealed session violated');
      }
    } else if (msg?.type === 'hello') {
      if (helloSeen || phase !== 'new') return fail('late_hello', 'Sealed session violated');
      helloSeen = true;
      if (!recipient || msg.v !== SEAL_VERSION) {
        return fail('seal_unavailable', 'Sealed session could not be established', { code: 'seal_failed' });
      }
      try {
        sealed = await openSealedChannel(recipient, msg.enc);
      } catch {
        return fail('seal_failed', 'Sealed session could not be established', { code: 'seal_failed' });
      }
      // Fresh per connection and echoed in the sealed `auth`: a recorded
      // hello and its frames, replayed on a new connection, derive the same
      // keys but cannot name this nonce.
      sealNonce = randomBytes(16).toString('hex');
      return send({ type: 'hello_ack', v: SEAL_VERSION, n: sealNonce });
    }
    if (!msg) return send({ type: 'error', message: 'Invalid message format' });

    if (phase !== 'authed') {
      if (msg.type === 'auth' && sealed && phase === 'new' && msg.n !== sealNonce) {
        return fail('seal_replay', 'Sealed session violated');
      }
      if (msg.type === 'auth') return onAuth(msg);
      if (phase === 'authing') return; // frames racing the auth answer
      return fail('unauthenticated', 'Authentication required');
    }
    switch (msg.type) {
      case 'audio':
        return onAudio(msg);
      case 'finalize':
        return onFinalize();
      case 'config':
        // Accepted and acknowledged, as horse-power does; the provider was
        // chosen at auth, which is the only point it can be.
        return send({ type: 'config_ack' });
      case 'close':
        return end('client_close');
      default:
        return undefined; // unknown types (the app's JSON keep-alive) are liveness only
    }
  }

  // What is waiting behind a slow step (horse-power's handshake, a seal) is
  // held in memory, so it is bounded: a client that outruns the session by
  // more than this is ended, not buffered.
  // Each message is charged a fixed cost on top of its bytes, so a flood of
  // empty ones is bounded by the same limit.
  let queuedBytes = 0;
  client.on('message', (data, isBinary) => {
    if (ended) return;
    const charge = data.length + QUEUED_MESSAGE_OVERHEAD;
    queuedBytes += charge;
    if (queuedBytes > lim.maxQueuedBytes) return fail('queue_overflow', 'Transcription service error');
    queue = queue
      .then(() => onClientMessage(data, isBinary))
      .catch(() => fail('internal', 'Transcription service error'))
      .finally(() => {
        queuedBytes -= charge;
      });
  });
  client.on('ping', touch);
  // Behind whatever was accepted before it: audio that arrived in the same
  // read as the Close is still forwarded and metered. (Deadlines and failures
  // call end() directly and do not wait on the queue.)
  client.on('close', () => {
    queue = queue.then(() => end('client_gone'), () => end('client_gone'));
  });

  return { end, state: () => ({ phase, ended, sealed: Boolean(sealed), provider: providerKind, audio_bytes: audioBytes }) };
}
