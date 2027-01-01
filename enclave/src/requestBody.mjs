/**
 * Reading a client's request body under a byte limit.
 *
 * A body over the limit used to be answered by destroying the request, so the
 * client saw a dropped connection mid-upload, never the status. Here the rest
 * of the body is read and thrown away (nothing over the limit is kept), so the
 * 413 that follows reaches a client that only reads after it has finished
 * writing. The discard is bounded in bytes and time; past either, reading
 * stops, the 413 is written, and the connection is destroyed shortly after
 * (closeAfter).
 */

export const CHAT_MAX_REQUEST_BODY_BYTES = 32 * 1024 * 1024;

/**
 * How much of an over-limit body is read and discarded before giving up: as
 * much again as the route's limit, capped, so a route with a small limit
 * (speech, read before any credential) discards little.
 */
export const DISCARD_MAX_BYTES = 32 * 1024 * 1024;
export const DISCARD_MAX_MS = 30_000;

export function discardBound(limitBytes) {
  return Math.min(limitBytes, DISCARD_MAX_BYTES);
}

export class RequestTooLargeError extends Error {
  constructor(limitBytes, { delivered }) {
    super(tooLargeMessage(limitBytes));
    this.name = 'RequestTooLargeError';
    this.limitBytes = limitBytes;
    /** False when the discard gave up with the client still writing: see closeAfter(). */
    this.delivered = delivered;
  }
}

export function tooLargeMessage(limitBytes) {
  const mb = limitBytes / (1024 * 1024);
  const shown = mb >= 1 ? `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB` : `${Math.round(limitBytes / 1024)} KB`;
  return `Request body is too large. The limit is ${shown}; remove or shrink attachments and try again.`;
}

export function isTooLarge(e) {
  return e instanceof RequestTooLargeError;
}

/**
 * The closed `reason` reported with `request_unreadable`, where this build can
 * tell. hp's UNREADABLE_REASONS is the list.
 */
export function unreadableReason(e) {
  if (isTooLarge(e)) return 'too_large';
  if (e instanceof SyntaxError) return 'bad_json';
  if (e?.message === 'EHBP not initialised') return 'not_initialised';
  return undefined;
}

export function readRequestBody(
  req,
  limitBytes = CHAT_MAX_REQUEST_BODY_BYTES,
  { discardMaxBytes = discardBound(limitBytes), discardMaxMs = DISCARD_MAX_MS } = {},
) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    let over = false;
    let timer = null;
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    // Stop reading and let the caller answer; closeAfter() ends the connection.
    const giveUp = () => {
      req.pause?.();
      settle(reject, new RequestTooLargeError(limitBytes, { delivered: false }));
    };
    const declared = Number(req.headers?.['content-length']);
    if (Number.isFinite(declared) && declared > limitBytes + discardMaxBytes) return giveUp();
    req.on('data', (c) => {
      size += c.length;
      if (over) {
        if (size > limitBytes + discardMaxBytes) giveUp();
        return;
      }
      if (size > limitBytes) {
        over = true;
        chunks = null;
        timer = setTimeout(giveUp, discardMaxMs);
        timer.unref?.();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (over) settle(reject, new RequestTooLargeError(limitBytes, { delivered: true }));
      else settle(resolve, Buffer.concat(chunks));
    });
    req.on('error', (e) => settle(reject, e));
  });
}

/** How long an undelivered answer may take to flush before the connection is destroyed anyway. */
export const UNDELIVERED_CLOSE_MS = 5_000;
/**
 * How long the connection is left open after the answer is flushed. Destroying
 * it at once resets a client that is still writing, and a reset can discard
 * the answer it has not read yet.
 */
export const UNDELIVERED_LINGER_MS = 2_000;

/**
 * For an over-limit body whose discard gave up: the connection is destroyed
 * UNDELIVERED_LINGER_MS after the response about to be written is flushed (or
 * UNDELIVERED_CLOSE_MS after now, if it never is). No `Connection: close` on
 * the response: with it Node closes the socket as the response finishes, which
 * is the reset the linger is there to avoid. A no-op for every other error.
 */
export function closeAfter(
  req,
  res,
  e,
  { closeMs = UNDELIVERED_CLOSE_MS, lingerMs = UNDELIVERED_LINGER_MS } = {},
) {
  if (!isTooLarge(e) || e.delivered) return;
  let timer = setTimeout(() => req.destroy(), closeMs);
  timer.unref?.();
  res.once('finish', () => {
    clearTimeout(timer);
    timer = setTimeout(() => req.destroy(), lingerMs);
    timer.unref?.();
  });
  res.once('close', () => clearTimeout(timer));
}
