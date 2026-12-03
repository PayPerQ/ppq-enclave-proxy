/**
 * A model lab's own usage-policy refusal, read from its error code.
 *
 * OpenAI answers a request its cybersecurity safeguards flagged with HTTP 400
 * and `error.code: "cyber_policy"`, on its own API and on Azure OpenAI alike.
 * Until now the enclave read that as a bare 400: the body was drained unread,
 * the code was lost, and the candidate loop moved on and sent the SAME prompt
 * to the next upstream. So a request one OpenAI organisation had just flagged
 * was replayed against a second, and the one signal that precedes an abuse
 * notice never reached horse-power.
 *
 * Two things change (horse-power ADR 0005):
 *
 *  - The refusal is the answer. The prompt is not sent to another upstream to
 *    get around it; the caller is told the lab refused, with the lab's code.
 *  - The code is reported (`upstream_code`), so refusals can be counted per
 *    account.
 *
 * WHAT IS READ. One member of the error envelope, `error.code`, and only to
 * compare it against `LAB_REFUSAL_CODES`. A code not on the list is not
 * reported and changes nothing. The message is never read: it can quote the
 * request.
 *
 * Only `cyber_policy` is on the list. A content-filter 400 is deliberately
 * not: the fallback after one is existing behaviour that serves requests
 * today, and changing it is a separate decision.
 */

/** Providers whose 400 is read for a lab refusal: OpenAI's models on OpenAI's API and on Azure OpenAI. */
export const LAB_REFUSAL_PROVIDERS = Object.freeze(['openai', 'azure']);
/** Error codes that are a lab's usage-policy refusal of the request. */
export const LAB_REFUSAL_CODES = Object.freeze(['cyber_policy']);

const PROVIDERS = new Set(LAB_REFUSAL_PROVIDERS);
const CODES = new Set(LAB_REFUSAL_CODES);

/** Whether a failed attempt's body is read at all: these providers, HTTP 400 only. */
export function shouldReadLabRefusal(provider, status) {
  return PROVIDERS.has(provider) && status === 400;
}

/** The lab's refusal code in an error envelope, or undefined. */
export function labRefusalCode(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  let code;
  try {
    code = JSON.parse(text)?.error?.code;
  } catch {
    return undefined;
  }
  return typeof code === 'string' && CODES.has(code) ? code : undefined;
}

/** Whether a code read elsewhere (an in-stream error frame) is a lab refusal. */
export function isLabRefusalCode(code) {
  return typeof code === 'string' && CODES.has(code);
}

/** What the caller is answered with. Ours, not the lab's text: that can quote the request. */
export const LAB_REFUSAL_STATUS = 400;
export function labRefusalMessage() {
  return "The model's provider refused this request under its usage policy. It was not sent to another provider.";
}
