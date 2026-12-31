/**
 * Client connection policy for the HTTPS server (horse-power #1771).
 *
 * A client that sends a request every few seconds to a minute used to open a
 * new connection for most of them: Node closes an idle one after 5 s. A new
 * connection pays the TCP and TLS handshakes, uploads a large body under slow
 * start, and lands on any worker. So idle connections are kept longer, and
 * four limits keep that bounded:
 *   - idle time (`keepAliveMs`): Node closes the socket and advertises the
 *     value in `Keep-Alive: timeout=N`, as it did for 5 s;
 *   - lifetime: past its age a connection's next response carries
 *     `Connection: close`, so the client reconnects through the load balancer.
 *     That spreads load onto new boxes and empties a deregistered one. The age
 *     is jittered so connections opened together do not return together;
 *   - idle connections per worker and per client address: over a limit the
 *     longest-idle one is closed. Only a connection with no request in flight
 *     and no byte of a next request received is ever closed here.
 *
 * Everything held is a socket, two timestamps and a count. Nothing of a
 * request is read.
 */

/** Idle time when the init blob names none. */
export const DEFAULT_KEEP_ALIVE_MS = 60_000;
/** Bounds on a configured idle time. The upper one stays under the 300 s the
 *  host's nginx allows an idle stream, so this end closes first and cleanly. */
export const MIN_KEEP_ALIVE_MS = 5_000;
export const MAX_KEEP_ALIVE_MS = 240_000;
/** Under the load balancer's 300 s deregistration delay, jitter included. */
export const MAX_CONNECTION_AGE_MS = 240_000;
export const CONNECTION_AGE_JITTER = 0.1;
/** Idle connections one box holds, shared out between its workers. Each open
 *  connection also holds a forwarder process on either side of the vsock, and
 *  the host has room for about 2,500 of them beside its tunnel workers. */
export const MAX_IDLE_PER_BOX = 1_500;
export const MIN_IDLE_PER_WORKER = 16;
/** Idle connections one client address holds on one worker. */
export const MAX_IDLE_PER_ADDRESS = 64;

/** The idle time `value` (seconds, from the init blob) asks for, clamped; the default when unusable. */
export function keepAliveMsFrom(value) {
  const s = Number.parseInt(String(value ?? '').trim(), 10);
  if (!Number.isFinite(s) || s <= 0) return DEFAULT_KEEP_ALIVE_MS;
  return Math.min(Math.max(s * 1000, MIN_KEEP_ALIVE_MS), MAX_KEEP_ALIVE_MS);
}

/** A worker's share of the box's idle limit. */
export function idleLimitPerWorker(workers) {
  const n = Number.isInteger(workers) && workers > 0 ? workers : 1;
  return Math.max(Math.floor(MAX_IDLE_PER_BOX / n), MIN_IDLE_PER_WORKER);
}

/**
 * @param {object} [opts]
 * @param {number} [opts.keepAliveMs]
 * @param {number} [opts.maxAgeMs]
 * @param {number} [opts.maxIdle]            idle connections on this worker
 * @param {number} [opts.maxIdlePerAddress]
 * @param {() => number} [opts.now]
 * @param {() => number} [opts.random]
 */
export function createConnectionPolicy({
  keepAliveMs = DEFAULT_KEEP_ALIVE_MS,
  maxAgeMs = MAX_CONNECTION_AGE_MS,
  maxIdle = idleLimitPerWorker(1),
  maxIdlePerAddress = MAX_IDLE_PER_ADDRESS,
  now = Date.now,
  random = Math.random,
} = {}) {
  /** socket -> { retireAt, inflight, upgraded, retired, idleBytes, requestEndBytes } for every open connection. */
  const open = new Map();
  /** Idle sockets, longest-idle first (a Set keeps insertion order). */
  const idle = new Set();
  /** client address -> its idle sockets, longest-idle first. */
  const idleByAddress = new Map();
  const totals = { accepted: 0, retired: 0, closed_idle_limit: 0, closed_address_limit: 0 };

  const addressOf = (socket) => (typeof socket.clientIp === 'string' && socket.clientIp ? socket.clientIp : null);

  function unmarkIdle(socket) {
    if (!idle.delete(socket)) return;
    const address = addressOf(socket);
    const mine = address ? idleByAddress.get(address) : undefined;
    if (mine) {
      mine.delete(socket);
      if (mine.size === 0) idleByAddress.delete(address);
    }
  }

  /**
   * Closes the longest-idle sockets of `set` until it holds `limit`. A socket
   * that has received bytes since it went idle is sending its next request:
   * it leaves the idle set instead, and is tracked again from 'request'.
   */
  function trim(set, limit, counter) {
    while (set.size > limit) {
      const socket = set.values().next().value;
      const entry = open.get(socket);
      unmarkIdle(socket);
      if (entry && socket.bytesRead !== entry.idleBytes) continue;
      totals[counter] += 1;
      socket.destroy();
    }
  }

  function markIdle(socket) {
    const entry = open.get(socket);
    // Bytes that arrived after the last request ended belong to the next one.
    if (entry) entry.idleBytes = entry.requestEndBytes ?? socket.bytesRead;
    idle.add(socket);
    const address = addressOf(socket);
    if (address) {
      let mine = idleByAddress.get(address);
      if (!mine) idleByAddress.set(address, (mine = new Set()));
      mine.add(socket);
      trim(mine, maxIdlePerAddress, 'closed_address_limit');
    }
    trim(idle, maxIdle, 'closed_idle_limit');
  }

  function onConnection(socket) {
    if (open.has(socket)) return;
    totals.accepted += 1;
    const jitter = 1 - CONNECTION_AGE_JITTER + 2 * CONNECTION_AGE_JITTER * random();
    open.set(socket, { retireAt: now() + maxAgeMs * jitter, inflight: 0, upgraded: false, retired: false, idleBytes: 0, requestEndBytes: undefined });
    socket.once('close', () => {
      unmarkIdle(socket);
      open.delete(socket);
    });
    markIdle(socket);
  }

  function onRequest(req, res) {
    const socket = req.socket;
    const entry = open.get(socket);
    if (!entry) return;
    entry.inflight += 1;
    entry.requestEndBytes = undefined;
    if (typeof req.once === 'function') req.once('end', () => { entry.requestEndBytes = socket.bytesRead; });
    unmarkIdle(socket);
    if (now() >= entry.retireAt && !res.headersSent) {
      if (!entry.retired) {
        entry.retired = true;
        totals.retired += 1;
      }
      res.setHeader('Connection', 'close');
    }
    res.once('close', () => {
      entry.inflight -= 1;
      if (entry.inflight <= 0 && !entry.upgraded && !socket.destroyed && open.has(socket)) markIdle(socket);
    });
  }

  /**
   * An upgraded socket is no longer an HTTP connection: never idle, never
   * closed here. Called by the server's own upgrade handler: a listener of
   * this module's would make Node keep upgrade sockets it otherwise closes.
   */
  function onUpgrade(req) {
    const entry = open.get(req.socket);
    if (!entry) return;
    entry.upgraded = true;
    unmarkIdle(req.socket);
  }

  return {
    /** Applies the idle time and starts tracking `server`'s connections. */
    attach(server) {
      server.keepAliveTimeout = keepAliveMs;
      server.on('secureConnection', onConnection);
      server.prependListener('request', onRequest);
      return server;
    },
    onConnection,
    onRequest,
    onUpgrade,
    /** Integers only, for `/health`. */
    snapshot() {
      return {
        keep_alive_seconds: Math.round(keepAliveMs / 1000),
        open: open.size,
        idle: idle.size,
        ...totals,
      };
    },
  };
}
