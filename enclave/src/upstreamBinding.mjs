// Family-level upstream binding — the part of #58 that PREVENTS substitution
// rather than merely recording it.
//
// WHAT WAS AND WAS NOT ALREADY PREVENTED
// --------------------------------------
// `UPSTREAM_PORTS` in server.mjs is already a de-facto host allowlist: a
// candidate naming a host absent from it gets no tunnel and is skipped, and the
// parent's vsock-proxy allowlist independently constrains the same set. So
// horse-power CANNOT direct a request to an arbitrary endpoint.
//
// What it can do is PAIR any model family with any of those hosts. Nothing
// stopped an `anthropic/*` request being sent to `api.fireworks.ai`. That is
// the realistic fraud — an expensive model served by a cheap provider — and it
// is what this file refuses.
//
// WHY THE MAP IS DELIBERATELY MINIMAL
// -----------------------------------
// Issue #7 is explicit that catalog-dependent logic must stay in horse-power:
// the enclave has four exactly-pinned dependencies and a reproducible build, hp holds the
// live catalog, and duplicating the catalog here is how the two drift. This map
// is therefore NOT a catalog. It keys on the VENDOR NAMESPACE of a model id
// (`anthropic/`, `openai/`, `google/`), which is a stable naming convention
// rather than a catalog fact, and it covers only namespaces whose canonical
// direct provider is unambiguous.
//
// Everything else is unconstrained among the hosts the enclave can reach at
// all. That is the conservative direction: an absent rule permits what already
// worked, while a wrong rule costs the OpenRouter margin on some traffic and
// never an outage.
//
// FAIL-SAFE, NOT FAIL-STOP
// ------------------------
// A violating candidate is SKIPPED, not fatal. OpenRouter is permitted for
// every family and is the terminal candidate in every list, so the request
// still gets served — it just cannot be served by the substituted provider.
// Denying the substitution must not become a way to deny the user their answer.
//
// The denial is recorded in the routing receipt and reported to hp through the
// content-free error channel, because a silent refusal would be indistinguishable
// from a provider being down.

import { FIREWORKS_SPOT_ROUTER_RE } from './fireworksSpot.mjs';

/** Always permitted: the terminal fallback for every model. */
const UNIVERSAL = 'openrouter.ai';

/**
 * Vendor namespace -> the direct hosts it may reach, besides OpenRouter.
 *
 * Keys are matched as a prefix of the requested model id. Add a namespace only
 * when its canonical direct provider is not in doubt.
 */
export const FAMILY_BINDINGS = Object.freeze({
  // Anthropic models go direct to Anthropic's Messages API, or via OpenRouter.
  // `gateway.respan.ai` is Respan's gateway to the same API (horse-power
  // #1462); FAMILY_HOST_PROVIDERS and the `respan` provider binding below hold
  // it to model ids that name Anthropic as the upstream.
  // `api.venice.ai` serves Claude on its chat wire (horse-power #1571), as
  // provider `venice-claude` only (FAMILY_HOST_PROVIDERS).
  // `aiplatform.googleapis.com` is Vertex's Anthropic publisher endpoint
  // (horse-power #1758), as provider `vertex-claude` only.
  'anthropic/': ['api.anthropic.com', 'gateway.respan.ai', 'api.venice.ai', 'aiplatform.googleapis.com'],
  // OpenAI frontier models are served from Bedrock's OpenAI-Responses surface
  // (bedrock-mantle), the only endpoint that carries them. Two regions are
  // provisioned, so both are legitimate.
  'openai/': [
    'bedrock-mantle.us-east-1.api.aws',
    'bedrock-mantle.us-east-2.api.aws',
    // GPT-6 Astra is served from us-west-2 only (model card, probed
    // 2026-09-10); the other frontier models stay in the east regions.
    'bedrock-mantle.us-west-2.api.aws',
    // OpenAI first-party (horse-power #1156): the same models on OpenAI's own
    // Responses API, on our reseller project key.
    'api.openai.com',
    // Azure OpenAI deployments on the ppq-foundry resource (provider `azure`):
    // the same models on the Responses API. Must equal upstreams.mjs
    // FOUNDRY_HOST.
    'ppq-foundry.services.ai.azure.com',
  ],
  // Google models go direct to Vertex.
  'google/': ['aiplatform.googleapis.com'],
  // Tinfoil TEE models go to Tinfoil's confidential router and nowhere else
  // (#210). OpenRouter is still "permitted" by the UNIVERSAL rule below, but
  // never reached: server.mjs strips the OpenRouter terminal from a private
  // candidate list before this check runs. Must equal TINFOIL_HOST in
  // tinfoil.mjs (a constant there for the same reason); a different router
  // is a measured change.
  'private/': ['inference.tinfoil.sh'],
  'venice/': ['api.venice.ai'],
  // Abliteration AI's namespace goes to Abliteration AI and nowhere else,
  // except the models Venice also hosts (MODEL_BINDINGS above).
  'abliteration/': ['api.abliteration.ai'],
});

/**
 * Exact model ids whose hosts differ from their family's. Judged BEFORE the
 * family map, and by equality, never by prefix: a rule that widens a family
 * must name the ids it widens it for and nothing that merely starts like them.
 *
 * Four Abliteration AI models are also hosted by Venice, which is their
 * fallback (horse-power #1371, #1693, abliterationSeed.ts): they are sourced from
 * api.abliteration.ai and may fall back to api.venice.ai. Each has two ids:
 *
 *  - `abliteration/abliterated-model-large-*` and `abliteration/arlen-1`,
 *    the id they are published under. The `abliteration/` family alone would
 *    keep them off Venice.
 *  - `venice/abliteration-abliterated-model-large-*` and `venice/arlen-1`,
 *    the id they were FIRST
 *    published under, which hp still accepts as an alias. The client's literal
 *    is judged as well as hp's resolution (checkBindings), so without these
 *    entries the `venice/` family would refuse api.abliteration.ai for every
 *    caller still sending an old id.
 *
 * Every other `venice/` and `abliteration/` id keeps its family's single host.
 * Keep in step with directOnly.mjs DIRECT_ONLY_MODELS.
 */
const ABLITERATION_THEN_VENICE = Object.freeze(['api.abliteration.ai', 'api.venice.ai']);
export const MODEL_BINDINGS = Object.freeze({
  'abliteration/abliterated-model-large-flash': ABLITERATION_THEN_VENICE,
  'abliteration/abliterated-model-large-flash-v2': ABLITERATION_THEN_VENICE,
  'abliteration/abliterated-model-large-v2': ABLITERATION_THEN_VENICE,
  'abliteration/arlen-1': ABLITERATION_THEN_VENICE,
  'venice/abliteration-abliterated-model-large-flash': ABLITERATION_THEN_VENICE,
  'venice/abliteration-abliterated-model-large-flash-v2': ABLITERATION_THEN_VENICE,
  'venice/abliteration-abliterated-model-large-v2': ABLITERATION_THEN_VENICE,
  'venice/arlen-1': ABLITERATION_THEN_VENICE,
});

/**
 * Family -> host -> the only providers that may serve the family on that host.
 * The Foundry host carries the Azure OpenAI deployments (`azure`) and the
 * Fireworks and Grok deployments (`foundry`); only the first are OpenAI models.
 */
export const FAMILY_HOST_PROVIDERS = Object.freeze({
  'openai/': Object.freeze({ 'ppq-foundry.services.ai.azure.com': Object.freeze(['azure']) }),
  'anthropic/': Object.freeze({
    'gateway.respan.ai': Object.freeze(['respan']),
    'api.venice.ai': Object.freeze(['venice-claude']),
    'aiplatform.googleapis.com': Object.freeze(['vertex-claude']),
  }),
  // The Vertex host also carries the Claude models; a Google model is served
  // there by `vertex` only.
  'google/': Object.freeze({ 'aiplatform.googleapis.com': Object.freeze(['vertex']) }),
});

/**
 * The form a model id is judged in: lower-cased, with OpenRouter's `~` alias
 * prefix (`~author/x-latest`, accepted by trace.mjs MODEL_RE and stripped by
 * webSearchTransforms.mjs modelNamespace) removed. Before this, `~anthropic/x`
 * matched no family and fell through to the permissive default below, so one
 * tilde turned the check off (Oct 17-19 security reports, Raju Arling Toni).
 */
export function bindingModelId(model) {
  return typeof model === 'string' ? model.toLowerCase().replace(/^~/, '') : model;
}

/**
 * Is this pairing of model id and upstream host permitted?
 *
 * @param {string} requestedModel a model id: the CLIENT's literal or hp's
 *        resolved id (see checkBindings for why both are judged), never the
 *        namespace-less wire id
 * @param {string} host           the hostname the enclave would validate TLS against
 * @param {string} [provider]     the candidate's provider (FAMILY_HOST_PROVIDERS)
 * @returns {{allowed: boolean, family?: string, permitted?: string[]}}
 */
export function checkBinding(requestedModel, host, provider) {
  if (typeof host !== 'string' || host.length === 0) {
    // No host to judge. The builder will skip this candidate for want of a
    // tunnel anyway; refusing here too would just double-report it.
    return { allowed: true };
  }
  if (host === UNIVERSAL) return { allowed: true };
  if (typeof requestedModel !== 'string') return { allowed: true };

  const model = bindingModelId(requestedModel);
  if (Object.hasOwn(MODEL_BINDINGS, model)) {
    const hosts = MODEL_BINDINGS[model];
    const permitted = [...hosts, UNIVERSAL];
    return { allowed: hosts.includes(host), family: model, permitted };
  }
  for (const [family, hosts] of Object.entries(FAMILY_BINDINGS)) {
    if (!model.startsWith(family)) continue;
    const permitted = [...hosts, UNIVERSAL];
    if (!hosts.includes(host)) return { allowed: false, family, permitted };
    // A host shared with another provider's deployments is permitted for the
    // family only through the provider that serves the family there.
    const via = FAMILY_HOST_PROVIDERS[family]?.[host];
    if (via && !via.includes(provider)) return { allowed: false, family, permitted };
    return { allowed: true, family, permitted };
  }
  // No rule for this namespace: permit. See "deliberately minimal" above.
  return { allowed: true };
}

/**
 * Judge a candidate host against EVERY id the request has carried: the string
 * the client sent and the id horse-power resolved it to.
 *
 * Judging only the resolved id made the check decorative against the party it
 * exists to constrain. hp supplies `resolved_model` in the same authorize
 * answer as the candidate list, so an hp that wanted `anthropic/x` served from
 * api.fireworks.ai could resolve it to `vendor/x` first and the family map
 * would match nothing (Oct 17-19 security reports: roolzer, Bron Zeee). The
 * client's literal is the one id hp does not author, so it is judged too; a
 * legitimate alias resolution (`claude-sonnet` -> `anthropic/claude-sonnet-5`)
 * passes because an id with no mapped namespace permits everything.
 *
 * Returns the first refusal, naming which id refused, else allowed.
 *
 * @param {Array<string|undefined|null>} ids
 * @param {string} host
 * @returns {{allowed: boolean, model?: string, family?: string, permitted?: string[]}}
 */
export function checkBindings(ids, host, provider) {
  for (const id of ids) {
    const r = checkBinding(id, host, provider);
    if (!r.allowed) return { ...r, model: id };
  }
  return { allowed: true };
}

/** Stable reason string for the receipt and the error report. */
export const BINDING_VIOLATION = 'upstream_not_bound_to_family';

// ---------------------------------------------------------------------------
// Provider binding -- the OTHER half of what a candidate asserts.
//
// A candidate from /enclave/authorize names three things independently:
// `provider` (what the settle and the receipt will say served the request),
// `host` (which tunnel the bytes go down, and the name TLS is validated
// against) and `key_ref` (which provisioned secret goes in the Authorization
// header). checkBinding above ties the MODEL FAMILY to the host; nothing tied
// the three candidate fields to each other. So a candidate reading
// `{ provider: 'fireworks', host: 'api.venice.ai', key_ref: 'openrouter' }`
// was built, sent PayPerQ's OpenRouter key to Venice, and settled as Fireworks
// (Oct 17-19 security reports: bgsparsiti finding 2, bronzeee F2; both
// reproduced locally against the real server with stand-in hosts).
//
// Reachable hosts are already limited to UPSTREAM_PORTS, so a key can only
// ever be misdirected to one of PayPerQ's own providers, never an attacker's
// host -- this is credential hygiene and settle integrity, not exfiltration.
// It still should not be possible, and it is one more thing the enclave
// decides for itself rather than taking hp's word for.
//
// Each provider the enclave can serve already has exactly one key and a
// closed set of tunnels, both measured into the image, so unlike the family
// map this table IS complete: a provider name it does not list is one the
// enclave has no secret for, and such a candidate is refused rather than
// permitted (the family map's "absent rule permits" rationale does not apply
// -- there is no legitimate traffic it could break).
//
// FAIL-SAFE, like checkBinding: a violating candidate is SKIPPED with a stable
// reason, never fatal; the OpenRouter terminal still serves the request.
// ---------------------------------------------------------------------------

/**
 * Provider -> the hosts it may be reached at, the one key_ref whose secret
 * may be presented to it, and the wire dialect (`api_style`) that selects the
 * request builder. Hosts must match UPSTREAM_PORTS in server.mjs (a host with
 * no tunnel is dead anyway, see the reachability test); key_refs match
 * UPSTREAM_KEYS / the bedrock and vertex holders; api_styles match hp's
 * DirectApiStyle ('openai' | 'bedrock' | 'anthropic', registry.ts).
 *
 * api_style is bound because it is a FOURTH way to pick a credential: the
 * 'bedrock' style signs with the host-delivered STS credentials and the
 * 'anthropic' style presents the Anthropic key, regardless of `key_ref`. A
 * candidate `{provider:'venice', host:'api.venice.ai', key_ref:'venice',
 * api_style:'bedrock'}` passes the three-field check and would still hand
 * SigV4-signed AWS credentials to Venice (CodeRabbit on #338). An absent
 * api_style is the legacy shape of an 'openai' candidate and stays permitted
 * for those providers only; bedrock and anthropic always name theirs.
 */
export const PROVIDER_BINDINGS = Object.freeze({
  openrouter: Object.freeze({ hosts: Object.freeze(['openrouter.ai']), key_ref: 'openrouter', api_style: 'openai' }),
  fireworks: Object.freeze({ hosts: Object.freeze(['api.fireworks.ai']), key_ref: 'fireworks', api_style: 'openai' }),
  // Fireworks Spot (fireworksSpot.mjs): the Fireworks host and key, Spot
  // router ids only. The id is what makes a request a Spot one, so a
  // candidate under this name that addresses anything else is refused: it
  // would be served at Standard and settled as Spot.
  'fireworks-spot': Object.freeze({
    hosts: Object.freeze(['api.fireworks.ai']),
    key_ref: 'fireworks',
    api_style: 'openai',
    upstream_model: FIREWORKS_SPOT_ROUTER_RE,
  }),
  // Fireworks' stack behind an Azure resource hostname (upstreams.mjs
  // FOUNDRY_HOST); a different secret, so a different binding.
  foundry: Object.freeze({
    hosts: Object.freeze(['ppq-foundry.services.ai.azure.com']),
    key_ref: 'foundry',
    api_style: 'openai',
  }),
  venice: Object.freeze({ hosts: Object.freeze(['api.venice.ai']), key_ref: 'venice', api_style: 'openai' }),
  // Claude models on Venice's chat wire (horse-power #1571): the Venice host
  // and key, Claude wire ids only.
  'venice-claude': Object.freeze({
    hosts: Object.freeze(['api.venice.ai']),
    key_ref: 'venice',
    api_style: 'openai',
    upstream_model: /^claude-[a-z0-9-]+$/,
  }),
  abliteration: Object.freeze({
    hosts: Object.freeze(['api.abliteration.ai']),
    key_ref: 'abliteration',
    api_style: 'openai',
  }),
  anthropic: Object.freeze({ hosts: Object.freeze(['api.anthropic.com']), key_ref: 'anthropic', api_style: 'anthropic' }),
  // Respan's gateway (horse-power #1462), on the Messages wire with its own
  // key. The gateway chooses among upstreams for a bare model id and serves
  // the named one for a prefixed id (probed 2026-12-03), so only ids that
  // name Anthropic are accepted: the model family cannot be served from
  // another provider behind the gateway. Another family is added by widening
  // this pattern and FAMILY_BINDINGS together.
  respan: Object.freeze({
    hosts: Object.freeze(['gateway.respan.ai']),
    key_ref: 'respan',
    api_style: 'anthropic',
    upstream_model: /^anthropic\/claude-[a-z0-9.-]+$/,
  }),
  // SigV4 with the host-delivered STS credentials (bedrock.mjs reads the
  // holder, not UPSTREAM_KEYS); hp still names the ref, so it is still bound.
  bedrock: Object.freeze({
    hosts: Object.freeze([
      'bedrock-mantle.us-east-1.api.aws',
      'bedrock-mantle.us-east-2.api.aws',
      'bedrock-mantle.us-west-2.api.aws',
    ]),
    key_ref: 'bedrock',
    api_style: 'bedrock',
  }),
  // OpenAI first-party (horse-power #1156): the Responses wire with a Bearer
  // key — the bedrock translation minus SigV4. A FOURTH style so neither the
  // 'bedrock' builder (AWS credentials) nor the 'openai' builder (a chat body
  // OpenAI's reasoning models reject with tools) can be selected for it.
  openai: Object.freeze({
    hosts: Object.freeze(['api.openai.com']),
    key_ref: 'openai',
    api_style: 'openai-responses',
  }),
  // Azure OpenAI deployments on the same Foundry resource and key as
  // `foundry`, but the Responses dialect: a separate provider so neither
  // builder can be selected for the other's candidates.
  azure: Object.freeze({
    hosts: Object.freeze(['ppq-foundry.services.ai.azure.com']),
    key_ref: 'foundry',
    api_style: 'openai-responses',
    // The resource also holds non-OpenAI deployments; this provider is only
    // the OpenAI ones.
    upstream_model: /^(gpt-|chatgpt-|o[0-9]|codex-)/,
  }),
  // The minted OAuth token (vertexAuth.mjs), resolved under this ref. Only the
  // global host has a tunnel; a regional `<loc>-aiplatform.googleapis.com`
  // candidate would be skipped for want of a port before reaching here.
  vertex: Object.freeze({ hosts: Object.freeze(['aiplatform.googleapis.com']), key_ref: 'vertex', api_style: 'openai' }),
  // Claude on Vertex's Anthropic publisher endpoint (horse-power #1758): the
  // same host and minted token on the Messages wire, Claude ids only. The
  // request path is held to the candidate's model by vertexClaude.mjs.
  'vertex-claude': Object.freeze({
    hosts: Object.freeze(['aiplatform.googleapis.com']),
    key_ref: 'vertex',
    api_style: 'anthropic',
    upstream_model: /^claude-[a-z0-9-]+$/,
  }),
  // Must equal TINFOIL_HOST in tinfoil.mjs (and the 'private/' family above).
  // Also the router Voxtral TTS is sealed to (#397), under the speech dialect.
  tinfoil: Object.freeze({
    hosts: Object.freeze(['inference.tinfoil.sh']),
    key_ref: 'tinfoil',
    api_style: 'openai',
    also_api_styles: Object.freeze(['speech']),
  }),
  // Text-to-speech providers (#397, speech.mjs): one dialect, their own keys.
  deepgram: Object.freeze({ hosts: Object.freeze(['api.deepgram.com']), key_ref: 'deepgram', api_style: 'speech' }),
  elevenlabs: Object.freeze({ hosts: Object.freeze(['api.elevenlabs.io']), key_ref: 'elevenlabs', api_style: 'speech' }),
});

/** Stable skip reasons for the trace and the error report. */
export const PROVIDER_UNKNOWN = 'provider_unknown';
export const PROVIDER_HOST_MISMATCH = 'provider_host_mismatch';
export const PROVIDER_KEY_MISMATCH = 'provider_key_mismatch';
export const PROVIDER_API_STYLE_MISMATCH = 'provider_api_style_mismatch';
export const PROVIDER_MODEL_MISMATCH = 'provider_model_mismatch';

/**
 * A candidate field as a short printable label for a reason, a log line or a
 * skip record. hp's candidate list is parsed JSON, so a field can be any
 * value; `String(x)` throws on an object whose `toString` is not callable
 * (`{"toString": 1}`), and a template literal does the same. Nothing here
 * coerces: a string is bounded, anything else is named by type.
 */
export function candidateLabel(value) {
  if (typeof value === 'string') return value.length <= 128 ? value : value.slice(0, 125) + '...';
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  return `<${Array.isArray(value) ? 'array' : typeof value}>`;
}

/**
 * Do this candidate's provider, host and key_ref agree?
 *
 * `host` may be absent on a legacy (pre-host-keyed) candidate: the builder
 * then picks the tunnel by provider name, which is bound by construction, so
 * only the key_ref is judged. An absent key_ref is a mismatch: every provider
 * here needs a credential, and "no ref" would otherwise let the builder's
 * `keys[undefined]` lookup decide.
 *
 * @param {{provider?: string, host?: string, key_ref?: string}} candidate
 * @returns {{allowed: boolean, reason?: string, field?: string, expected?: object}}
 */
export function checkProviderBinding(candidate) {
  const provider = candidate?.provider;
  // Own-property lookup: `PROVIDER_BINDINGS['__proto__']` would otherwise
  // return Object.prototype, which has no `hosts`, and the check below would
  // throw out of the candidate loop instead of skipping (CodeRabbit on #338).
  const rule =
    typeof provider === 'string' && Object.hasOwn(PROVIDER_BINDINGS, provider)
      ? PROVIDER_BINDINGS[provider]
      : undefined;
  if (!rule) return { allowed: false, reason: PROVIDER_UNKNOWN, field: candidateLabel(provider) };
  const host = candidate?.host;
  if (typeof host === 'string' && host.length > 0 && !rule.hosts.includes(host)) {
    return { allowed: false, reason: PROVIDER_HOST_MISMATCH, field: host, expected: rule };
  }
  if (candidate?.key_ref !== rule.key_ref) {
    return {
      allowed: false,
      reason: PROVIDER_KEY_MISMATCH,
      field: candidateLabel(candidate?.key_ref),
      expected: rule,
    };
  }
  // The dialect picks the builder, and two builders pick their own credential
  // (see the table comment). Absent is the legacy 'openai' shape; bedrock and
  // anthropic candidates have always carried theirs.
  const apiStyle = candidate?.api_style;
  const styleOk =
    apiStyle === rule.api_style ||
    (apiStyle === undefined && rule.api_style === 'openai') ||
    (Array.isArray(rule.also_api_styles) && rule.also_api_styles.includes(apiStyle));
  if (!styleOk) {
    return {
      allowed: false,
      reason: PROVIDER_API_STYLE_MISMATCH,
      field: candidateLabel(apiStyle),
      expected: rule,
    };
  }
  if (rule.upstream_model) {
    const upstream = candidate?.upstream_model;
    if (typeof upstream !== 'string' || !rule.upstream_model.test(upstream)) {
      return {
        allowed: false,
        reason: PROVIDER_MODEL_MISMATCH,
        field: candidateLabel(upstream),
        expected: rule,
      };
    }
  }
  return { allowed: true };
}
