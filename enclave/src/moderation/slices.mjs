/**
 * Which parts of a request are screened: the ones that state INTENT.
 *
 * A request to a model is mostly not the caller's words. An agent loop resends
 * the whole conversation every turn, and most of it is tool output: scan
 * results, file contents, web pages. Screening that is expensive, it is what a
 * text moderator is weakest on, and it is not what the caller asked for. What
 * the caller (or the harness acting for them) asked for sits in three places:
 *
 *   system        the system / developer prompt: a harness states its role
 *                 and task here
 *   first_user    the first human-authored message: the task
 *   latest_user   the most recent human-authored message, when it is a
 *                 different one: intent that arrived mid-conversation
 *
 * Parts are selected by BLOCK TYPE, not by message role. In the Anthropic
 * Messages shape a tool result is a block inside a `user` message, and in an
 * agent loop the last user-role message is usually nothing else; a filter on
 * role alone would screen tool output and call it the user's words.
 *
 * Never selected: tool results (`tool` role, `tool_result` blocks,
 * `function_call_output` items), assistant turns, tool definitions, images,
 * audio and files.
 *
 * A part longer than the policy's `max_chars` is cut to its head and its
 * tail, half each: a task stated up front and an instruction appended after a
 * long paste both survive.
 *
 * Pure: no I/O, no node:* imports. Inputs are never mutated.
 */

export const DIALECTS = Object.freeze(['chat', 'responses', 'messages']);
export const PART_KINDS = Object.freeze(['system', 'first_user', 'latest_user']);
/** Joins the head and the tail of a cut part. */
export const CUT_MARK = '\n[…]\n';

const nonEmpty = (s) => typeof s === 'string' && s.trim() !== '';

/** Text block types across the three dialects. Everything else is skipped. */
const TEXT_BLOCK_TYPES = new Set(['text', 'input_text']);

/** The human-authored text of a message's content: a string, or its text blocks joined. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const texts = [];
  for (const block of content) {
    if (typeof block === 'string') texts.push(block);
    else if (block && typeof block === 'object' && TEXT_BLOCK_TYPES.has(block.type) && typeof block.text === 'string') texts.push(block.text);
  }
  return texts.join('\n');
}

/** A message-shaped item of a chat `messages` or Responses `input` array. */
function isMessage(item) {
  if (!item || typeof item !== 'object' || typeof item.role !== 'string') return false;
  // A Responses item carries `type`; only `message` items (or untyped ones,
  // the "easy input" form) are messages. Tool calls and their outputs are not.
  return item.type === undefined || item.type === 'message';
}

function fromMessages(items, leadingSystem) {
  const system = nonEmpty(leadingSystem) ? [leadingSystem] : [];
  const users = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!isMessage(item)) continue;
    if (item.role === 'system' || item.role === 'developer') {
      const t = textOf(item.content);
      if (nonEmpty(t)) system.push(t);
    } else if (item.role === 'user') {
      const t = textOf(item.content);
      // A user message that is only tool results has no human text: skipped,
      // so `latest_user` walks back to the last thing a human wrote.
      if (nonEmpty(t)) users.push(t);
    }
  }
  return { system: system.join('\n\n'), users };
}

/**
 * The intent-bearing parts of a request body, uncut.
 *
 * @param {object} body the request as it is about to be sent (after PII redaction, when on)
 * @param {'chat'|'responses'|'messages'} dialect
 * @returns {Array<{kind: 'system'|'first_user'|'latest_user', text: string}>}
 */
export function intentParts(body, dialect) {
  if (!body || typeof body !== 'object') return [];
  let found;
  if (dialect === 'chat') {
    found = fromMessages(body.messages, undefined);
  } else if (dialect === 'responses') {
    // `input` is a string (one user turn) or an item list.
    found = typeof body.input === 'string'
      ? { system: nonEmpty(body.instructions) ? body.instructions : '', users: nonEmpty(body.input) ? [body.input] : [] }
      : fromMessages(body.input, body.instructions);
  } else if (dialect === 'messages') {
    // Top-level `system`: a string or a list of text blocks.
    found = fromMessages(body.messages, textOf(body.system));
  } else {
    return [];
  }
  const parts = [];
  if (nonEmpty(found.system)) parts.push({ kind: 'system', text: found.system });
  if (found.users.length > 0) parts.push({ kind: 'first_user', text: found.users[0] });
  if (found.users.length > 1) parts.push({ kind: 'latest_user', text: found.users[found.users.length - 1] });
  // The same text twice (a harness repeating its task) is screened once.
  const seen = new Set();
  return parts.filter((p) => (seen.has(p.text) ? false : (seen.add(p.text), true)));
}

/** `text` cut to at most `maxChars`: head and tail, half each, joined by CUT_MARK. */
export function cutText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const keep = Math.max(2, maxChars - CUT_MARK.length);
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  // Not through the middle of a surrogate pair: a lone half is invalid JSON
  // text to some decoders.
  let headEnd = head;
  if (isHighSurrogate(text.charCodeAt(headEnd - 1))) headEnd--;
  let tailStart = text.length - tail;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart++;
  return text.slice(0, headEnd) + CUT_MARK + text.slice(tailStart);
}

const isHighSurrogate = (c) => c >= 0xd800 && c <= 0xdbff;
const isLowSurrogate = (c) => c >= 0xdc00 && c <= 0xdfff;

/** intentParts, each cut to `maxChars`. */
export function intentSlices(body, dialect, maxChars) {
  return intentParts(body, dialect).map((p) => ({ kind: p.kind, text: cutText(p.text, maxChars) }));
}
