// Connections to upstream providers: a keep-alive pool and the one retry a
// pooled connection needs.
import https from 'node:https';

/**
 * How long an idle pooled connection is kept. Node's default agent keeps one
 * for 5 s. Below the 60 s at which common front ends close an idle
 * connection from their side.
 */
export const UPSTREAM_IDLE_MS = 45_000;

/**
 * A connection closed while idle fails the next write within a round trip.
 * A failure later than this is not read as one: the upstream may have taken
 * the request. The bound cannot prove it did not, so it is kept to a few
 * round trips.
 */
export const STALE_SOCKET_WINDOW_MS = 250;

/** What writing onto a closed connection raises ('socket hang up' is ECONNRESET). */
const STALE_SOCKET_CODES = new Set(['ECONNRESET', 'EPIPE']);

/**
 * `timeout` is the idle bound on POOLED sockets: the agent arms it when a
 * socket returns to the free list and destroys the socket when it fires. It
 * does not end a request in flight.
 */
export function createUpstreamAgent({ idleMs = UPSTREAM_IDLE_MS, AgentImpl = https.Agent } = {}) {
  return new AgentImpl({ keepAlive: true, timeout: idleMs });
}

/**
 * Builds `attemptUpstream(opts, body, onRequest, deadlineMs)`: fire one
 * upstream request and resolve when the RESPONSE HEADERS arrive, without
 * consuming the body, so the caller can inspect the status and either stream
 * it or fall back to the next candidate. Never rejects.
 *
 * `onRequest` receives the ClientRequest as soon as it exists, so a caller can
 * cancel it while the headers are still pending. A destroyed request resolves
 * through the 'error' arm.
 *
 * `deadlineMs` (optional) bounds the wait for the status line: past it the
 * request is destroyed and the attempt resolves `{ ok: false, deadline: true }`.
 * The timer is cleared the moment the status line arrives, and it spans a
 * retry.
 *
 * The request goes on `agent` unless `opts.agent` is set. A pooled connection
 * may have been closed by the far side while idle; writing onto it fails
 * before any status line. That is not the upstream refusing, so the request
 * is sent once more on a connection of its own. Only when the socket was a
 * reused one, the error is a reset within STALE_SOCKET_WINDOW_MS of sending,
 * no response had started, and nothing here destroyed the request (a caller
 * cancelling, the deadline): `onRequest` is called again with the new
 * request. Without the retry the caller's candidate loop sends the same
 * request to the next upstream on this error.
 */
export function createAttemptUpstream({
  agent,
  requestImpl = https.request,
  onRetry = () => {},
  staleWindowMs = STALE_SOCKET_WINDOW_MS,
  now = Date.now,
} = {}) {
  return function attemptUpstream(opts, body, onRequest, deadlineMs) {
    return new Promise((resolve) => {
      let timer = null;
      let deadlineHit = false;
      let current = null;
      const settle = (result) => {
        if (timer) clearTimeout(timer);
        resolve(result);
      };
      const send = (first) => {
        const pooled = first && agent !== undefined && opts.agent === undefined;
        const requestOpts = pooled ? { ...opts, agent } : first ? opts : { ...opts, agent: false };
        let destroyedHere = false;
        let responded = false;
        const r = requestImpl(requestOpts, (res) => {
          responded = true;
          const code = res.statusCode || 0;
          settle({ ok: code >= 200 && code < 300, statusCode: code, res });
        });
        const destroy = r.destroy;
        r.destroy = function destroyUpstreamRequest(err) {
          destroyedHere = true;
          return destroy.call(this, err);
        };
        const sentAt = now();
        r.on('error', (e) => {
          const stale =
            pooled &&
            r.reusedSocket === true &&
            !responded &&
            !destroyedHere &&
            STALE_SOCKET_CODES.has(e?.code) &&
            now() - sentAt <= staleWindowMs;
          if (stale) {
            onRetry(e);
            return send(false);
          }
          settle({ ok: false, error: e, ...(deadlineHit ? { deadline: true } : {}) });
        });
        current = r;
        if (onRequest) onRequest(r);
        r.write(body);
        r.end();
      };
      if (deadlineMs > 0) {
        timer = setTimeout(() => {
          deadlineHit = true;
          current.destroy(new Error('first-token deadline'));
        }, deadlineMs);
      }
      send(true);
    });
  };
}
