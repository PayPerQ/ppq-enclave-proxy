# ppq-enclave-proxy

A confidential-computing proxy for PayPerQ chat. It runs inside an **AWS Nitro
Enclave** so that **PayPerQ cannot observe the content** of user queries or
model responses. Every chat completion PayPerQ serves, whether from the web
app (`enclave.ppq.ai`) or the public API (`api.ppq.ai`), terminates its TLS
*inside* the enclave; the enclave calls the model provider, and PayPerQ's
backend (horse-power) is never on the byte path. It receives only **billing
metadata**: token counts, cost, credit id, and a content-free trace. There is
one disclosed exception, for models whose lab requires abuse screening: a set
of numeric **moderation scores** per request
(see [Lab moderation](#lab-moderation-the-one-thing-derived-from-content)).

This repository is **public and its builds are reproducible on purpose**: the
privacy claim only holds if anyone can rebuild this exact source, reproduce the
enclave measurement (`PCR0`), and verify that the running enclaves match. See
[Reproducible builds](#reproducible-builds) and [REPRODUCE.md](REPRODUCE.md).

Current published measurement: [`attestation/published-pcr.json`](attestation/published-pcr.json)
(history in [`attestation/PUBLISHED_PCR.md`](attestation/PUBLISHED_PCR.md)).
How the boxes are run is in [OPERATIONS.md](OPERATIONS.md); this file is the
claim and how to check it.

## If you only read one section: verify it

Four checks, from cheapest to most complete. Each one is something PayPerQ
cannot fake for you.

1. **The certificate you were served is the one the enclave attests to.**
   Nothing on the parent can read the stream if this holds.
   ```bash
   # the SPKI hash of the certificate you were actually served
   echo | openssl s_client -connect enclave.ppq.ai:443 -servername enclave.ppq.ai 2>/dev/null \
     | openssl x509 -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256
   # the value the NSM-signed attestation document commits to; these MUST match
   curl -s "https://enclave.ppq.ai/attestation?nonce=$(openssl rand -hex 16)" | jq -r .cert_spki_sha256
   ```
   Repeat with `api.ppq.ai` in both places for the API path.
2. **The enclave runs the published code.** Verify the attestation document's
   signature chain to the AWS Nitro root and its `PCR0` against
   `attestation/published-pcr.json`:
   ```bash
   node scripts/check-live-attestation.mjs --host enclave.ppq.ai
   ```
3. **Your request went where you paid for it to go.** Send one and verify its
   signed routing receipt against the same attestation:
   ```bash
   node client/verify-receipt.mjs --key sk-... --pcr0 <the measurement you pinned>
   ```
4. **The published number came from this source.** Rebuild it
   ([REPRODUCE.md](REPRODUCE.md)), or check the Sigstore attestation on the
   build that produced it:
   `gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`.

The rest of this document explains what each check proves and, just as
important, what it does not.

## Threat model

**What this protects.** PayPerQ, meaning the parent EC2 instances, their
operators, the backend, databases and logs, cannot read the **content** of a
request or a response. The client's TLS session ends inside the enclave, with a
browser-trusted Let's Encrypt certificate whose private key was generated in an
enclave and has never existed outside one. The parent forwards encrypted bytes
and holds no key that could open them.

**What PayPerQ still sees.** Metadata, and no claim of unlinkability is made:

- The enclave settles every request to horse-power with the credit id, model,
  token counts and cost, plus a content-free routing trace: timings, the route
  taken, and the request's *shape* (field names, message and tool counts,
  routing preferences; see
  [Observability](#observability-what-leaves-the-enclave-about-a-request)).
  PayPerQ can therefore tie an account to a timestamp, a model, a response
  size and the client's request settings. It cannot read the text.
- For a model from a lab that is screened for abuse (today: OpenAI's and
  Google's models), PayPerQ also receives **moderation scores**: numbers
  between 0 and 1 for a fixed list of harm categories. OpenAI's moderation
  endpoint produces them from the parts of the request the enclave sends it,
  **including for requests bound for Google's models**, which OpenAI would
  not otherwise see; the
  enclave keeps the highest score per category and reports that. This is
  derived from content. It is not the content, and it is the only such
  value; see
  [Lab moderation](#lab-moderation-the-one-thing-derived-from-content).
- The parent instance sees the TLS server name (SNI is cleartext in every TLS
  handshake), connection timing and byte counts. On the `api.ppq.ai` path it
  also sees the client's IP address, which it passes to the enclave and on to
  horse-power (see [The api path](#the-api-path-proxy-protocol)). On the
  `enclave.ppq.ai` path the parent logs the load balancer's private address,
  but the load balancer itself, being AWS infrastructure PayPerQ operates,
  sees the client IP. Do not read "the parent is blind" as "PayPerQ cannot
  learn your IP".

**What this does NOT protect.** The upstream model provider (OpenRouter,
Anthropic, Respan, Fireworks, Fireworks on Microsoft Foundry, Venice,
Abliteration AI, Google Vertex, AWS Bedrock, OpenAI, Azure OpenAI) receives
plaintext;
it must, to run inference. The guarantee is *"PayPerQ is blind,"* not
end-to-end secrecy from every party. The exception is the `private/*` models,
which run inside Tinfoil's confidential VMs: for those the provider is blind
too. See [Tinfoil private models](#tinfoil-private-models-private-the-relay-and-the-seal-on-your-behalf).

**What this covers.** Chat completions, the structured-decision endpoint and
text-to-speech (`/v1/audio/speech`, so the text a user has read aloud is as
private as the chat it came from; Voxtral is sealed to Tinfoil's router, so for
it the speech provider is blind too). Every other PayPerQ route that reaches
the enclave on `api.ppq.ai` (image and video generation, batch transcription,
balance, data endpoints) is
[passed through](#routes-the-enclave-does-not-serve-the-transparent-proxy) to
horse-power verbatim; those requests transit the enclave but carry no privacy
claim. Live speech-to-text (`/ws/transcribe`) is
[served in the enclave](#live-transcription-wstranscribe) when the box is
switched to it, and proxied like the rest when it is not.

**The guarantee is only meaningful if the client verifies attestation** and
pins the published `PCR0` before sending anything. A client that skips
verification is trusting PayPerQ's word, which is exactly what this design
exists to make unnecessary. See [Verifying the enclave](#verifying-the-enclave).

## Architecture

```
client                    AWS edge + EC2 parent (untrusted)                     ENCLAVE (attested)
  │                                                                          ┌──────────────────────────┐
  │  TLS ──▶ NLB (TCP passthrough) ──▶ nginx :443 ──▶ socat :8443 ──vsock──▶│ terminates the client's  │
  │          enclave.ppq.ai            SNI preread     raw bytes             │ TLS (Let's Encrypt key   │
  │          no TLS termination        no key, no      no key                │ generated in-enclave)    │
  │                                    termination                           │ opens the EHBP seal if   │
  │  TLS ──▶ NLB (client IP kept) ──▶ nginx :8445 ──▶ socat :8445 ──vsock──▶│   present                │
  │          api.ppq.ai                PROXY v1 line   raw bytes             │ eligibility + routing    │
  │                                                                          │ provider keys via        │
  │                                                                          │   attestation-gated KMS  │
  │                                                                          │ calls the upstream ──────┼──▶ provider
  │                                                                          │ extracts usage/cost      │
  │                                                                          │ signs a routing receipt  │
  │                                                                          │ POST /enclave/settle ────┼──▶ horse-power
  │                                                                          └──────────────────────────┘    (metadata only)
```

**Nothing on the parent can read the stream.** Both load balancers are Network
Load Balancers with plain TCP listeners; nginx runs `ssl_preread` and forwards
by server name without terminating; socat bridges TCP to the enclave's vsock.
None of them holds a private key for any of the public names. The certificate
the client is served is the one the NSM-signed attestation commits to, and
`scripts/check-live-attestation.mjs`, run every six hours from CI against every
box, is designed to catch precisely a mismatch.

### The hostnames

| Hostname | What it is | Who uses it |
|---|---|---|
| `api.ppq.ai` | The api NLB in front of every enclave box, port 8445 with PROXY protocol. About 95% of new connections | API clients, SDKs, the npm proxy |
| `enclave.ppq.ai` | The NLB in front of every enclave box, port 8443 | The web app |
| `enclave-direct.ppq.ai` | The build host's own Elastic IP, no load balancer | Certificate renewal from CI, the reference verifier, operators |
| `enclave-dev.ppq.ai` | A separate dev enclave with no production secrets ([DEV-ENCLAVE.md](DEV-ENCLAVE.md)) | Testing measured-code changes |

All three production names are on one certificate and all three terminate
inside the enclave. The difference is only *which box* you reach: the direct
name always lands on the build host, which is the single renewal authority;
the public names land on whichever box the load balancer picks. Every box
presents the same `PCR0`, the same HPKE key and the same certificate, so a
client never needs to know or care which one answered.

### The api path (PROXY protocol)

`api.ppq.ai` needs the client's address, because horse-power rate-limits,
geo-blocks and logs by it, and nothing on the path can put it in an HTTP
header, because nothing on the path sees HTTP. The one mechanism that works
*below* TLS is [PROXY protocol](https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt):
nginx, the last hop that knows the address, prepends a small text line to the
connection, and the enclave reads it before it starts the handshake
(`proxyListener.mjs`, which parses v1 and v2). The address is recorded as
`req.socket.clientIp`, taken from that header alone and never from
`x-forwarded-for` or any header a client can send. From there the request is
handled identically to the `enclave.ppq.ai` path; the differences are that the
trace's `client_ip` is present and that the authorize call and every proxied
route carry an `x-ppq-client-ip` pair, MAC'd with the settle secret over the
address and the current Unix minute, so nothing between the enclave and
horse-power can substitute another address.

The client address is asserted by the host, exactly like the load balancer's
own view of the peer. Its integrity rests on the host; it is not part of the
privacy claim, and the [threat model](#threat-model) already states that the
parent sees IPs and metadata. How the arm is installed, which of the box's
legitimate services can write the header (root and nginx's workers, through
the `root:nginx` unix socket) and why the vsock hop behind it is not an
authentication boundary ([Known gap 10](#known-gaps--read-before-quoting-the-privacy-claim)),
and why the two paths are two ports rather than a flag are in
[OPERATIONS.md](OPERATIONS.md#the-api-arm-8445-proxy-protocol).

### EHBP: why a second layer still exists

Requests may additionally carry an HPKE-sealed body (EHBP, header
`Ehbp-Encapsulated-Key`), sealed to the enclave's HPKE public key. With TLS
already ending in the enclave this looks redundant; it is not, for one class of
client: **browser JavaScript cannot read its own TLS peer certificate**, so a
page can verify an attestation perfectly and still have nothing to compare its
connection against. A malicious host could terminate the browser's TLS and
proxy the attestation through. EHBP closes that: the browser verifies the
attestation, takes the HPKE key *from inside the signed document*, and seals to
it. The web app does this.

SDK and CLI clients that *can* inspect the certificate get the same property
from attested TLS alone. Both paths remain, and `/attestation` commits to both
keys (see the table under [Verifying the enclave](#verifying-the-enclave)).

### Outbound, keys, billing

- **Outbound:** the enclave reaches every upstream, KMS, Let's Encrypt and
  horse-power through host-side `vsock-proxy` hops. TLS to each is validated
  inside the enclave against the real hostname; the proxy forwards bytes and
  can only choose *whether* a connection happens, never read it. The allow-list
  is written by `scripts/run-host.sh`: `openrouter.ai`, `api.fireworks.ai`,
  `api.anthropic.com`, `gateway.respan.ai` (Respan's gateway to Anthropic's
  Messages API), `api.venice.ai`, `api.abliteration.ai`,
  `ppq-foundry.services.ai.azure.com`
  (Fireworks on Microsoft Foundry, and Azure OpenAI deployments on the same
  resource), `api.openai.com` (OpenAI first-party, the
  Responses API), `aiplatform.googleapis.com`,
  `oauth2.googleapis.com`, `bedrock-mantle.{us-east-1,us-east-2,us-west-2}.api.aws`,
  `inference.tinfoil.sh`, `atc.tinfoil.sh`, `api.deepgram.com` and
  `api.elevenlabs.io` (text-to-speech, #397), the settle host, Let's Encrypt
  (production and staging) and KMS. Nothing else is reachable from inside.
- **Key custody:** provider API keys are KMS-encrypted and `kms:Decrypt` is
  gated on `kms:RecipientAttestation:PCR0`, so KMS releases them **only** to an
  enclave whose measurement is on the published allow-list. Operators cannot
  extract them. `boot.sh` falls back to a plaintext key from the init channel
  when the ciphertext or the tool is absent, or when the decrypt fails;
  `/health` reports which happened per provider under `key_sources` (see
  [Known gaps](#known-gaps--read-before-quoting-the-privacy-claim)).
- **Billing:** the enclave never writes to a database. It reports token counts
  and cost to horse-power `POST /enclave/settle`, which applies the margin and
  debits credits. The call is idempotent by a `settle_id` the enclave mints per
  request; the client's `x-request-id` is carried alongside for correlation
  but is deliberately **not** the idempotency key, because a client that
  reused one would have every request after the first served and never
  billed. The same `settle_id` is announced in the `POST /enclave/authorize`
  payload, so the balance hold horse-power takes at authorize (its expected
  cost, reserved against the account until this request settles — horse-power
  #1046) is keyed on an id the enclave chose and released by exactly this
  request's settle or terminal error report. The authorize payload itself is
  the model, the requested `max_tokens` and `n`, the `settle_id`, the
  `pii_redaction` flag, the input measure (byte and token counts, media
  sizes) and the `reasoning_effort` the body named (one of six words, so
  horse-power can size the output floor it refuses always-on thinking models
  below — #404 / horse-power #1198). Nothing in the call is content; the full
  field list is under
  [Observability](#observability-what-leaves-the-enclave-about-a-request).

## Routes the enclave does not serve: the transparent proxy

On `api.ppq.ai`, which carries more than chat, the request router runs a thin
check first: is this `method + path` one the enclave serves itself?

- `POST /chat/completions`, `POST /v1/chat/completions`
- `POST /v1/decisions`, `POST /decisions`, `POST /v1/systemone`
  (structured-decision models, `decisions.mjs`)
- `POST /v1/messages`, `POST /v1/messages/count_tokens` (the Anthropic
  Messages dialect, what Claude Code speaks; `messages.mjs`). A direct
  candidate horse-power offers is tried first — Anthropic first-party
  (`api.anthropic.com/v1/messages`, the body as is, but for `safeguards` below), Fireworks
  (`/inference/v1/messages`), OpenAI and Azure OpenAI (translated to the
  Responses API) —
  and the rest is forwarded verbatim to OpenRouter's `/api/v1/messages`; the
  frames come back untouched (the wire model id rewritten to the public
  slug) and only the usage is read, for the settle. Anthropic's
  `safeguards` field goes direct only to Anthropic, to Respan's gateway to
  it or to Vertex AI's Anthropic endpoint, and only with its
  `dangerous-tool-use-*` beta; without the beta the
  request still goes direct, with the field removed, and other direct
  providers always get the body without it. The same holds for a message-level
  `output_config` (beta `per-turn-control-*`) and `tool_addition` content
  blocks (beta `mid-conversation-tool-changes-*` or `inline-tools-*`): sent as
  they came to those two, with the beta, and served by OpenRouter otherwise. `count_tokens` is
  answered from Anthropic's own endpoint with the enclave's key and never
  bills. Any other `/v1/messages/*` subpath still goes to horse-power.
- `POST /v1/responses`, `POST /responses` (the OpenAI Responses API;
  `responses.mjs`), on the same relay as the Messages dialect: forwarded
  verbatim to OpenRouter's `/api/v1/responses`, usage read off
  `response.completed`. The stored-response routes (`GET /v1/responses/{id}`
  and friends) still go to horse-power, which answers 404.
- `POST /private/v1/chat/completions`, `POST /private/chat/completions`,
  `GET|POST /private/attestation`, `GET /private/.well-known/tinfoil-attestation`,
  `GET /private/.well-known/hpke-keys`
  (the Tinfoil private models, `tinfoil.mjs`)
- `POST /v1/audio/speech` (text-to-speech, `speech.mjs`): horse-power
  authorizes on the model, voice, language and a character count and prices
  the settle from the counts; the text goes only to the provider. Voxtral is
  sealed to Tinfoil's attested router and its PCM is levelled and encoded to
  MP3 in here; Deepgram and ElevenLabs are reached over their own tunnels.
  The other audio routes (`/v1/audio/transcriptions`, `/voices`, `/models`)
  still go to horse-power.
- `GET /health`, `GET /attestation`
- `POST /acme/csr`, `POST /acme/install` (404 unless this box is the renewal
  authority and the CI token matches)
- OPTIONS on any of those

If not, `passthrough.mjs` forwards it to horse-power over the settle tunnel,
unbuffered, and relays the answer, including `Upgrade` for the transcription
WebSocket. The check runs per request, not per connection, so a keep-alive
connection can carry a proxied `/v1/models` and then an in-enclave chat call
without the chat ever leaving the enclave.

"Verbatim" has a short list of exceptions, all on the request side: hop-by-hop
headers are dropped; `Host` is replaced; every inbound header that could claim
a client address (`x-forwarded-*`, `x-real-ip`, `x-client-ip`,
`cf-connecting-ip`, `true-client-ip`, `forwarded`, and any `x-ppq-client-ip*`)
is stripped and the enclave adds its own MAC'd pair; and `/hp/health` is
rewritten to horse-power's `/health` for a monitor that wants the backend's
answer through the same hostname. An `Upgrade` request on the api path goes to
horse-power whatever its path, enclave routes included, with one exception:
`/ws/transcribe` when `transcribe_in_enclave` is set
([below](#live-transcription-wstranscribe)). The proxy allows 512
requests in flight (503 beyond that), waits 240 s for a status line, and keeps
idle upstream sockets for 30 s.

This is a compatibility shim, not a privacy claim: those routes are served by
horse-power exactly as before and merely transit the enclave. It is enabled by
`passthrough_host` in the init blob, and even then only for connections that
arrived through the PROXY-protocol port with a client address in the header
(an addressless `UNKNOWN` or `LOCAL` header completes the handshake but is not
proxied). On the plain port, `enclave.ppq.ai`'s, unknown routes stay 404
whatever the blob says (an `Upgrade` there is dropped, and OPTIONS on any path
answers 204 with CORS headers): configuring a passthrough host never widens
what that hostname serves, and no proxied request leaves without a client
address horse-power can rate-limit and geo-block by.

## The fleet: how this scales without weakening the claim

Both public names are served by the build host plus an autoscaling group of
identical boxes (`scripts/fleet/`). Three things had to become shared for a
fleet to be possible at all, and each is shared *inside* the trust boundary:

1. **One measurement.** `PCR0` is a property of the image, not the machine. A
   fleet of boxes booted from one image publishes one hash, and the drift
   check visits every healthy box every six hours to confirm they all present
   it.
2. **One EHBP identity.** The HPKE key pair lives in the sealed store, a blob
   enveloped under a data key from the attestation-gated CMK, so the parent
   that stores and copies it holds ciphertext it cannot open. The enclave
   names that CMK on every unseal (`--key-id`, pinned in `acmeStore.mjs`), so
   a blob sealed under any other key is refused rather than adopted; what the
   parent must still be denied is the ability to *mint* a blob under the
   production key (see [Known gaps](#known-gaps--read-before-quoting-the-privacy-claim),
   item 8). Every box
   unseals the same identity at boot and `/health` reports
   `hpke_identity: store` when it did. A box that could not load a stored
   identity serves a fresh key and reports `rejected` rather than silently
   overwriting the shared one.
3. **One certificate.** The private key was generated in an enclave and is
   distributed only inside that same sealed blob. Renewal runs daily from CI
   with the key never leaving the enclave: the authority enclave produces a
   fresh key and CSR, CI proves control of the three names to Let's Encrypt
   over DNS-01, and hands the issued chain back to the enclave, which verifies
   it against pinned ISRG roots before installing it and re-sealing the store.
   The fleet is then rolled so every box boots from the new blob. Exactly one
   box, the build host, is the renewal authority; every other box is a
   consumer.

Inside each enclave a Node `cluster` can run several workers behind one port;
the primary alone owns the store, the identity, ACME and credential delivery,
so adding workers adds capacity without adding writers. The default is a
single worker (`enclave_workers` in the init blob); `/health` reports
`workers` and which `worker` answered.

Autoscaling policy, scaling alerts, the load balancers, and the Azure standby
that keeps `api.ppq.ai` answerable if the enclave path is ever backed out are
described in [OPERATIONS.md](OPERATIONS.md).

## Rotation: how a new image reaches production

Every change to the enclave is a new measurement, so shipping is a trust event
and is done by CI, in the open, in this order. Someone with write access to
this repository starts one run of **Enclave release** (`enclave-cutover.yml`);
the rest follows on its own, with no approval step:

| Step | What it does |
|---|---|
| `enclave-build.yml` | Reproducible build; emits `PCR.json` and a Sigstore attestation over it. Runs on every push to `main` that touches a measured path. Each such pull request carries a release note in `release-notes/pending/`, enforced by the Claude Code hook in `.claude/settings.json` and the `release-note` check ([format](release-notes/README.md)) |
| Enclave release: *plan* | No AWS. Picks the build of the newest measured commit on `main` (and refuses while it is still building or failed), validates the pending notes and shows the history entry the release will write. A dry run stops here |
| Enclave release: *pre-accept* | In the `production-enclave` environment (runs from `main` only), adds the incoming `PCR0` to `accepted_pcr0` **alongside** the current one and waits until clients are served that list, so a client that honours it keeps accepting the enclave through the swap. Withdrawn again if the run stops before the swap |
| Enclave release: *cutover* | Adds the new `PCR0` to the KMS allow-list, swaps the running enclave on the build host, delivers Bedrock credentials, verifies the measurement, prunes KMS to {running, previous}, smoke-tests, re-pins the web app's fallback, then dispatches the fleet refresh |
| `enclave-fleet-refresh.yml` | Refuses if the EIF on disk differs from the running enclave; otherwise bakes an AMI from the build host, points the launch template at it, rolls the autoscaling group |
| Fleet refresh: *publish* | Makes the new measurement `current`, prunes the outgoing one from `accepted_pcr0`, and turns the release notes into the `attestation/PUBLISHED_PCR.md` entry, deleting the notes it used |
| `enclave-drift.yml` | Every six hours: compares what is published against what every healthy box behind `enclave.ppq.ai` actually serves, from the outside, the way a client would; also reads the Azure standby's certificate for `api.ppq.ai`. Opens (and later closes) a canonical "Enclave drift detected" issue |

A stale entry in `accepted_pcr0` silently re-admits a retired image, so the
prune is part of the release, not housekeeping.

The record changes (pre-accept, withdraw, publish) are commits to `main` by
`github-actions[bot]` through `scripts/release-commit.sh`, made only inside a
release a maintainer started. Each passes the same `release-note` and record
checks a pull request gets, recorded on that commit, before it is pushed.

## Verifying the enclave

Step-by-step audit guides, written to be handed to an AI agent:
[VERIFY.md](VERIFY.md) for the web app and the API, and
[VERIFY-MOBILE.md](VERIFY-MOBILE.md) for the mobile app.

The privacy guarantee only holds if the client checks attestation *before*
sending a query. `GET /attestation?nonce=<hex>` returns an AWS-signed (Nitro
Security Module) COSE_Sign1 document that echoes the nonce and commits to
**both** key materials:

| Field | Contents | Who uses it |
|---|---|---|
| `user_data` | **SHA-256 of the TLS certificate's SPKI**, for the connection the request arrived on | clients that can read the peer certificate pin the connection they are on |
| `public_key` | the enclave's **HPKE (EHBP) public key** | browsers seal the request body to it |

The same values are repeated outside the document as `cert_spki_sha256`
(with `cert_spki_der`) and `hpke_public_key` for convenience; only the copies
*inside* the signed document are evidence. A nonce that is not even-length hex
of at most 128 characters is ignored, not rejected, so check that the document
echoes yours.

**Reference verifier** (Node, full chain). Against the public names:

```bash
cd client && npm install
node verify.mjs --host api.ppq.ai --port 443 \
  --expect-pcr0 <PCR0 from attestation/published-pcr.json> [--credit-id <ppq-credit-id>]
```

Without `--credit-id` it stops after the attestation checks and sends nothing,
so it can be run read-only. It also talks to a build host's `:8443` forwarder
directly (`--host <IP> --port 8443`; the SNI then defaults to the enclave's own
server name, override with `--servername`).

It (1) fetches the TLS certificate, (2) fetches the attestation over a
connection **pinned to that exact certificate** (DER-equal, checked after the
handshake and before any byte is sent; `client/pinned-tls.mjs` explains why
this is not a `ca:` option, which is what the verifier did until 2026-10-19 and
why it had rejected every genuine enclave since the Let's Encrypt certificate
became the default context in #196), (3) verifies the COSE signature, (4)
verifies the certificate chain up to the pinned **AWS Nitro root**
(`client/aws-nitro-root-g1.pem`), (5) checks validity windows, (6) checks the
nonce, (7) checks **PCR0 == the published measurement**, and (8) checks the
attestation is **bound to the TLS certificate**. Any failure aborts before a
single byte of the query is sent. From the repository root,
`node --test client/pinned-tls.test.mjs` exercises the pin against local
self-signed and CA-issued servers (silent server, truncated and oversized
responses included).

**Browser verifier:** `client/browser-verify.mjs` performs the same checks with
WebCrypto and returns the HPKE key; `client/nitro-secure-fetch.mjs` wraps it
into an encrypting `fetch`. The web app ships its own copy of these two files
(`utils/crypto/nitroVerify.mjs`, `nitroSecureFetch.mjs` in the PPQdotAI
repository), which is ahead of the copies here: it accepts up to two `PCR0`
values, which is how the `accepted_pcr0` rollover described under
[Rotation](#rotation-how-a-new-image-reaches-production) actually reaches
users. The reference clients in `client/` still pin a single `PCR0`; treat the
web app's copy as canonical until they are brought level.

**From the outside, the way CI does it every six hours:**

```bash
node scripts/check-live-attestation.mjs --host enclave.ppq.ai
```

**Provenance of the published number itself:** builds emit a Sigstore
attestation over the `PCR.json` they produce. Download it from the build run's
artifacts and run `gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`;
the measurement traces to a workflow run in this public repository rather than
to PayPerQ's word.

### What `/health` tells you

`GET /health` is unauthenticated and is what the load balancers poll. Fields
worth knowing when reading it:

| Field | Meaning |
|---|---|
| `key_sources` | per provider (`openrouter`, `fireworks`, `anthropic`, `vertex`, `tinfoil`, `venice`, `foundry`, `openai`, `deepgram`, `elevenlabs`, `abliteration`, `respan`): `kms` (attestation-gated), `init-plaintext`, `init-plaintext-after-kms-failure`, `kms-failed`, or `absent` |
| `acme_store` | the sealed store's boot round-trip: `ok`, `failed`, or `absent` |
| `acme_certificates` | the served certificate(s) and their `not_after` |
| `acme_renewal` | `mode` (`dns01-ci` or in-enclave `alpn`), whether this box is the renewal `authority`, and `ci_endpoint` (whether the CI endpoints are enabled) |
| `hpke_identity` | `store` (shared fleet identity), `generated` (no store configured), `rejected` (a stored identity failed to load; this box is on a fresh key and the store was left untouched) |
| `hpke_public_key` | must be identical on every box; the drift check enforces it |
| `workers` / `worker` / `pid` | cluster size and which worker answered |
| `proxy_protocol` | `true` when this enclave also listens on the PROXY-protocol port for the api path (a config fact, identical on every worker) |
| `passthrough` | whether the transparent proxy is armed |
| `tinfoil` | `configured`, `verified`, `verified_at`, `measurement`, `last_error` for the Tinfoil attestation; never the key |
| `reasoning_titles` | per worker: Claude reasoning paragraphs titled by the model (`model`) and by their own opening words (`fallback`); see [Claude reasoning titles](#claude-reasoning-titles-a-second-model-reads-claudes-reasoning) |
| `counters` | per-worker request counters since this worker started: `requests`, `by_outcome` (exactly one per finished request; see [Observability](#observability-what-leaves-the-enclave-about-a-request)), `error_reports`, `by_provider`, `ehbp`, `streaming`, `open_streams`, `settle.queued` / `settle.permanent_failures`. Enum keys and integers only; sum across workers for a box |

## Attested routing receipts: checking where your request went

Attestation proves the enclave runs published code. It does **not** prove your
request went where you asked, because the enclave does not choose the upstream:
horse-power does, at `/enclave/authorize`, and horse-power is an ordinary web
app with no measurement attached. Provider or model substitution decided there
would otherwise be invisible.

Every chat response therefore carries a **routing receipt**, signed with a key
the attestation document commits to, on all three dialects:
`/v1/chat/completions`, `/v1/messages` and `/v1/responses`. A streamed response carries it as an SSE
comment ahead of its first data frame (a `: PPQ.AI PROCESSING` keep-alive
comment may precede it):

```
: ppq-routing-receipt {"v":3,"request_id":"3f9c…","request_id_source":"client",
    "issued_at":"2026-09-29T16:18:52.505Z",
    "requested_model":"anthropic/claude-sonnet-5",
    "resolved_model":"anthropic/claude-sonnet-5",
    "upstream":"api.anthropic.com","upstream_model":"claude-sonnet-5",
    "served_model":"claude-sonnet-5-20260101",
    "route":"direct","provider":"anthropic","upstream_status":200,"served_status":200,
    "skipped":[],"failed":[],"upstream_selects_provider":false}
: ppq-routing-receipt-sig {"alg":"ECDSA-SHA256","over":"receipt_json_utf8","sig":"…"}
```

A response that is not a stream carries the same two values as response
headers, `Ppq-Routing-Receipt` (the base64 of the JSON the signature is over)
and `Ppq-Routing-Receipt-Sig`, and both are listed in
`Access-Control-Expose-Headers` so a browser can read them. For a pass-through
its `served_model` is `null`, because the headers leave before the answer
arrives; for a non-streaming TRANSLATED answer (an OpenAI or Bedrock
candidate on `/v1/chat/completions`, a translated candidate on `/v1/messages`) the
headers wait for the body and carry the upstream's echo. `upstream_status` is
always what the upstream answered with;
`served_status` is what the client got, and the two differ only when the
enclave judged a 200 not to be an answer (a failed, non-JSON or over-cap
translated body is served as a 502).

**To tie a receipt to your request, send an `x-request-id` nobody else knows**
and require it back as `request_id` with `request_id_source: "client"`. The
receipt accepts any printable-ASCII id of up to 128 characters. If you send
none, the enclave mints one (`"enclave"`), which tells receipts apart but
proves nothing to a caller who never saw it elsewhere. If you send one that
fails the shape, the receipt carries `request_id: null` and no source; it does
not fall back to a minted id. Version 1 receipts named no request at all, so
two requests for the same model produced identical bytes and a signature taken
from one verified for the other; `verify-receipt.mjs` rejects them.

`requested_model` is the model string you sent, verbatim; `resolved_model` is
what horse-power resolved it to (an alias expanded, a `:online` suffix peeled,
the router's pick), which is what upstream selection then ran on;
`upstream_model` is what the enclave sent; `served_model` is what the
upstream's answer said served it, which is the upstream's claim. It is
validated against `^[a-zA-Z0-9._:/@~-]{1,96}$` and is `null` otherwise.
Compare `requested_model` to what you sent to tie the receipt to your request,
and `resolved_model` to it to see every rewrite horse-power made; the receipt
records a substitution, it does not judge one. (Version 2 receipts carried
horse-power's id in `requested_model`, so that comparison failed on every
alias; `verify-receipt.mjs` skips it for v2.)
`upstream_selects_provider` is `true` only on the OpenRouter route.

`alg` follows the key type of the attested SPKI: `ECDSA-SHA256` (DER-encoded
ECDSA over SHA-256) for a P-256 key, which is every key the enclave holds, or
`RSA-PSS-SHA256` (salt length = digest length) for an RSA one. A verifier
chooses its parameters from the SPKI, not from the label, and checks that the
two agree. If the enclave does not hold the key for the certificate a
connection was served on, the streamed receipt is sent **unsigned** and the
JSON headers are omitted; a verifier must treat "no signature" as a failure,
not as absence of evidence.

Every SSE parser and the OpenAI SDKs ignore comment lines, so it is invisible
to clients that do not look for it.

### Check one yourself

```bash
node client/verify-receipt.mjs --key sk-... --pcr0 <the measurement you pinned>
```

`--api messages` or `--api responses` sends the request on that dialect
instead (default host `api.ppq.ai`).

It walks the whole chain rather than asserting any of it: fetch `/attestation`,
hash the certificate SPKI it was served, require that hash to appear **inside**
the NSM-signed document, then verify the receipt signature against that key.
The third step is the load-bearing one; without it a host could hand you any
key and sign anything with it. It also requires `request_id` to equal the id it
sent, `issued_at` to be within ten minutes of its own clock, and `v` to be 2 or
later; on a v3 receipt it also requires `requested_model` to equal the model
string it sent (or the one given with `--model` alongside `--sse`), and it flips the `upstream` field to show the signature breaking, so the
property is demonstrated rather than claimed. Other flags: `--host`, `--model`,
`--credit-id`, `--connect <ip>`, `--no-stream`, `--request-id`,
`--published <file>` (defaults to `attestation/published-pcr.json`), and
`--sse <file>` to verify a capture offline.

### What a receipt does not tell you

- **Not that the enclave runs the code we published.** That is the PCR0 pin, a
  separate check against `attestation/published-pcr.json`.
- **On an OpenRouter route, the guarantee stops at OpenRouter's door.**
  OpenRouter picks the underlying provider itself. The receipt states this in
  `upstream_selects_provider`; a reader who ignores that field will conclude
  more than the receipt claims.
- **Nothing about what the provider then did with your data.** Only where the
  request went.
- **Nothing about the content of the answer.** The receipt names the request,
  not the bytes that answered it.
- **Some responses carry no receipt:** `/v1/decisions`,
  `/v1/messages/count_tokens`, the
  pass-through to horse-power, and the client-sealed Tinfoil relay
  (`/private/v1/chat/completions`), where the enclave cannot see what it is
  relaying.

Prevention, as opposed to evidence, is the family binding in
`enclave/src/upstreamBinding.mjs`: a coarse map measured into PCR0 under which
`anthropic/*` may only reach `api.anthropic.com`, `gateway.respan.ai` (only
under a wire id that names Anthropic as the upstream, so the gateway cannot
choose another), `api.venice.ai` (only as provider `venice-claude`, under a
`claude-*` wire id) or `aiplatform.googleapis.com` (only as provider
`vertex-claude`, on the path of the `claude-*` wire id the candidate names,
at the global location), `openai/*` only the three
Bedrock endpoints, `api.openai.com` and `ppq-foundry.services.ai.azure.com`
(Azure OpenAI), `google/*` only `aiplatform.googleapis.com` (as provider
`vertex`), `venice/*`
only `api.venice.ai`, `abliteration/*` only `api.abliteration.ai` and
`private/*` only `inference.tinfoil.sh`, with one exception judged first and
by exact id, never by prefix: the four Abliteration AI models Venice also hosts,
`abliteration/abliterated-model-large-flash`,
`abliteration/abliterated-model-large-flash-v2`,
`abliteration/abliterated-model-large-v2` and `abliteration/arlen-1`, may reach
`api.abliteration.ai` (their source) or `api.venice.ai` (their fallback). The
same holds for the ids they were first published under,
`venice/abliteration-abliterated-model-large-*` and `venice/arlen-1`,
which horse-power still accepts as aliases, with
`openrouter.ai` permitted for every family as the terminal fallback. The
enclave skips a candidate that violates it (recorded in the receipt's
`skipped` list as `upstream_not_bound_to_family`), so horse-power keeps
choosing among permitted upstreams and loses the ability to choose an
impermissible one. Families not in the map are unconstrained among the hosts
the enclave can reach at all. The check judges both the model string the
client sent and the id horse-power resolved it to, and refuses if either
refuses: horse-power writes `resolved_model` in the same answer as the
candidate list, so a check on the resolved id alone would constrain nothing
it wanted to do. A leading `~` (OpenRouter's alias prefix) is stripped before
the namespace is matched.

Two families never take that terminal fallback. No `venice/*` or
`abliteration/*` id exists on OpenRouter, so when every upstream that may
serve the model (one for most ids; Abliteration AI then Venice for the two
models above) is skipped or fails, the enclave
answers itself (`enclave/src/directOnly.mjs`) instead of forwarding an id
OpenRouter would call invalid: a 400 that names what the request asked for
that the model cannot do, a 429 or 503 when the upstream is rate limited or
unreachable, a 404 when horse-power offered no candidate for it. Nothing is
sent to OpenRouter and nothing is settled. A request refused before any
attempt is sent nowhere; one whose direct attempt failed may have reached
that family's provider. Abliteration AI applies its own platform safety
filter and answers a match with a 403, the same status a permission problem
on our key would have. For that provider alone the enclave reads the failed
response's error envelope (`enclave/src/directFailureBody.mjs`: bounded in
size and time, only `error.code` and `error.type`, compared against
literals, nothing logged or kept) and answers a 400 naming the safety policy
when the envelope says so, and a 503 otherwise. Content that filter refused
is not sent on to Venice for those two models: the remaining candidates are
skipped and the refusal is the answer.

horse-power can declare the same thing for a model no namespace names, by
answering `/enclave/authorize` with `direct_only: { provider }` beside the
candidate list (horse-power #1220). The case is a serving *tier* that exists
only as a direct router — `deepseek-v4.1-flash-1017-ultrafast` is Fireworks'
ultra-fast router for a model OpenRouter also serves at the standard tier —
so there the terminal would not even error: it would serve the standard tier
at the standard rate under the premium name. The enclave takes the
declaration on top of its own namespace list (the list is a floor a
declaration cannot lower), ignores one that is malformed or names
`openrouter`, and refuses at the terminal exactly as for `venice/*`, naming
the id the caller sent rather than the slug horse-power resolved it to. The
declaration is exclusive: a direct candidate under any other provider is
skipped (`not_the_direct_only_provider`), never sent. The Messages and
Responses relays apply the same two rules to their own candidate loop and
terminal, answering in the dialect's error shape. horse-power, for its part,
refuses a declared twin at `/enclave/authorize` until the calling enclave is
confirmed to honour the field, so an older build is never asked to serve one.

## Observability: what leaves the enclave about a request

A private request leaves horse-power one billing row, and a **trace** rides
that row (and any error report) so support can look up what happened to a
request by credit id without anyone reading it. Everything in it is either a
number, a boolean, or a string drawn from a fixed vocabulary or checked against
a shape (`trace.mjs`, `sanitizeTrace`):

- **Timings and sizes:** `t_authorize_ms`, `t_upstream_connect_ms`,
  `t_first_token_ms`, `t_total_ms`, `bytes_out` (plaintext bytes written to the
  client, before any EHBP framing, so it means the same for sealed and
  unsealed responses). Every `t_*_ms` is integer milliseconds since the request
  arrived, measured on a monotonic clock (`performance.now()`), so a wall-clock
  step cannot distort an interval. `t_first_token_ms` is the first byte written
  to the client, not the first generated token.
- **Generation marks:** `t_upstream_sent_ms` (immediately before the first
  upstream request actually issued — candidates skipped before sending do not
  set it, and a later candidate or retry does not move it),
  `t_first_content_ms` (the first upstream frame carrying generated text,
  reasoning, or — for a reply that opens with one — a tool-call announcement,
  detected on the upstream's own frames before any rewrite; keep-alive
  comments, role-only and empty deltas do not count) and `first_token_kind`
  (`content` — answer text —, `reasoning`, or `tool_call`; a tool call counts
  only when no text or reasoning came first, matching how the backend
  measures the same interval). Their difference is the same time-to-first-token interval a
  proxy measuring the same request takes. Always present; `null` when the mark
  was not reached (nothing went upstream, no generated text, a non-streamed
  body).
- **Envelope facts:** `streaming` (the caller asked for a stream), `ehbp` (the
  body arrived HPKE-sealed), `max_tokens_cap_applied` and the cap.
- **The route** (`route`): `chosen` (one of `openrouter`, `fireworks`,
  `bedrock`, `anthropic`, `vertex`, `foundry`, `openai`, `azure`; a Tinfoil or Venice route is currently
  dropped from this field, see [Known gaps](#known-gaps--read-before-quoting-the-privacy-claim)),
  `upstream_host` (the hostname the enclave's TLS validated), `api_style`, and
  the candidates it `skipped` or that `failed` ahead of it, at most 8 of each,
  reasons drawn from the eligibility enum, statuses as integers, and each
  failure classed `connect_error` / `http_5xx` / `http_4xx` / `http_other`.
  A terminal OpenRouter answer of 429 or 503 is retried once (after the
  upstream's `Retry-After` when it is 2 s or less, else 500 ms; passed through
  at once when it asks for longer), so `failed` can name `openrouter` beside
  a `chosen` of `openrouter`: the first attempt, then the served one.
  One upstream error is not passed through as it came: a provider refusing
  PayPerQ's own account (HTTP 402, or a 4xx whose body names billing) is
  answered as `503` with code `provider_account_error`, because a 402 from
  this API means the caller's own balance. The trace and the settle still
  carry the upstream's real status, and the error report carries
  `reason: PROVIDER_ACCOUNT`.
- **What an upstream's 4xx was about** (`upstreamErrorReason.mjs`): when an
  upstream answers 4xx (other than 401 and 429), three machine fields of its
  error envelope are read: the provider's own error `code` and `type`
  (`unsupported_parameter`, `invalid_request_error`), kept only when the whole
  value is identifier-shaped (letters, digits, `_ . -`, at most 64 characters,
  no spaces), and the request field it named (`param`), rebuilt from a closed
  list of request-field names: indexes are dropped, and the path is cut at
  the first name that is not on the list and below any member whose members
  the caller names (a schema's `properties`, `metadata`, `logit_bias`, a tool
  call's `arguments`), because a path can run into names the caller chose
  (`tools[0].function.parameters.properties.ssn` leaves as
  `tools.function.parameters.properties._other`). They ride each `failed`
  candidate in the trace and the error report (`upstream_code`,
  `upstream_type`, `upstream_param`). The envelope's `message` can quote the
  request, so it is never copied, logged or forwarded. It is tested against a
  fixed list of wordings (Anthropic answers every request error with the same
  `type` and says what was wrong only in prose), and the NAME of the first
  that matches is kept: `category`, from a closed set (`thinking_signature`,
  `tool_use_unanswered`, `prompt_too_long`, …; `ERROR_CATEGORIES`), sent as
  `upstream_category` in the report. The request path in front of the message
  (`messages.1.content.0: …`) is split off and rebuilt as a `param` by the
  rule above; each wording is matched only at the start of what remains, so
  text quoted from the request cannot choose the name. What PayPerQ learns is
  which kind of error a provider raised and about which field of the request,
  not any value in it. From the failed response's *headers*
  (`upstreamFailureHeaders.mjs`) a `failed` candidate also carries the
  provider's own id for the request (`request_id`, an opaque token of 8 to 96
  characters) and, on a 429, the wait it asked for (`retry_after`, whole
  seconds up to a day) and which of its rate limits was spent (`limit`:
  `requests`, `input_tokens`, `output_tokens` or `tokens`). Tinfoil's stay
  status-only.
  The limit of the `param` rule: every word of it comes from the fixed list,
  but a name the caller chose could still appear if it is itself one of the
  listed field names and sits somewhere the enclave does not know to be
  caller-named. Tinfoil (`private/*`) is excluded: its errors are reported by
  status only.
- **How the stream ended:** `clean`, `upstream_error`, `client_abort` or
  `cap_hit`.
- **Two header-derived scalars, both bounded:** `client_request_id`, the
  caller's `x-request-id` only if it matches `^[A-Za-z0-9._-]{1,64}$` (dropped
  otherwise, because it is caller-controlled text; note this is stricter than
  the receipt's rule, so an id can be signed in the receipt yet absent from the
  trace), and `user_agent`, the first 200 characters of the `User-Agent` only
  if they are printable ASCII.
- **`client_ip`**, only when a listener attached one to the socket
  (`req.socket.clientIp`, set by the PROXY-protocol listener on the api path;
  absent on the 443 path). Never taken from a header the caller could set.
- **Which enclave** (`enclave`): the image `version`, the cluster `worker`, and
  the parent's EC2 instance id (`box`).
- **The request's routing shape** (`request_shape`, `describeRequestShape`):
  what decides where a request is routed, never what it says. The top-level
  field *names* of the body (at most 40, each matching
  `^[A-Za-z_][A-Za-z0-9_.-]{0,47}$`; others are only counted, in
  `fields_dropped`), the model id the caller sent (horse-power already
  receives it at authorization), the number of messages and tools, whether any
  message carries an image, how many content blocks of each *type* the
  messages hold (`blocks`: counts under a closed list of type names such as
  `text`, `tool_use`, `document`, `server_tool_use`, with any other type
  counted as `_other`, blocks inside a tool result under `tool_result_*`, and
  how many image blocks are not a base64 jpeg/png/webp of at most 5 MB), the
  names in the caller's `anthropic-beta` header (`betas`, at most 24, each
  matching `^[a-z0-9][a-z0-9-]{0,63}# ppq-enclave-proxy

A confidential-computing proxy for PayPerQ chat. It runs inside an **AWS Nitro
Enclave** so that **PayPerQ cannot observe the content** of user queries or
model responses. Every chat completion PayPerQ serves, whether from the web
app (`enclave.ppq.ai`) or the public API (`api.ppq.ai`), terminates its TLS
*inside* the enclave; the enclave calls the model provider, and PayPerQ's
backend (horse-power) is never on the byte path. It receives only **billing
metadata**: token counts, cost, credit id, and a content-free trace. There is
one disclosed exception, for models whose lab requires abuse screening: a set
of numeric **moderation scores** per request
(see [Lab moderation](#lab-moderation-the-one-thing-derived-from-content)).

This repository is **public and its builds are reproducible on purpose**: the
privacy claim only holds if anyone can rebuild this exact source, reproduce the
enclave measurement (`PCR0`), and verify that the running enclaves match. See
[Reproducible builds](#reproducible-builds) and [REPRODUCE.md](REPRODUCE.md).

Current published measurement: [`attestation/published-pcr.json`](attestation/published-pcr.json)
(history in [`attestation/PUBLISHED_PCR.md`](attestation/PUBLISHED_PCR.md)).
How the boxes are run is in [OPERATIONS.md](OPERATIONS.md); this file is the
claim and how to check it.

## If you only read one section: verify it

Four checks, from cheapest to most complete. Each one is something PayPerQ
cannot fake for you.

1. **The certificate you were served is the one the enclave attests to.**
   Nothing on the parent can read the stream if this holds.
   ```bash
   # the SPKI hash of the certificate you were actually served
   echo | openssl s_client -connect enclave.ppq.ai:443 -servername enclave.ppq.ai 2>/dev/null \
     | openssl x509 -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256
   # the value the NSM-signed attestation document commits to; these MUST match
   curl -s "https://enclave.ppq.ai/attestation?nonce=$(openssl rand -hex 16)" | jq -r .cert_spki_sha256
   ```
   Repeat with `api.ppq.ai` in both places for the API path.
2. **The enclave runs the published code.** Verify the attestation document's
   signature chain to the AWS Nitro root and its `PCR0` against
   `attestation/published-pcr.json`:
   ```bash
   node scripts/check-live-attestation.mjs --host enclave.ppq.ai
   ```
3. **Your request went where you paid for it to go.** Send one and verify its
   signed routing receipt against the same attestation:
   ```bash
   node client/verify-receipt.mjs --key sk-... --pcr0 <the measurement you pinned>
   ```
4. **The published number came from this source.** Rebuild it
   ([REPRODUCE.md](REPRODUCE.md)), or check the Sigstore attestation on the
   build that produced it:
   `gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`.

The rest of this document explains what each check proves and, just as
important, what it does not.

## Threat model

**What this protects.** PayPerQ, meaning the parent EC2 instances, their
operators, the backend, databases and logs, cannot read the **content** of a
request or a response. The client's TLS session ends inside the enclave, with a
browser-trusted Let's Encrypt certificate whose private key was generated in an
enclave and has never existed outside one. The parent forwards encrypted bytes
and holds no key that could open them.

**What PayPerQ still sees.** Metadata, and no claim of unlinkability is made:

- The enclave settles every request to horse-power with the credit id, model,
  token counts and cost, plus a content-free routing trace: timings, the route
  taken, and the request's *shape* (field names, message and tool counts,
  routing preferences; see
  [Observability](#observability-what-leaves-the-enclave-about-a-request)).
  PayPerQ can therefore tie an account to a timestamp, a model, a response
  size and the client's request settings. It cannot read the text.
- For a model from a lab that is screened for abuse (today: OpenAI's and
  Google's models), PayPerQ also receives **moderation scores**: numbers
  between 0 and 1 for a fixed list of harm categories. OpenAI's moderation
  endpoint produces them from the parts of the request the enclave sends it,
  **including for requests bound for Google's models**, which OpenAI would
  not otherwise see; the
  enclave keeps the highest score per category and reports that. This is
  derived from content. It is not the content, and it is the only such
  value; see
  [Lab moderation](#lab-moderation-the-one-thing-derived-from-content).
- The parent instance sees the TLS server name (SNI is cleartext in every TLS
  handshake), connection timing and byte counts. On the `api.ppq.ai` path it
  also sees the client's IP address, which it passes to the enclave and on to
  horse-power (see [The api path](#the-api-path-proxy-protocol)). On the
  `enclave.ppq.ai` path the parent logs the load balancer's private address,
  but the load balancer itself, being AWS infrastructure PayPerQ operates,
  sees the client IP. Do not read "the parent is blind" as "PayPerQ cannot
  learn your IP".

**What this does NOT protect.** The upstream model provider (OpenRouter,
Anthropic, Respan, Fireworks, Fireworks on Microsoft Foundry, Venice,
Abliteration AI, Google Vertex, AWS Bedrock, OpenAI, Azure OpenAI) receives
plaintext;
it must, to run inference. The guarantee is *"PayPerQ is blind,"* not
end-to-end secrecy from every party. The exception is the `private/*` models,
which run inside Tinfoil's confidential VMs: for those the provider is blind
too. See [Tinfoil private models](#tinfoil-private-models-private-the-relay-and-the-seal-on-your-behalf).

**What this covers.** Chat completions, the structured-decision endpoint and
text-to-speech (`/v1/audio/speech`, so the text a user has read aloud is as
private as the chat it came from; Voxtral is sealed to Tinfoil's router, so for
it the speech provider is blind too). Every other PayPerQ route that reaches
the enclave on `api.ppq.ai` (image and video generation, batch transcription,
balance, data endpoints) is
[passed through](#routes-the-enclave-does-not-serve-the-transparent-proxy) to
horse-power verbatim; those requests transit the enclave but carry no privacy
claim. Live speech-to-text (`/ws/transcribe`) is
[served in the enclave](#live-transcription-wstranscribe) when the box is
switched to it, and proxied like the rest when it is not.

**The guarantee is only meaningful if the client verifies attestation** and
pins the published `PCR0` before sending anything. A client that skips
verification is trusting PayPerQ's word, which is exactly what this design
exists to make unnecessary. See [Verifying the enclave](#verifying-the-enclave).

## Architecture

```
client                    AWS edge + EC2 parent (untrusted)                     ENCLAVE (attested)
  │                                                                          ┌──────────────────────────┐
  │  TLS ──▶ NLB (TCP passthrough) ──▶ nginx :443 ──▶ socat :8443 ──vsock──▶│ terminates the client's  │
  │          enclave.ppq.ai            SNI preread     raw bytes             │ TLS (Let's Encrypt key   │
  │          no TLS termination        no key, no      no key                │ generated in-enclave)    │
  │                                    termination                           │ opens the EHBP seal if   │
  │  TLS ──▶ NLB (client IP kept) ──▶ nginx :8445 ──▶ socat :8445 ──vsock──▶│   present                │
  │          api.ppq.ai                PROXY v1 line   raw bytes             │ eligibility + routing    │
  │                                                                          │ provider keys via        │
  │                                                                          │   attestation-gated KMS  │
  │                                                                          │ calls the upstream ──────┼──▶ provider
  │                                                                          │ extracts usage/cost      │
  │                                                                          │ signs a routing receipt  │
  │                                                                          │ POST /enclave/settle ────┼──▶ horse-power
  │                                                                          └──────────────────────────┘    (metadata only)
```

**Nothing on the parent can read the stream.** Both load balancers are Network
Load Balancers with plain TCP listeners; nginx runs `ssl_preread` and forwards
by server name without terminating; socat bridges TCP to the enclave's vsock.
None of them holds a private key for any of the public names. The certificate
the client is served is the one the NSM-signed attestation commits to, and
`scripts/check-live-attestation.mjs`, run every six hours from CI against every
box, is designed to catch precisely a mismatch.

### The hostnames

| Hostname | What it is | Who uses it |
|---|---|---|
| `api.ppq.ai` | The api NLB in front of every enclave box, port 8445 with PROXY protocol. About 95% of new connections | API clients, SDKs, the npm proxy |
| `enclave.ppq.ai` | The NLB in front of every enclave box, port 8443 | The web app |
| `enclave-direct.ppq.ai` | The build host's own Elastic IP, no load balancer | Certificate renewal from CI, the reference verifier, operators |
| `enclave-dev.ppq.ai` | A separate dev enclave with no production secrets ([DEV-ENCLAVE.md](DEV-ENCLAVE.md)) | Testing measured-code changes |

All three production names are on one certificate and all three terminate
inside the enclave. The difference is only *which box* you reach: the direct
name always lands on the build host, which is the single renewal authority;
the public names land on whichever box the load balancer picks. Every box
presents the same `PCR0`, the same HPKE key and the same certificate, so a
client never needs to know or care which one answered.

### The api path (PROXY protocol)

`api.ppq.ai` needs the client's address, because horse-power rate-limits,
geo-blocks and logs by it, and nothing on the path can put it in an HTTP
header, because nothing on the path sees HTTP. The one mechanism that works
*below* TLS is [PROXY protocol](https://www.haproxy.org/download/2.9/doc/proxy-protocol.txt):
nginx, the last hop that knows the address, prepends a small text line to the
connection, and the enclave reads it before it starts the handshake
(`proxyListener.mjs`, which parses v1 and v2). The address is recorded as
`req.socket.clientIp`, taken from that header alone and never from
`x-forwarded-for` or any header a client can send. From there the request is
handled identically to the `enclave.ppq.ai` path; the differences are that the
trace's `client_ip` is present and that the authorize call and every proxied
route carry an `x-ppq-client-ip` pair, MAC'd with the settle secret over the
address and the current Unix minute, so nothing between the enclave and
horse-power can substitute another address.

The client address is asserted by the host, exactly like the load balancer's
own view of the peer. Its integrity rests on the host; it is not part of the
privacy claim, and the [threat model](#threat-model) already states that the
parent sees IPs and metadata. How the arm is installed, which of the box's
legitimate services can write the header (root and nginx's workers, through
the `root:nginx` unix socket) and why the vsock hop behind it is not an
authentication boundary ([Known gap 10](#known-gaps--read-before-quoting-the-privacy-claim)),
and why the two paths are two ports rather than a flag are in
[OPERATIONS.md](OPERATIONS.md#the-api-arm-8445-proxy-protocol).

### EHBP: why a second layer still exists

Requests may additionally carry an HPKE-sealed body (EHBP, header
`Ehbp-Encapsulated-Key`), sealed to the enclave's HPKE public key. With TLS
already ending in the enclave this looks redundant; it is not, for one class of
client: **browser JavaScript cannot read its own TLS peer certificate**, so a
page can verify an attestation perfectly and still have nothing to compare its
connection against. A malicious host could terminate the browser's TLS and
proxy the attestation through. EHBP closes that: the browser verifies the
attestation, takes the HPKE key *from inside the signed document*, and seals to
it. The web app does this.

SDK and CLI clients that *can* inspect the certificate get the same property
from attested TLS alone. Both paths remain, and `/attestation` commits to both
keys (see the table under [Verifying the enclave](#verifying-the-enclave)).

### Outbound, keys, billing

- **Outbound:** the enclave reaches every upstream, KMS, Let's Encrypt and
  horse-power through host-side `vsock-proxy` hops. TLS to each is validated
  inside the enclave against the real hostname; the proxy forwards bytes and
  can only choose *whether* a connection happens, never read it. The allow-list
  is written by `scripts/run-host.sh`: `openrouter.ai`, `api.fireworks.ai`,
  `api.anthropic.com`, `gateway.respan.ai` (Respan's gateway to Anthropic's
  Messages API), `api.venice.ai`, `api.abliteration.ai`,
  `ppq-foundry.services.ai.azure.com`
  (Fireworks on Microsoft Foundry, and Azure OpenAI deployments on the same
  resource), `api.openai.com` (OpenAI first-party, the
  Responses API), `aiplatform.googleapis.com`,
  `oauth2.googleapis.com`, `bedrock-mantle.{us-east-1,us-east-2,us-west-2}.api.aws`,
  `inference.tinfoil.sh`, `atc.tinfoil.sh`, `api.deepgram.com` and
  `api.elevenlabs.io` (text-to-speech, #397), the settle host, Let's Encrypt
  (production and staging) and KMS. Nothing else is reachable from inside.
- **Key custody:** provider API keys are KMS-encrypted and `kms:Decrypt` is
  gated on `kms:RecipientAttestation:PCR0`, so KMS releases them **only** to an
  enclave whose measurement is on the published allow-list. Operators cannot
  extract them. `boot.sh` falls back to a plaintext key from the init channel
  when the ciphertext or the tool is absent, or when the decrypt fails;
  `/health` reports which happened per provider under `key_sources` (see
  [Known gaps](#known-gaps--read-before-quoting-the-privacy-claim)).
- **Billing:** the enclave never writes to a database. It reports token counts
  and cost to horse-power `POST /enclave/settle`, which applies the margin and
  debits credits. The call is idempotent by a `settle_id` the enclave mints per
  request; the client's `x-request-id` is carried alongside for correlation
  but is deliberately **not** the idempotency key, because a client that
  reused one would have every request after the first served and never
  billed. The same `settle_id` is announced in the `POST /enclave/authorize`
  payload, so the balance hold horse-power takes at authorize (its expected
  cost, reserved against the account until this request settles — horse-power
  #1046) is keyed on an id the enclave chose and released by exactly this
  request's settle or terminal error report. The authorize payload itself is
  the model, the requested `max_tokens` and `n`, the `settle_id`, the
  `pii_redaction` flag, the input measure (byte and token counts, media
  sizes) and the `reasoning_effort` the body named (one of six words, so
  horse-power can size the output floor it refuses always-on thinking models
  below — #404 / horse-power #1198). Nothing in the call is content; the full
  field list is under
  [Observability](#observability-what-leaves-the-enclave-about-a-request).

## Routes the enclave does not serve: the transparent proxy

On `api.ppq.ai`, which carries more than chat, the request router runs a thin
check first: is this `method + path` one the enclave serves itself?

- `POST /chat/completions`, `POST /v1/chat/completions`
- `POST /v1/decisions`, `POST /decisions`, `POST /v1/systemone`
  (structured-decision models, `decisions.mjs`)
- `POST /v1/messages`, `POST /v1/messages/count_tokens` (the Anthropic
  Messages dialect, what Claude Code speaks; `messages.mjs`). A direct
  candidate horse-power offers is tried first — Anthropic first-party
  (`api.anthropic.com/v1/messages`, the body as is, but for `safeguards` below), Fireworks
  (`/inference/v1/messages`), OpenAI and Azure OpenAI (translated to the
  Responses API) —
  and the rest is forwarded verbatim to OpenRouter's `/api/v1/messages`; the
  frames come back untouched (the wire model id rewritten to the public
  slug) and only the usage is read, for the settle. Anthropic's
  `safeguards` field goes direct only to Anthropic, to Respan's gateway to
  it or to Vertex AI's Anthropic endpoint, and only with its
  `dangerous-tool-use-*` beta; without the beta the
  request still goes direct, with the field removed, and other direct
  providers always get the body without it. The same holds for a message-level
  `output_config` (beta `per-turn-control-*`) and `tool_addition` content
  blocks (beta `mid-conversation-tool-changes-*` or `inline-tools-*`): sent as
  they came to those two, with the beta, and served by OpenRouter otherwise. `count_tokens` is
  answered from Anthropic's own endpoint with the enclave's key and never
  bills. Any other `/v1/messages/*` subpath still goes to horse-power.
- `POST /v1/responses`, `POST /responses` (the OpenAI Responses API;
  `responses.mjs`), on the same relay as the Messages dialect: forwarded
  verbatim to OpenRouter's `/api/v1/responses`, usage read off
  `response.completed`. The stored-response routes (`GET /v1/responses/{id}`
  and friends) still go to horse-power, which answers 404.
- `POST /private/v1/chat/completions`, `POST /private/chat/completions`,
  `GET|POST /private/attestation`, `GET /private/.well-known/tinfoil-attestation`,
  `GET /private/.well-known/hpke-keys`
  (the Tinfoil private models, `tinfoil.mjs`)
- `POST /v1/audio/speech` (text-to-speech, `speech.mjs`): horse-power
  authorizes on the model, voice, language and a character count and prices
  the settle from the counts; the text goes only to the provider. Voxtral is
  sealed to Tinfoil's attested router and its PCM is levelled and encoded to
  MP3 in here; Deepgram and ElevenLabs are reached over their own tunnels.
  The other audio routes (`/v1/audio/transcriptions`, `/voices`, `/models`)
  still go to horse-power.
- `GET /health`, `GET /attestation`
- `POST /acme/csr`, `POST /acme/install` (404 unless this box is the renewal
  authority and the CI token matches)
- OPTIONS on any of those

If not, `passthrough.mjs` forwards it to horse-power over the settle tunnel,
unbuffered, and relays the answer, including `Upgrade` for the transcription
WebSocket. The check runs per request, not per connection, so a keep-alive
connection can carry a proxied `/v1/models` and then an in-enclave chat call
without the chat ever leaving the enclave.

"Verbatim" has a short list of exceptions, all on the request side: hop-by-hop
headers are dropped; `Host` is replaced; every inbound header that could claim
a client address (`x-forwarded-*`, `x-real-ip`, `x-client-ip`,
`cf-connecting-ip`, `true-client-ip`, `forwarded`, and any `x-ppq-client-ip*`)
is stripped and the enclave adds its own MAC'd pair; and `/hp/health` is
rewritten to horse-power's `/health` for a monitor that wants the backend's
answer through the same hostname. An `Upgrade` request on the api path goes to
horse-power whatever its path, enclave routes included, with one exception:
`/ws/transcribe` when `transcribe_in_enclave` is set
([below](#live-transcription-wstranscribe)). The proxy allows 512
requests in flight (503 beyond that), waits 240 s for a status line, and keeps
idle upstream sockets for 30 s.

This is a compatibility shim, not a privacy claim: those routes are served by
horse-power exactly as before and merely transit the enclave. It is enabled by
`passthrough_host` in the init blob, and even then only for connections that
arrived through the PROXY-protocol port with a client address in the header
(an addressless `UNKNOWN` or `LOCAL` header completes the handshake but is not
proxied). On the plain port, `enclave.ppq.ai`'s, unknown routes stay 404
whatever the blob says (an `Upgrade` there is dropped, and OPTIONS on any path
answers 204 with CORS headers): configuring a passthrough host never widens
what that hostname serves, and no proxied request leaves without a client
address horse-power can rate-limit and geo-block by.

## The fleet: how this scales without weakening the claim

Both public names are served by the build host plus an autoscaling group of
identical boxes (`scripts/fleet/`). Three things had to become shared for a
fleet to be possible at all, and each is shared *inside* the trust boundary:

1. **One measurement.** `PCR0` is a property of the image, not the machine. A
   fleet of boxes booted from one image publishes one hash, and the drift
   check visits every healthy box every six hours to confirm they all present
   it.
2. **One EHBP identity.** The HPKE key pair lives in the sealed store, a blob
   enveloped under a data key from the attestation-gated CMK, so the parent
   that stores and copies it holds ciphertext it cannot open. The enclave
   names that CMK on every unseal (`--key-id`, pinned in `acmeStore.mjs`), so
   a blob sealed under any other key is refused rather than adopted; what the
   parent must still be denied is the ability to *mint* a blob under the
   production key (see [Known gaps](#known-gaps--read-before-quoting-the-privacy-claim),
   item 8). Every box
   unseals the same identity at boot and `/health` reports
   `hpke_identity: store` when it did. A box that could not load a stored
   identity serves a fresh key and reports `rejected` rather than silently
   overwriting the shared one.
3. **One certificate.** The private key was generated in an enclave and is
   distributed only inside that same sealed blob. Renewal runs daily from CI
   with the key never leaving the enclave: the authority enclave produces a
   fresh key and CSR, CI proves control of the three names to Let's Encrypt
   over DNS-01, and hands the issued chain back to the enclave, which verifies
   it against pinned ISRG roots before installing it and re-sealing the store.
   The fleet is then rolled so every box boots from the new blob. Exactly one
   box, the build host, is the renewal authority; every other box is a
   consumer.

Inside each enclave a Node `cluster` can run several workers behind one port;
the primary alone owns the store, the identity, ACME and credential delivery,
so adding workers adds capacity without adding writers. The default is a
single worker (`enclave_workers` in the init blob); `/health` reports
`workers` and which `worker` answered.

Autoscaling policy, scaling alerts, the load balancers, and the Azure standby
that keeps `api.ppq.ai` answerable if the enclave path is ever backed out are
described in [OPERATIONS.md](OPERATIONS.md).

## Rotation: how a new image reaches production

Every change to the enclave is a new measurement, so shipping is a trust event
and is done by CI, in the open, in this order. Someone with write access to
this repository starts one run of **Enclave release** (`enclave-cutover.yml`);
the rest follows on its own, with no approval step:

| Step | What it does |
|---|---|
| `enclave-build.yml` | Reproducible build; emits `PCR.json` and a Sigstore attestation over it. Runs on every push to `main` that touches a measured path. Each such pull request carries a release note in `release-notes/pending/`, enforced by the Claude Code hook in `.claude/settings.json` and the `release-note` check ([format](release-notes/README.md)) |
| Enclave release: *plan* | No AWS. Picks the build of the newest measured commit on `main` (and refuses while it is still building or failed), validates the pending notes and shows the history entry the release will write. A dry run stops here |
| Enclave release: *pre-accept* | In the `production-enclave` environment (runs from `main` only), adds the incoming `PCR0` to `accepted_pcr0` **alongside** the current one and waits until clients are served that list, so a client that honours it keeps accepting the enclave through the swap. Withdrawn again if the run stops before the swap |
| Enclave release: *cutover* | Adds the new `PCR0` to the KMS allow-list, swaps the running enclave on the build host, delivers Bedrock credentials, verifies the measurement, prunes KMS to {running, previous}, smoke-tests, re-pins the web app's fallback, then dispatches the fleet refresh |
| `enclave-fleet-refresh.yml` | Refuses if the EIF on disk differs from the running enclave; otherwise bakes an AMI from the build host, points the launch template at it, rolls the autoscaling group |
| Fleet refresh: *publish* | Makes the new measurement `current`, prunes the outgoing one from `accepted_pcr0`, and turns the release notes into the `attestation/PUBLISHED_PCR.md` entry, deleting the notes it used |
| `enclave-drift.yml` | Every six hours: compares what is published against what every healthy box behind `enclave.ppq.ai` actually serves, from the outside, the way a client would; also reads the Azure standby's certificate for `api.ppq.ai`. Opens (and later closes) a canonical "Enclave drift detected" issue |

A stale entry in `accepted_pcr0` silently re-admits a retired image, so the
prune is part of the release, not housekeeping.

The record changes (pre-accept, withdraw, publish) are commits to `main` by
`github-actions[bot]` through `scripts/release-commit.sh`, made only inside a
release a maintainer started. Each passes the same `release-note` and record
checks a pull request gets, recorded on that commit, before it is pushed.

## Verifying the enclave

Step-by-step audit guides, written to be handed to an AI agent:
[VERIFY.md](VERIFY.md) for the web app and the API, and
[VERIFY-MOBILE.md](VERIFY-MOBILE.md) for the mobile app.

The privacy guarantee only holds if the client checks attestation *before*
sending a query. `GET /attestation?nonce=<hex>` returns an AWS-signed (Nitro
Security Module) COSE_Sign1 document that echoes the nonce and commits to
**both** key materials:

| Field | Contents | Who uses it |
|---|---|---|
| `user_data` | **SHA-256 of the TLS certificate's SPKI**, for the connection the request arrived on | clients that can read the peer certificate pin the connection they are on |
| `public_key` | the enclave's **HPKE (EHBP) public key** | browsers seal the request body to it |

The same values are repeated outside the document as `cert_spki_sha256`
(with `cert_spki_der`) and `hpke_public_key` for convenience; only the copies
*inside* the signed document are evidence. A nonce that is not even-length hex
of at most 128 characters is ignored, not rejected, so check that the document
echoes yours.

**Reference verifier** (Node, full chain). Against the public names:

```bash
cd client && npm install
node verify.mjs --host api.ppq.ai --port 443 \
  --expect-pcr0 <PCR0 from attestation/published-pcr.json> [--credit-id <ppq-credit-id>]
```

Without `--credit-id` it stops after the attestation checks and sends nothing,
so it can be run read-only. It also talks to a build host's `:8443` forwarder
directly (`--host <IP> --port 8443`; the SNI then defaults to the enclave's own
server name, override with `--servername`).

It (1) fetches the TLS certificate, (2) fetches the attestation over a
connection **pinned to that exact certificate** (DER-equal, checked after the
handshake and before any byte is sent; `client/pinned-tls.mjs` explains why
this is not a `ca:` option, which is what the verifier did until 2026-10-19 and
why it had rejected every genuine enclave since the Let's Encrypt certificate
became the default context in #196), (3) verifies the COSE signature, (4)
verifies the certificate chain up to the pinned **AWS Nitro root**
(`client/aws-nitro-root-g1.pem`), (5) checks validity windows, (6) checks the
nonce, (7) checks **PCR0 == the published measurement**, and (8) checks the
attestation is **bound to the TLS certificate**. Any failure aborts before a
single byte of the query is sent. From the repository root,
`node --test client/pinned-tls.test.mjs` exercises the pin against local
self-signed and CA-issued servers (silent server, truncated and oversized
responses included).

**Browser verifier:** `client/browser-verify.mjs` performs the same checks with
WebCrypto and returns the HPKE key; `client/nitro-secure-fetch.mjs` wraps it
into an encrypting `fetch`. The web app ships its own copy of these two files
(`utils/crypto/nitroVerify.mjs`, `nitroSecureFetch.mjs` in the PPQdotAI
repository), which is ahead of the copies here: it accepts up to two `PCR0`
values, which is how the `accepted_pcr0` rollover described under
[Rotation](#rotation-how-a-new-image-reaches-production) actually reaches
users. The reference clients in `client/` still pin a single `PCR0`; treat the
web app's copy as canonical until they are brought level.

**From the outside, the way CI does it every six hours:**

```bash
node scripts/check-live-attestation.mjs --host enclave.ppq.ai
```

**Provenance of the published number itself:** builds emit a Sigstore
attestation over the `PCR.json` they produce. Download it from the build run's
artifacts and run `gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`;
the measurement traces to a workflow run in this public repository rather than
to PayPerQ's word.

### What `/health` tells you

`GET /health` is unauthenticated and is what the load balancers poll. Fields
worth knowing when reading it:

| Field | Meaning |
|---|---|
| `key_sources` | per provider (`openrouter`, `fireworks`, `anthropic`, `vertex`, `tinfoil`, `venice`, `foundry`, `openai`, `deepgram`, `elevenlabs`, `abliteration`, `respan`): `kms` (attestation-gated), `init-plaintext`, `init-plaintext-after-kms-failure`, `kms-failed`, or `absent` |
| `acme_store` | the sealed store's boot round-trip: `ok`, `failed`, or `absent` |
| `acme_certificates` | the served certificate(s) and their `not_after` |
| `acme_renewal` | `mode` (`dns01-ci` or in-enclave `alpn`), whether this box is the renewal `authority`, and `ci_endpoint` (whether the CI endpoints are enabled) |
| `hpke_identity` | `store` (shared fleet identity), `generated` (no store configured), `rejected` (a stored identity failed to load; this box is on a fresh key and the store was left untouched) |
| `hpke_public_key` | must be identical on every box; the drift check enforces it |
| `workers` / `worker` / `pid` | cluster size and which worker answered |
| `proxy_protocol` | `true` when this enclave also listens on the PROXY-protocol port for the api path (a config fact, identical on every worker) |
| `passthrough` | whether the transparent proxy is armed |
| `tinfoil` | `configured`, `verified`, `verified_at`, `measurement`, `last_error` for the Tinfoil attestation; never the key |
| `reasoning_titles` | per worker: Claude reasoning paragraphs titled by the model (`model`) and by their own opening words (`fallback`); see [Claude reasoning titles](#claude-reasoning-titles-a-second-model-reads-claudes-reasoning) |
| `counters` | per-worker request counters since this worker started: `requests`, `by_outcome` (exactly one per finished request; see [Observability](#observability-what-leaves-the-enclave-about-a-request)), `error_reports`, `by_provider`, `ehbp`, `streaming`, `open_streams`, `settle.queued` / `settle.permanent_failures`. Enum keys and integers only; sum across workers for a box |

## Attested routing receipts: checking where your request went

Attestation proves the enclave runs published code. It does **not** prove your
request went where you asked, because the enclave does not choose the upstream:
horse-power does, at `/enclave/authorize`, and horse-power is an ordinary web
app with no measurement attached. Provider or model substitution decided there
would otherwise be invisible.

Every chat response therefore carries a **routing receipt**, signed with a key
the attestation document commits to, on all three dialects:
`/v1/chat/completions`, `/v1/messages` and `/v1/responses`. A streamed response carries it as an SSE
comment ahead of its first data frame (a `: PPQ.AI PROCESSING` keep-alive
comment may precede it):

```
: ppq-routing-receipt {"v":3,"request_id":"3f9c…","request_id_source":"client",
    "issued_at":"2026-09-29T16:18:52.505Z",
    "requested_model":"anthropic/claude-sonnet-5",
    "resolved_model":"anthropic/claude-sonnet-5",
    "upstream":"api.anthropic.com","upstream_model":"claude-sonnet-5",
    "served_model":"claude-sonnet-5-20260101",
    "route":"direct","provider":"anthropic","upstream_status":200,"served_status":200,
    "skipped":[],"failed":[],"upstream_selects_provider":false}
: ppq-routing-receipt-sig {"alg":"ECDSA-SHA256","over":"receipt_json_utf8","sig":"…"}
```

A response that is not a stream carries the same two values as response
headers, `Ppq-Routing-Receipt` (the base64 of the JSON the signature is over)
and `Ppq-Routing-Receipt-Sig`, and both are listed in
`Access-Control-Expose-Headers` so a browser can read them. For a pass-through
its `served_model` is `null`, because the headers leave before the answer
arrives; for a non-streaming TRANSLATED answer (an OpenAI or Bedrock
candidate on `/v1/chat/completions`, a translated candidate on `/v1/messages`) the
headers wait for the body and carry the upstream's echo. `upstream_status` is
always what the upstream answered with;
`served_status` is what the client got, and the two differ only when the
enclave judged a 200 not to be an answer (a failed, non-JSON or over-cap
translated body is served as a 502).

**To tie a receipt to your request, send an `x-request-id` nobody else knows**
and require it back as `request_id` with `request_id_source: "client"`. The
receipt accepts any printable-ASCII id of up to 128 characters. If you send
none, the enclave mints one (`"enclave"`), which tells receipts apart but
proves nothing to a caller who never saw it elsewhere. If you send one that
fails the shape, the receipt carries `request_id: null` and no source; it does
not fall back to a minted id. Version 1 receipts named no request at all, so
two requests for the same model produced identical bytes and a signature taken
from one verified for the other; `verify-receipt.mjs` rejects them.

`requested_model` is the model string you sent, verbatim; `resolved_model` is
what horse-power resolved it to (an alias expanded, a `:online` suffix peeled,
the router's pick), which is what upstream selection then ran on;
`upstream_model` is what the enclave sent; `served_model` is what the
upstream's answer said served it, which is the upstream's claim. It is
validated against `^[a-zA-Z0-9._:/@~-]{1,96}$` and is `null` otherwise.
Compare `requested_model` to what you sent to tie the receipt to your request,
and `resolved_model` to it to see every rewrite horse-power made; the receipt
records a substitution, it does not judge one. (Version 2 receipts carried
horse-power's id in `requested_model`, so that comparison failed on every
alias; `verify-receipt.mjs` skips it for v2.)
`upstream_selects_provider` is `true` only on the OpenRouter route.

`alg` follows the key type of the attested SPKI: `ECDSA-SHA256` (DER-encoded
ECDSA over SHA-256) for a P-256 key, which is every key the enclave holds, or
`RSA-PSS-SHA256` (salt length = digest length) for an RSA one. A verifier
chooses its parameters from the SPKI, not from the label, and checks that the
two agree. If the enclave does not hold the key for the certificate a
connection was served on, the streamed receipt is sent **unsigned** and the
JSON headers are omitted; a verifier must treat "no signature" as a failure,
not as absence of evidence.

Every SSE parser and the OpenAI SDKs ignore comment lines, so it is invisible
to clients that do not look for it.

### Check one yourself

```bash
node client/verify-receipt.mjs --key sk-... --pcr0 <the measurement you pinned>
```

`--api messages` or `--api responses` sends the request on that dialect
instead (default host `api.ppq.ai`).

It walks the whole chain rather than asserting any of it: fetch `/attestation`,
hash the certificate SPKI it was served, require that hash to appear **inside**
the NSM-signed document, then verify the receipt signature against that key.
The third step is the load-bearing one; without it a host could hand you any
key and sign anything with it. It also requires `request_id` to equal the id it
sent, `issued_at` to be within ten minutes of its own clock, and `v` to be 2 or
later; on a v3 receipt it also requires `requested_model` to equal the model
string it sent (or the one given with `--model` alongside `--sse`), and it flips the `upstream` field to show the signature breaking, so the
property is demonstrated rather than claimed. Other flags: `--host`, `--model`,
`--credit-id`, `--connect <ip>`, `--no-stream`, `--request-id`,
`--published <file>` (defaults to `attestation/published-pcr.json`), and
`--sse <file>` to verify a capture offline.

### What a receipt does not tell you

- **Not that the enclave runs the code we published.** That is the PCR0 pin, a
  separate check against `attestation/published-pcr.json`.
- **On an OpenRouter route, the guarantee stops at OpenRouter's door.**
  OpenRouter picks the underlying provider itself. The receipt states this in
  `upstream_selects_provider`; a reader who ignores that field will conclude
  more than the receipt claims.
- **Nothing about what the provider then did with your data.** Only where the
  request went.
- **Nothing about the content of the answer.** The receipt names the request,
  not the bytes that answered it.
- **Some responses carry no receipt:** `/v1/decisions`,
  `/v1/messages/count_tokens`, the
  pass-through to horse-power, and the client-sealed Tinfoil relay
  (`/private/v1/chat/completions`), where the enclave cannot see what it is
  relaying.

Prevention, as opposed to evidence, is the family binding in
`enclave/src/upstreamBinding.mjs`: a coarse map measured into PCR0 under which
`anthropic/*` may only reach `api.anthropic.com`, `gateway.respan.ai` (only
under a wire id that names Anthropic as the upstream, so the gateway cannot
choose another), `api.venice.ai` (only as provider `venice-claude`, under a
`claude-*` wire id) or `aiplatform.googleapis.com` (only as provider
`vertex-claude`, on the path of the `claude-*` wire id the candidate names,
at the global location), `openai/*` only the three
Bedrock endpoints, `api.openai.com` and `ppq-foundry.services.ai.azure.com`
(Azure OpenAI), `google/*` only `aiplatform.googleapis.com` (as provider
`vertex`), `venice/*`
only `api.venice.ai`, `abliteration/*` only `api.abliteration.ai` and
`private/*` only `inference.tinfoil.sh`, with one exception judged first and
by exact id, never by prefix: the four Abliteration AI models Venice also hosts,
`abliteration/abliterated-model-large-flash`,
`abliteration/abliterated-model-large-flash-v2`,
`abliteration/abliterated-model-large-v2` and `abliteration/arlen-1`, may reach
`api.abliteration.ai` (their source) or `api.venice.ai` (their fallback). The
same holds for the ids they were first published under,
`venice/abliteration-abliterated-model-large-*` and `venice/arlen-1`,
which horse-power still accepts as aliases, with
`openrouter.ai` permitted for every family as the terminal fallback. The
enclave skips a candidate that violates it (recorded in the receipt's
`skipped` list as `upstream_not_bound_to_family`), so horse-power keeps
choosing among permitted upstreams and loses the ability to choose an
impermissible one. Families not in the map are unconstrained among the hosts
the enclave can reach at all. The check judges both the model string the
client sent and the id horse-power resolved it to, and refuses if either
refuses: horse-power writes `resolved_model` in the same answer as the
candidate list, so a check on the resolved id alone would constrain nothing
it wanted to do. A leading `~` (OpenRouter's alias prefix) is stripped before
the namespace is matched.

Two families never take that terminal fallback. No `venice/*` or
`abliteration/*` id exists on OpenRouter, so when every upstream that may
serve the model (one for most ids; Abliteration AI then Venice for the two
models above) is skipped or fails, the enclave
answers itself (`enclave/src/directOnly.mjs`) instead of forwarding an id
OpenRouter would call invalid: a 400 that names what the request asked for
that the model cannot do, a 429 or 503 when the upstream is rate limited or
unreachable, a 404 when horse-power offered no candidate for it. Nothing is
sent to OpenRouter and nothing is settled. A request refused before any
attempt is sent nowhere; one whose direct attempt failed may have reached
that family's provider. Abliteration AI applies its own platform safety
filter and answers a match with a 403, the same status a permission problem
on our key would have. For that provider alone the enclave reads the failed
response's error envelope (`enclave/src/directFailureBody.mjs`: bounded in
size and time, only `error.code` and `error.type`, compared against
literals, nothing logged or kept) and answers a 400 naming the safety policy
when the envelope says so, and a 503 otherwise. Content that filter refused
is not sent on to Venice for those two models: the remaining candidates are
skipped and the refusal is the answer.

horse-power can declare the same thing for a model no namespace names, by
answering `/enclave/authorize` with `direct_only: { provider }` beside the
candidate list (horse-power #1220). The case is a serving *tier* that exists
only as a direct router — `deepseek-v4.1-flash-1017-ultrafast` is Fireworks'
ultra-fast router for a model OpenRouter also serves at the standard tier —
so there the terminal would not even error: it would serve the standard tier
at the standard rate under the premium name. The enclave takes the
declaration on top of its own namespace list (the list is a floor a
declaration cannot lower), ignores one that is malformed or names
`openrouter`, and refuses at the terminal exactly as for `venice/*`, naming
the id the caller sent rather than the slug horse-power resolved it to. The
declaration is exclusive: a direct candidate under any other provider is
skipped (`not_the_direct_only_provider`), never sent. The Messages and
Responses relays apply the same two rules to their own candidate loop and
terminal, answering in the dialect's error shape. horse-power, for its part,
refuses a declared twin at `/enclave/authorize` until the calling enclave is
confirmed to honour the field, so an older build is never asked to serve one.

## Observability: what leaves the enclave about a request

A private request leaves horse-power one billing row, and a **trace** rides
that row (and any error report) so support can look up what happened to a
request by credit id without anyone reading it. Everything in it is either a
number, a boolean, or a string drawn from a fixed vocabulary or checked against
a shape (`trace.mjs`, `sanitizeTrace`):

- **Timings and sizes:** `t_authorize_ms`, `t_upstream_connect_ms`,
  `t_first_token_ms`, `t_total_ms`, `bytes_out` (plaintext bytes written to the
  client, before any EHBP framing, so it means the same for sealed and
  unsealed responses). Every `t_*_ms` is integer milliseconds since the request
  arrived, measured on a monotonic clock (`performance.now()`), so a wall-clock
  step cannot distort an interval. `t_first_token_ms` is the first byte written
  to the client, not the first generated token.
- **Generation marks:** `t_upstream_sent_ms` (immediately before the first
  upstream request actually issued — candidates skipped before sending do not
  set it, and a later candidate or retry does not move it),
  `t_first_content_ms` (the first upstream frame carrying generated text,
  reasoning, or — for a reply that opens with one — a tool-call announcement,
  detected on the upstream's own frames before any rewrite; keep-alive
  comments, role-only and empty deltas do not count) and `first_token_kind`
  (`content` — answer text —, `reasoning`, or `tool_call`; a tool call counts
  only when no text or reasoning came first, matching how the backend
  measures the same interval). Their difference is the same time-to-first-token interval a
  proxy measuring the same request takes. Always present; `null` when the mark
  was not reached (nothing went upstream, no generated text, a non-streamed
  body).
- **Envelope facts:** `streaming` (the caller asked for a stream), `ehbp` (the
  body arrived HPKE-sealed), `max_tokens_cap_applied` and the cap.
- **The route** (`route`): `chosen` (one of `openrouter`, `fireworks`,
  `bedrock`, `anthropic`, `vertex`, `foundry`, `openai`, `azure`; a Tinfoil or Venice route is currently
  dropped from this field, see [Known gaps](#known-gaps--read-before-quoting-the-privacy-claim)),
  `upstream_host` (the hostname the enclave's TLS validated), `api_style`, and
  the candidates it `skipped` or that `failed` ahead of it, at most 8 of each,
  reasons drawn from the eligibility enum, statuses as integers, and each
  failure classed `connect_error` / `http_5xx` / `http_4xx` / `http_other`.
  A terminal OpenRouter answer of 429 or 503 is retried once (after the
  upstream's `Retry-After` when it is 2 s or less, else 500 ms; passed through
  at once when it asks for longer), so `failed` can name `openrouter` beside
  a `chosen` of `openrouter`: the first attempt, then the served one.
  One upstream error is not passed through as it came: a provider refusing
  PayPerQ's own account (HTTP 402, or a 4xx whose body names billing) is
  answered as `503` with code `provider_account_error`, because a 402 from
  this API means the caller's own balance. The trace and the settle still
  carry the upstream's real status, and the error report carries
  `reason: PROVIDER_ACCOUNT`.
- **What an upstream's 4xx was about** (`upstreamErrorReason.mjs`): when an
  upstream answers 4xx (other than 401 and 429), three machine fields of its
  error envelope are read: the provider's own error `code` and `type`
  (`unsupported_parameter`, `invalid_request_error`), kept only when the whole
  value is identifier-shaped (letters, digits, `_ . -`, at most 64 characters,
  no spaces), and the request field it named (`param`), rebuilt from a closed
  list of request-field names: indexes are dropped, and the path is cut at
  the first name that is not on the list and below any member whose members
  the caller names (a schema's `properties`, `metadata`, `logit_bias`, a tool
  call's `arguments`), because a path can run into names the caller chose
  (`tools[0].function.parameters.properties.ssn` leaves as
  `tools.function.parameters.properties._other`). They ride each `failed`
  candidate in the trace and the error report (`upstream_code`,
  `upstream_type`, `upstream_param`). The envelope's `message` can quote the
  request, so it is never copied, logged or forwarded. It is tested against a
  fixed list of wordings (Anthropic answers every request error with the same
  `type` and says what was wrong only in prose), and the NAME of the first
  that matches is kept: `category`, from a closed set (`thinking_signature`,
  `tool_use_unanswered`, `prompt_too_long`, …; `ERROR_CATEGORIES`), sent as
  `upstream_category` in the report. The request path in front of the message
  (`messages.1.content.0: …`) is split off and rebuilt as a `param` by the
  rule above; each wording is matched only at the start of what remains, so
  text quoted from the request cannot choose the name. What PayPerQ learns is
  which kind of error a provider raised and about which field of the request,
  not any value in it.
  The limit of the `param` rule: every word of it comes from the fixed list,
  but a name the caller chose could still appear if it is itself one of the
  listed field names and sits somewhere the enclave does not know to be
  caller-named. Tinfoil (`private/*`) is excluded: its errors are reported by
  status only.
- **How the stream ended:** `clean`, `upstream_error`, `client_abort` or
  `cap_hit`.
- **Two header-derived scalars, both bounded:** `client_request_id`, the
  caller's `x-request-id` only if it matches `^[A-Za-z0-9._-]{1,64}$` (dropped
  otherwise, because it is caller-controlled text; note this is stricter than
  the receipt's rule, so an id can be signed in the receipt yet absent from the
  trace), and `user_agent`, the first 200 characters of the `User-Agent` only
  if they are printable ASCII.
- **`client_ip`**, only when a listener attached one to the socket
  (`req.socket.clientIp`, set by the PROXY-protocol listener on the api path;
  absent on the 443 path). Never taken from a header the caller could set.
- **Which enclave** (`enclave`): the image `version`, the cluster `worker`, and
  the parent's EC2 instance id (`box`).
- **The request's routing shape** (`request_shape`, `describeRequestShape`):
  what decides where a request is routed, never what it says. The top-level
  field *names* of the body (at most 40, each matching
  `^[A-Za-z_][A-Za-z0-9_.-]{0,47}$`; others are only counted, in
  `fields_dropped`), the model id the caller sent (horse-power already
; others are only counted, in
  `betas_dropped`), and the values of routing directives only: the
  `provider` preference object as the client sent it (`provider_in`: provider
  slugs, `order`/`only`/`ignore`/`quantizations` up to 16 each, `sort`,
  `allow_fallbacks`, `require_parameters`, `zdr`, `data_collection`, or
  `{invalid: true}`), the `stream` and reasoning knobs (`include_reasoning`,
  `reasoning_enabled`, `reasoning_exclude`, effort), `response_format.type`,
  the `tool_choice` mode (including `function`), the cache-retention,
  service-tier and verbosity labels, each checked against a short slug shape,
  the Gemini `safety_settings` thresholds as a `{category: threshold}` map
  restricted to the fixed harm-category and threshold names, and the numeric
  sampling knobs `temperature` (0–2), `top_p` (0–1) and `max_tokens`
  (non-negative integer, exact); a float is rounded to two decimals and a
  value outside its range is dropped, not clamped, so neither precision nor
  order can carry anything the client chose.
- **How the upstream ended the answer** (`upstream_outcome`,
  `upstreamOutcome.mjs`): read from the *structure* of the relayed frames,
  never their text. The OpenAI finish reason from a closed set (`stop`,
  `length`, `content_filter`, `tool_calls`, `function_call`, `error`), the
  provider's own finish or block reason as a bare token (`PROHIBITED_CONTENT`,
  `SAFETY`, `STOP`), and, when the provider rejected the request after the
  200 was on the wire, the in-band error frame's HTTP-shaped code and provider
  slug. The error's message is never read. Keys match only as real JSON
  members, so a prompt that spells one inside a string cannot match.
  Two members record a refusal: `error_type`, kept only when the error's code
  is a model lab's usage-policy refusal from a closed list (`cyber_policy`;
  `labRefusal.mjs`), and `refusal: true`, when the answer carried a non-empty
  structured `refusal` field. That the model declined is recorded; what it
  said is not read.
  When Anthropic refuses (`stop_reason: "refusal"`) it names a category in
  `stop_details`; that one word is kept as `refusal_category`, from a closed
  list (`cyber`, `bio`, `frontier_llm`, `reasoning_extraction`,
  `general_harms`, `cryptanalysis`), with any other value reported as
  `other`. The explanation beside it is prose and is never read.
  The outcome is recorded on every route that relays an answer: chat
  completions, `/v1/messages` and `/v1/responses`.
  It also records the `provider` object the enclave placed on the OpenRouter
  request (`provider_out`), so a routing complaint can be answered from the
  row.

Field names and provider labels are client-chosen strings: anything that
passes the slug shape leaves as written, so a client that names a field after a
secret has exported it. Nothing is ever read from a field's *value* except the
routing directives listed above.

One derived value does travel to the Fireworks-served upstreams: on the
direct Fireworks path, and on Fireworks on Microsoft Foundry (the same
Fireworks replicas, reached through Microsoft), the enclave adds an
`x-session-affinity` header, a sha256 of the credit id and the first two
messages' text, so every turn of a conversation lands on the replica that
already holds its prompt cache (#286; their cache lives inside one replica).
It is a pseudonymous per-credit, per-prefix routing token: neither Fireworks
nor Microsoft can recover the credit id or the text from it, but either can
tell that two requests belong to one conversation, which the identical
plaintext prefix they already receive shows them anyway. The key is not
logged, settled or traced, and no other upstream gets it.

What never leaves: the content of the request or response body. No prompt, no
system prompt, no completion, no tool definition or tool-call argument, no
image or file data, no `response_format` schema, no error text a provider
quoted back, and no free-text value of any field.

### Lab moderation: the one thing derived from content

Everything above is metadata about a request's shape. This is different, and
it is stated separately so nobody has to find it: for some models the enclave
scores the request for abuse, and **the scores leave**.

**Why.** Model labs suspend a reseller whose users abuse their models. PayPerQ
cannot read requests, so it cannot screen them anywhere but here.

**Which requests.** Only those sent to a model of a lab that this build lists
for a moderator (`enclave/src/moderation/policy.mjs`, `MODERATOR_LABS`).
Today that is two entries, both screened by OpenAI's moderation endpoint:
OpenAI's models (`openai/*` except the open-weight `gpt-oss` family, on any
upstream) and Google's models (`google/*` except the open-weight `gemma`
family, on any upstream). horse-power chooses the mode per lab at authorize
(`off`, `observe`, `enforce`) and can tune limits, but it cannot widen the
list: a policy naming a lab this build does not list for that moderator is
dropped inside the enclave. So which labs' requests reach which moderator is
measured code, and text bound for any other lab (Anthropic, xAI, the
open-weight and `private/*` models) is sent to no moderator at all. A request
that the Auto Router or a fallback list may place with a listed lab is
screened too, once. A
request that asked for zero data retention is screened like any other. The
moderation call is made under PayPerQ's ordinary OpenAI API terms, so OpenAI
may retain the screened parts for its own abuse monitoring even when the
inference request itself is served with zero retention.

**What is read.** The parts of a request that state its intent: the system
prompt, the first user message, and the most recent text a person wrote
(`moderation/slices.mjs`). Tool results, tool-call arguments, images and
files are not read. Each part is cut to a character budget from hp.

**Where it goes.** To `api.openai.com/v1/moderations`, over the tunnel
OpenAI inference already uses, on a separate key that can call nothing else.
For OpenAI's models the lab about to receive the request is the party that
screens it, and no new party sees content. **For Google's models that is not
so: the screened parts of a request bound for Google are also sent to
OpenAI**, a party that request would not otherwise reach. Google offers no
moderation endpoint with a comparable category set, and its own content
filter reports to a reseller only after it has acted. If you do not accept
OpenAI seeing those parts, do not use `google/gemini*` models here. Verdicts
are cached in memory by SHA-256 of the text for an hour; the text is not
kept.

**What leaves the enclave.** One `moderation` object on the settle row (or on
the failure report when nothing settles), rebuilt member by member at the
boundary (`moderation/run.mjs`, `moderationReport`): the lab, the moderator,
the mode, a status from a fixed list, `flagged` and `blocked` booleans, the
moderator's category names in a fixed shape with a score from 0 to 1 each
(four decimals), the highest-scoring category, and two counts (how many
parts were screened and their total characters). No text, no excerpt, no
hash of the text. Cache hits and timing are not reported per request; they
are summed on `/health`.

The scores are not the text and do not reconstruct it. They are a function
of it, though: someone who already holds a guess of the exact text screened
can score that guess and compare. That is the limit of this exception, and
why the scores are disclosed as derived from content.

**What it does.** In `observe`, nothing to the request: screening runs beside
it and the request is never delayed or refused. In `enforce`, the enclave
waits for the verdict up to a timeout and refuses a request at or over a
threshold with HTTP 400 `moderation_blocked` before any model sees it. A
moderator that is slow, rate-limited, down or unconfigured never blocks: the
status says so and the request goes ahead.

**What this costs the privacy claim.** PayPerQ learns, per request to these
models, how a classifier scored it in each category. That is information
about content, and for a flagged request it is a meaningful amount. It is
bounded: about a dozen numbers and a category name, not text, and not enough
to reconstruct a prompt. If that is more than you accept, use a model from a
lab that is not listed, or a `private/*` model.

**A lab's own refusal.** Separately, when OpenAI or Azure OpenAI answers 400
with the error code `cyber_policy`, the enclave reads that one code
(`labRefusal.mjs`), reports it as `upstream_code`, answers the caller with it,
and does **not** send the same request to another upstream. The lab's message
is not read or relayed.

At authorize the enclave also forwards the caller's `User-Agent` to
horse-power as `x-ppq-client-user-agent`, in the same bounded form the trace
has always carried it (200 printable-ASCII characters), so the client can be
weighed before the request rather than after.

**The settle row** (`POST /enclave/settle`) carries: `request_id`, `settle_id`,
`credit_id`, `api_key_id`, `model`, `input_tokens`, `output_tokens`,
`usage_source`, `input_tokens_o200k`, `total_cost_usd`, `cost_source`,
`generation_id`, `query_source`, `cache_read_tokens`, `cache_write_tokens`,
`reasoning_tokens`, `is_online`, `web_search_calls` (a count, Venice-direct
only), `is_free_model`, `auto_model`, `is_autoclaw`,
`autoclaw_tier`, `provider`, `upstream_model`, `served_model`, `route`,
`route_bail_reason`, `route_bail_field` (the offending body member name, kept
only in the catalog-identifier shape `^[a-zA-Z0-9._:/@-]{1,96}$`, else
omitted), `direct_provider`, `moderation` (only for a screened request; see
[Lab moderation](#lab-moderation-the-one-thing-derived-from-content)), and
the `trace`.
The decisions endpoint adds `endpoint`; the Tinfoil relay adds `tool_id`.

**Failure reports** (`errorReport.mjs`) are a fixed enum of codes plus
shape-checked identifiers, the upstream's HTTP status where there was one, and
the same sanitized trace when the failure happened late enough for one to
exist. The codes: `request_unreadable`, `model_rejected`,
`model_rejected_not_string`, `model_rejected_smart_routing`,
`model_rejected_private_path`, `transform_failed`, `upstream_unreachable`,
`stream_failed`, `authorize_rejected`, `free_model_unauthorized`,
`upstream_error_status`, `internal_error`, `passthrough_unreachable`,
`client_abort`, `authorize_unreachable`, `authorize_timeout`,
`settle_failed_permanent`, `decisions_usage_missing`, `tinfoil_usage_missing`,
`tinfoil_attestation_failed`, `moderation_blocked`. A report's own `request_id` field carries only
an enclave-minted id; a client-supplied id survives in the trace if it fits
the trace's shape. A failure to build or send a trace is logged inside the
enclave and never affects the response or the settlement.

`/health` carries per-worker counters of the same enum values. `by_outcome`
records exactly one outcome per request: an error code (or `unauthenticated`)
for a request that ended early, `upstream_error_status` for a passed-through
upstream error, else the terminal stream end (`clean`, `cap_hit`,
`upstream_error`, `client_abort`). It sums to `requests` once every request
has finished; an in-flight request is counted in `requests` with no outcome
yet. `error_reports` counts report attempts, one per report and counted
before the send, so an undelivered report still counts; a single request can
send several (a skipped direct candidate, a 4xx passed through and then
streamed, a settle that fails later), which is why they are not outcomes.
Settle losses appear only under `settle.permanent_failures`.

### Claude reasoning titles: a second model reads Claude's reasoning

Like lab moderation, this is derived from content, and it is stated here so
nobody has to find it: for a Claude answer whose caller asks for it, **the
enclave sends Claude's reasoning summary to a second model** to title each
step.

**Why.** The web app lists a reasoning model's steps by their titles while it
thinks. OpenAI's and Gemini's summaries carry a bold title on every part;
Claude's are plain paragraphs. A title from gpt-4o-mini in front of each one
makes Claude's steps read like the others' (`enclave/src/reasoningTitles.mjs`).

**Which requests.** Only a streamed chat completion for a Claude model whose
caller sent `x-ppq-reasoning-titles: 1` and did not opt out of reasoning
(`include_reasoning: false`, `reasoning.exclude`), served either by a direct
Anthropic-wire candidate (Anthropic, Respan or Vertex AI) or by OpenRouter
(`anthropic/claude-*`). OpenRouter serves every Claude request with a web
search, because a direct candidate would drop the search tool. On OpenRouter
the model that served each frame is checked too: OpenRouter may fall back to
another model than the one asked for, and a frame it says another model
served is never read, so no other model's reasoning reaches the title model.
The web app sends the header for Claude models only. An API caller who does not send it
gets Claude's text unchanged, and nothing is sent anywhere else.

**What is read.** Each paragraph of Claude's reasoning summary, up to 1,200
characters of it, as Claude wrote it: with PII redaction on, that text carries
the placeholders, never the restored names. Not the prompt, not the answer,
not tool calls.

**Where it goes.** To OpenRouter's chat completions, model
`openai/gpt-4o-mini`, with `provider: { zdr: true }`, so only an endpoint that
retains nothing may serve it (OpenAI's and Azure's both qualify). On
PayPerQ's own OpenRouter key: the caller is never billed for a title, and the
output counter that bills an aborted stream never sees one.

**What comes back.** A title of a few words, inserted as a `**Title**` line in
front of its paragraph in the relayed reasoning (`delta.reasoning`, the text
the web app shows). `reasoning_details` are relayed as they came: Claude's own
text, and on OpenRouter its signature, so a client that replays them still
sends what Claude signed. When the title model fails or
does not answer within 2 s, the title is the paragraph's own opening words
instead. After one failure the rest of that answer uses its opening words,
and a per-worker breaker stops asking for a minute after three failures in a
row. At most 24 paragraphs per answer are sent.

**What leaves about it.** `reasoning_titles` on `/health`: per worker, how many
paragraphs got the model's title (`model`) and how many their opening words
(`fallback`). Counts only.

### Balance backoff: the one refusal the enclave answers itself

horse-power answers an account it has refused for its balance more than a
threshold of times in the hour with **429 + `Retry-After`** and the body code
`balance_backoff` (horse-power #1022). The enclave relays hp's status and body
for every authorize refusal and, since this change, its `Retry-After` header —
the SDKs slow down only when they see it. A balance backoff is additionally
remembered per presented credential (a SHA-256 of the credential string, never
the credential, in a bounded per-worker map) for exactly the seconds hp named,
capped at 60; a repeat inside that window gets the same 429 from the enclave
without a round trip to hp — with hp's body verbatim on the chat route, and
restated in the dialect's own error shape on `/v1/messages` and
`/v1/responses`, exactly as every other hp refusal is on those routes. hp would
not re-read the balance inside its own window either, so a top-up is noticed at
the same moment. `count_tokens` is exempt: hp authorizes it without a balance
gate (it spends nothing), so the enclave asks hp as usual there. Such a refusal
is not an enclave failure: it is counted as a request outcome
(`authorize_rejected` on `/health`) but **not** reported to `/enclave/error`,
which is what stops one looping script from burying real failures.
`LOCAL_BALANCE_BACKOFF=0` disables the local memory for diagnosis; the header
relay stays.

## Layout

```
enclave/
  boot.sh                 in-enclave entrypoint: tunnels, KMS decrypt, init blob, exec
  Dockerfile              base images pinned by digest; the kmstool_enclave_cli build stage is inline
  package.json            five runtime dependencies, pinned by lockfile: hpke, @panva/hpke-noble,
                          ehbp, @tinfoilsh/verifier, gpt-tokenizer
  attest/                 Go helper that asks the NSM for an attestation document (go.mod + go.sum committed)
  kmstool/                the Cargo lockfile the kmstool stage builds against
  test/                   node:test suites for the modules below
  src/
    server.mjs            TLS server, cluster primary/worker, request path, /health, /attestation
    proxyProtocol.mjs, proxyListener.mjs
                          PROXY protocol v1+v2 parser and the second inbound port (api path) that
                          reads the header, then hands the connection to the same TLS server
    passthrough.mjs       the transparent proxy for routes the enclave does not serve
    authorizeHeaders.mjs  what /enclave/authorize is told: credential allow-list + x-enclave-secret + MAC'd client ip
    clusterProto.mjs      primary<->worker messages (state, challenges, certs, creds, RPC)
    servedIdentity.mjs    which certificate a connection was served, and the key that signs its receipts
    hpkeIdentity.mjs      load the shared EHBP identity from the store, or generate one
    ehbp-server.mjs       HPKE seal/open (EHBP)
    acme.mjs, acmeRunner.mjs, acmeStore.mjs, acmeTransport.mjs
                          ACME client, in-enclave issuance, CI-driven renewal, sealed store
    trustRoots.mjs        pinned ISRG roots the installed chain must verify to
    keySources.mjs        which provider keys came from KMS vs the fallback
    routing.mjs, smartRouting.mjs, eligibility.mjs, upstreams.mjs, upstreamBinding.mjs
                          model resolution, the auto-router, provider eligibility, allowed upstreams per family
    decisions.mjs         the structured-decision endpoint
    anthropic.mjs, bedrock.mjs, bedrockCreds.mjs, sigv4.mjs, vertexAuth.mjs
                          direct-provider dialects and signing
    tinfoil.mjs           the private/* models: the client-sealed relay, Tinfoil attestation
                          verification, and the EHBP client half that seals on a caller's behalf
    transcribe.mjs        live speech-to-text (/ws/transcribe): the session, the sealed channel,
                          the Deepgram and Tinfoil realtime dialects, metering to horse-power
    wsFrames.mjs          RFC 6455 framing and handshakes, both roles, with an SPKI pin on the
                          client side (no WebSocket dependency in the image)
    inputEstimate.mjs, outputCount.mjs
                          token estimation for the pre-flight credit check, and output counting
    cost.mjs, settleQueue.mjs, receipt.mjs, rebrand.mjs, webSearchTransforms.mjs
    moderation/           lab moderation: which lab's text a moderator may receive
                          (policy.mjs), which parts are read (slices.mjs), the verdict
                          cache, the OpenAI moderator, and the result that may leave (run.mjs)
    labRefusal.mjs        a lab's usage-policy refusal, read from its error code alone
    errorReport.mjs, trace.mjs, counters.mjs
                          what leaves the enclave about a request: coded failure reports,
                          the content-free per-request trace, the /health counters
client/
  verify.mjs              reference verifier (Node)
  browser-verify.mjs      attestation verifier for browsers (WebCrypto)
  nitro-secure-fetch.mjs  verify + EHBP-seal, as an encrypting fetch
  verify-receipt.mjs      routing-receipt verifier
  ehbp-live-test.mjs      end-to-end EHBP test against the live endpoint
attestation/
  published-pcr.json      the trust anchor clients read; PUBLISHED_PCR.md is the history
scripts/
  build-enclave.sh        docker build -> nitro-cli build-enclave -> PCR.json
  run-host.sh             host plumbing: vsock-proxies and their allow-list, inbound forwarder(s), run-enclave, store listener
  send-init.sh            init blob over vsock (config, KMS ciphertexts, sealed store from S3)
  send-creds.sh           Bedrock STS credential refresh over vsock (systemd timer, every 20 min)
  nginx-sni-split.conf    the SNI-preread stream block on :443 (and the rollback it keeps),
                          plus the api arm (:8445, proxy_protocol on)
  nginx-pp-arm.conf, nginx-pp-arm-server.conf, install-pp-arm.sh, pp-forwarder.sh
                          the api arm on its own, the installer, and the host-side socat
  renew-cert-dns01.mjs    the CI side of certificate renewal
  renew-azure-cert-dns01.mjs, check-azure-standby-cert.mjs
                          the Azure standby's own certificate for api.ppq.ai, and its expiry check
  lib/                    dns01.mjs (GoDaddy DNS-01 flow shared by both renewals), azureCert.mjs, spki.mjs
  check-live-attestation.mjs, check-drift.py, kms-pcr0-allow.py, ci-ssm-wait.sh
  fleet/                  boot-enclave.sh, create-nlb.sh, create-api-nlb.sh, configure-autoscaling.sh,
                          configure-scaling-alerts.sh (+ scaling-alerts/), scope-host-parameter-access.sh
  systemd/                ppq-enclave.service and the Bedrock creds timer
.github/workflows/        build, cutover, fleet refresh, drift check, certificate renewal (enclave, and the Azure standby)
OPERATIONS.md             the runbook: arms, load balancers, autoscaling, alerts, certificates
DEV-ENCLAVE.md            the dev enclave
REPRODUCE.md              rebuilding the measurement yourself
```

## Testing changes safely

Enclave source changes cannot be tested by unit tests alone: `boot.sh` and the
TLS handshake path only fail when an enclave actually boots or a client
actually connects. There is a **dev enclave** for this, a second Nitro host
with its own hostname and no access to any production secret. See
[DEV-ENCLAVE.md](DEV-ENCLAVE.md). Stop it when you are done; it bills by the
hour.

## Reproducible builds

```bash
# On a Nitro-enabled instance:
./scripts/build-enclave.sh
cat build/PCR.json   # {node_base, go_base, al2_base, debian_snapshot, PCR0, PCR1, PCR2}
```

`build-enclave.sh` pins every input (base images by digest, apt by Debian
snapshot, Go by `go.mod` + `go.sum`, npm by lockfile) and records them next to
the resulting PCR values. Rebuild from a tagged commit → identical `PCR0`.
[REPRODUCE.md](REPRODUCE.md) walks through it and names the two inputs that
are not snapshot-pinned (the `yum` toolchain and the rustup installer in the
`kmstool_enclave_cli` stage).

## Status

**Working, in production:** TLS terminating inside the enclave on both public
names with a browser-trusted certificate; EHBP for browsers; attestation-gated
provider keys; content-free billing; signed routing receipts; a load-balanced,
autoscaling fleet sharing one measurement, one identity and one certificate;
unattended certificate renewal with the key in-enclave; external drift checking
every six hours.

### Known gaps — read before quoting the privacy claim

1. **An unsealed body is accepted silently on the chat and decisions paths.**
   `server.mjs` opens the HPKE seal only when `Ehbp-Encapsulated-Key` is
   present; otherwise it parses the raw body. Attested TLS still protects that
   body from the parent, but only for a client that verified the certificate
   against the attestation. A browser that omits EHBP has no such check and
   gets **no error**. This fails open. (The `private/*` relay is the
   exception: a missing seal there is a 400.)
2. **KMS gating vs. the plaintext fallback.** The image builds
   `kmstool_enclave_cli`, but `boot.sh` falls back to init-channel plaintext
   keys when the ciphertext or the tool is absent or the decrypt fails.
   Confirm which mode a given boot used before claiming attestation-gated
   custody; `/health` answers it per provider under `key_sources`.
3. **The rollback path still exists on every box, and its certificate expires
   on 2026-10-13.** nginx keeps a host-terminated arm (`127.0.0.1:8444`, with
   the old certbot certificate) that one map line and a reload would put
   `enclave.ppq.ai` back on. It is the emergency exit if in-enclave TLS ever
   has to be backed out, and while it is in use the trust property described
   above does not hold. The drift check would report it (served SPKI ≠
   attested SPKI). After the certificate expires the exit is not usable
   without renewing it first.
4. **The external drift check covers `enclave.ppq.ai` only.** It reads the
   healthy targets of that name's target group and connects with that server
   name. `api.ppq.ai`, which carries most traffic, shares the same boxes,
   certificate and image, but is not independently probed from the outside.
5. **The reference clients pin a single `PCR0`.** `client/verify.mjs`,
   `client/browser-verify.mjs` and `client/nitro-secure-fetch.mjs` take one
   expected measurement and do not read `accepted_pcr0`, so during a rollover
   they reject the enclave until re-pinned. The web app's copy honours the
   list; the npm proxy's copy pins `current.pcr0` only.
6. **The trace drops the route for Tinfoil and Venice requests.** `route.chosen`
   is validated against a five-provider enum that predates both, so those
   rows settle without a provider in the trace (the settle row's own
   `provider` field is unaffected).
7. **Metadata is not protected**, and is not claimed to be; see
   [Threat model](#threat-model).
8. **The sealed store's trust anchor is partly an IAM fact.** The store blob,
   the CMK id and the AWS credentials that open it all arrive from the parent
   over the init channel. The enclave pins the CMK id in measured code and
   names it on every decrypt, so a blob sealed under a *different* key is
   refused (`/health` reports `acme_store: failed:key-not-pinned` if the init
   even names one). What code cannot refuse is a blob sealed under the
   *production* key by a principal that holds `kms:Encrypt` or
   `kms:GenerateDataKey` on it: such a blob would unseal, and the TLS key and
   EHBP identity inside it would be adopted and attested as genuine. That the
   host role holds neither permission, and that the provisioner user does not
   hold `Decrypt`/`GenerateDataKey`, is asserted in the cutover workflow and
   enforced by IAM policy alone; `scripts/check-drift.py` audits the key
   policy's PCR0 allow-list but not these grants. Operator-level: it needs a
   PayPerQ principal with those grants, not an outside attacker.
9. **horse-power's authorize answer is not signed.** The enclave trusts
   `authorized`, `resolved_model`, `max_tokens_cap` and the candidate list on
   the strength of TLS to horse-power's hostname. That hostname is pinned:
   `settle_host` and `passthrough_host` from the init blob must each be one
   of the two names in `enclave/src/hpHosts.mjs` (production, and the dev
   backend), or that arm stays unset, fail closed. The two arms fail
   independently: a rejected `settle_host` means no authorize, so chat,
   decisions, the dialect relays and the private relay all answer 503 and
   nothing settles, while a pinned `passthrough_host` keeps proxying the
   non-chat routes; a rejected `passthrough_host` means the non-chat routes
   404 on `api.ppq.ai` while a pinned `settle_host` keeps serving chat.
   `/health` → `hp_hosts` reports each arm separately (`settle`,
   `passthrough`, each `pinned` / `rejected` / `unset`, with the refused
   value). So a parent cannot redirect the authorize call, or the credential
   headers it carries, to a host of its own. What it can still do
   is deny service, and point a production enclave at PayPerQ's own dev
   backend. Signed grants would remove the residual trust in the TLS peer.
10. **The api path's client address is vouched for by the parent host, not by
   nginx.** On `api.ppq.ai` the enclave learns the client's IP from a PROXY
   header on vsock `:8445` and MACs it into `x-ppq-client-ip` for
   horse-power's rate limits, geo-block and abuse attribution. The unix
   socket in front of the forwarder restricts which *legitimate* service
   writes that header, but the vsock hop has no peer identity, so any local
   process on the parent can connect and assert an address
   (GHSA-rf8h-3wff-jgrg). Operator-level, same tier as gap 8: it needs code
   running on a PayPerQ parent instance, which already sees every address and
   can reach the plain `:8443` tunnel where no address is carried. Not part of
   the privacy claim; see [OPERATIONS.md](OPERATIONS.md#the-api-arm-8445-proxy-protocol)
   for why it is accepted rather than closed.

**Also remaining:** signed authorize grants (gap 9); a byte-reproducible
`kmstool_enclave_cli` stage (see [REPRODUCE.md](REPRODUCE.md)).

### Bedrock direct upstream (api_style: 'bedrock')

OpenAI frontier models served straight from AWS Bedrock inside the enclave,
via the **OpenAI Responses API on the bedrock-mantle endpoint**
(`https://bedrock-mantle.<region>.api.aws/openai/v1/responses`), the only
surface that serves these models (Converse, ConverseStream, InvokeModel and
bedrock-runtime all reject them). horse-power's `/enclave/authorize` offers a
`bedrock` candidate; the enclave runs the shared eligibility gate and
projection first, then `bedrock.mjs` maps the chat body to the Responses
dialect (always `store: false`, because the API persists by default and this
proxy exists so content never rests outside the enclave; `temperature` and
`top_p` are not forwarded), `sigv4.mjs` signs the exact bytes under service
name `bedrock-mantle` with short-lived STS credentials, and the Responses SSE
stream is translated back into chat-completions SSE for the existing
cost/rebrand pipeline (usage under the chat names, subset convention kept; the
cache-write premium is priced horse-power-side). A non-streaming
`/v1/chat/completions` caller is served the same stream and gets it assembled
into one `chat.completion` (see "Non-streaming callers" below; a Responses
object that comes back as JSON anyway is translated whole, horse-power #1159).
The `/v1/messages` relay gets one Message for an OpenAI candidate (Bedrock is
not offered on that dialect) and the `/v1/responses` pass-through relays the
object whole, both still with the caller's own `stream` flag on the wire. For
a TRANSLATED non-streaming answer (chat, `/v1/messages`) the status line waits
until the body has been read, so a failed, non-JSON or over-cap body is a 502
with the dialect's error object rather than a 200 carrying it — the rule
horse-power applies on its own path (#894); a pass-through keeps the
upstream's status. Credentials are
re-delivered by the host every 20 minutes over the persistent vsock `:7001`
channel, KMS-enveloped under the attestation-gated CMK when possible and
plaintext otherwise, with an expiration required either way. Anything missing
(tunnel, credentials, an unmappable field — including a max-tokens cap under
the Responses API's minimum of 16, `RESPONSES_MIN_MAX_OUTPUT_TOKENS` in
`eligibility.mjs`, which documents why that is a skip and not a clamp) skips the
candidate and the request rides OpenRouter, exactly like the Fireworks path.

### OpenAI and Azure OpenAI direct upstreams (api_style: 'openai-responses')

The same Responses translation as Bedrock, with a Bearer key instead of SigV4
(`bedrock.mjs` `buildOpenAIResponsesRequest`). Two providers use it, each bound
to one host and one key in `upstreamBinding.mjs`:

| provider | host | path | key_ref |
|---|---|---|---|
| `openai` | `api.openai.com` | `/v1/responses` | `openai` |
| `azure` | `ppq-foundry.services.ai.azure.com` | `/openai/v1/responses` | `foundry` |

`azure` shares the Foundry tunnel and key with the `foundry` provider
(Fireworks' chat dialect on the same resource); the binding keeps each
provider on its own dialect. Both are offered on chat, `/v1/messages`
(translated) and `/v1/responses` (pass-through). Azure echoes the bare
deployment id as `model`; it is rewritten to the public slug like OpenAI's
dated snapshot. `azure` is in `ZDR_DIRECT_PROVIDERS` (the ppq-foundry
abuse-monitoring exemption covers models sold by Azure); `openai` is not.

### Reasoning off on a model that always reasons

A request that turns reasoning off (`reasoning_effort: "none"`,
`reasoning: { effort: "none" }` or `reasoning: { enabled: false }`) on a chat
model that cannot turn it off is sent at the lowest effort its upstream
accepts instead of being refused. The response then carries
`Ppq-Reasoning-Effort: minimal` (or `low`), the effort the request went out at
on the upstream that answered; the header is absent when the request was
served as asked, and is listed in `Access-Control-Expose-Headers`.

### Non-streaming callers: streamed from the upstream, assembled here (#411)

A `POST /v1/chat/completions` without `stream: true`, served by a direct
upstream, is still asked for **as a stream** from that upstream. The frames go
through the same pipeline as every streamed answer (translators, reasoning
mirror, citations, PII restore, cost extractor, rebrand, receipt) and are
assembled into one `chat.completion` (`enclave/src/chatJson.mjs`) that is
written when the stream ends, under `content-type: application/json` with the
routing receipt in the headers. While the answer generates the enclave writes a
single space every 20 s (`NONSTREAM_KEEPALIVE_MS`, clamped), which is
insignificant whitespace ahead of a JSON body and is what OpenRouter's own JSON
answers do.

Why: a direct provider's JSON answer carries no bytes until the whole generation
is done, and the NLB in front of the fleet drops a TCP flow that is silent for
350 s without telling the target. Before this, a non-streaming request whose
answer took longer than that was generated in full, billed in full from the
provider's usage, and delivered to nobody — the enclave learned the client was
gone only when it wrote. The keepalive also makes a client that hangs up
mid-generation a `close` the handler sees at once: the upstream is cancelled
and what was generated so far settles, as for any aborted stream. A client that
hangs up while the upstream's headers are still pending cancels that request
too (nothing settles).

The status line of an assembled answer is held while holding it is free: until
the body is whole or the first keepalive is due, whichever comes first. An
answer that fails inside that window (the assembler's bound passed, a stream
that carried no completion, an upstream that died) is a **502** with the chat
error envelope, as a translated JSON answer is; after the first keepalive the
200 is on the wire and the same envelope is the body, as on a stream. Either
way it is settled as a failure (`stream_end: upstream_error`,
`failure_code: stream_failed`), never as a clean row. A partial answer
followed by the upstream's in-band error frame is served whole (choices and
`error` on the one object, as a streamed client would have received both) and
settled as the upstream's failure (`failure_code: upstream_error_status`). A
stream that ends without a `finish_reason` is served as it came, with
`finish_reason: null`, exactly what a streaming client gets. The status line of a
stream goes onto the wire the moment the upstream's headers arrive
(`flushHeaders`), not with its first frame. OpenRouter-served requests are not
assembled (OpenRouter's JSON answers emit bytes within seconds). A direct
upstream that ignores `stream: true` and answers one JSON object is translated
whole, as before, with the old silence before its headers — a residual gap no
provider we route to exhibits. The Class A private relay (`/private/v1/...`)
carries a body sealed to Tinfoil, so no keepalive can be inserted there; that
client streams. The trace's `streaming` says whether the **caller** asked for a
stream (`stream: true`), so this class of request is visible in the data.

### Live transcription (`/ws/transcribe`)

With `transcribe_in_enclave` set in the init blob (and `passthrough_host`
armed), an `Upgrade` to exactly `/ws/transcribe` on the api path is answered by
the enclave instead of being piped to horse-power. `/health` reports the switch
as `transcribe.in_enclave`. The message protocol is the one horse-power speaks
(`auth`, `audio`, `finalize`, `config`, `close`; `auth_result`, `ready`,
`transcript`, `finalized`, `error`), so an existing client keeps working.

**Where the audio goes.** To the speech provider, from inside the enclave, and
nowhere else:

- `provider: "deepgram"` (the default): `wss://api.deepgram.com/v1/listen`,
  always with `mip_opt_out=true`.
- `provider: "tinfoil"`: `wss://inference.tinfoil.sh/v1/realtime`, Voxtral
  realtime. Tinfoil's EHBP does not cover WebSockets, so the assurance here is
  the connection itself: the enclave verifies the router's attestation
  (`tinfoil.mjs`, the same verifier as `private/*`) and opens the socket only
  to a certificate whose SPKI SHA-256 is the TLS key that attestation commits
  to. A mismatch drops the cached attestation, verifies once more, and then
  fails the session; nothing is sent, the API key included, and the session
  never falls back to Deepgram.

**What horse-power sees.** A second WebSocket, over the settle tunnel, marked
`x-ppq-enclave-metered: 1` and authenticated with `x-enclave-secret`. On it
the enclave forwards the client's `auth` (the API key, tool id, provider and
model), then `{"type":"meter","bytes":N}` counts as audio flows, then `close`.
horse-power authorizes, holds and bills from those counts. It receives no
audio and no transcript. If horse-power does not answer `metered: true` with
the provider the client asked for, the enclave ends the session before
contacting a provider, so an older horse-power cannot be fed audio by
accident.

**The sealed session.** TLS already ends in the enclave, but a mobile client
cannot pin the served certificate to the attestation. So a client may seal the
session to the enclave's attested HPKE key instead:

1. The client verifies `/attestation` (COSE signature, AWS Nitro root, `PCR0`
   against `attestation/published-pcr.json`) and takes the HPKE public key from
   the signed document.
2. It sets up an HPKE sender (base mode, DHKEM(X25519, HKDF-SHA256),
   HKDF-SHA256, AES-256-GCM) with `info = "ppq-ws-transcribe/v1"` and sends,
   in the clear, `{"type":"hello","v":1,"enc":"<hex encapsulated key>"}`.
3. Both sides export two keys from that context, `"ppq-ws-transcribe/v1 c2s"`
   and `"ppq-ws-transcribe/v1 s2c"`, 32 bytes each.
4. Every later message, in both directions, is
   `{"type":"sealed","d":"<base64 of ciphertext and tag>"}`: AES-256-GCM, no
   AAD, nonce = four zero bytes then an 8-byte big-endian counter that starts
   at 0 for each direction. The first sealed message from the enclave is
   `{"type":"hello_ack","v":1,"n":"<32 hex chars>"}`.
5. `n` is fresh for each connection, and the client's sealed `auth` must
   carry it back as `"n"`. A recorded `hello` and the frames after it derive
   the same keys on a new connection, but cannot name that connection's `n`,
   so a replay is refused before anything reaches horse-power.

After a `hello` there is no way back to plain messages: one that is not
sealed, or does not open, ends the session. Only the enclave that holds the
attested key can produce `hello_ack`, which is what tells the client its audio
is going to the measured code and not to something in front of it.

For a Tinfoil session `ready` carries
`{"tinfoil":{"tls_public_key":"<hex>","bundle":…}}`: the attested TLS key the
enclave pinned the socket to, so the client can verify the router itself
(the document from `GET /private/.well-known/tinfoil-attestation` for its own
nonce) and compare the TLS key that document endorses. `bundle` is the older
attestation format, relayed from `atc.tinfoil.sh` for clients that still
verify it; it is present only when it names that same key.

**What this does not claim.** The audio is plaintext inside this enclave, as
chat prompts are. A private session is verified enclave to verified enclave;
it is not sealed from the device to Tinfoil. The switch itself is the host's:
with it off, or on a box built before this route, `/ws/transcribe` is the
proxy's, and a client that does not send `hello` cannot tell the two apart.
A client that requires `hello_ack` can, and gets no session from a box that
would have proxied it.

### Tinfoil private models (`private/*`): the relay, and the seal on your behalf

The `private/*` models run inside [Tinfoil](https://tinfoil.sh)'s AMD SEV-SNP
confidential VMs, so the model provider is blind as well as PayPerQ. Every
request for them enters this enclave; horse-power no longer handles private
chat. Two classes, told apart by path (both carry `Ehbp-Encapsulated-Key`, so
nothing is sniffed):

| | `POST /private/v1/chat/completions` | a `private/*` model on `POST /v1/chat/completions` |
|---|---|---|
| The body is sealed to | **Tinfoil's** key, by the client (the npm proxy, the Tinfoil SDK, the web app) | this enclave's key (a browser) or nothing (an SDK over attested TLS) |
| The enclave | authorizes on the cleartext headers, **relays the ciphertext**, re-emits `Ehbp-Response-Nonce` and the usage line | **verifies Tinfoil's attestation itself**, strips PayPerQ-only fields (`provider`, `plugins`, `credit_id`, …), seals the body to the attested HPKE key, forwards, opens the reply |
| Who can read the prompt | you, and the model inside Tinfoil's enclave | you, this enclave (briefly, in measured code), and the model inside Tinfoil's enclave |
| Receipt | none: the enclave cannot see what it relays | yes |
| What it buys | horse-power out of the Tinfoil byte path; wire-compatible with every published client | privacy by default for any OpenAI-compatible client, no proxy to install |

On the relay path the model comes from `X-Private-Model` (bare ids get
`private/` prepended; default `private/kimi-k3-1-pro`). That is the model the
request is authorized and balance-checked as; the model Tinfoil actually serves
is the one inside the sealed body, which this enclave cannot read or rewrite,
so a client must seal the same model it claims (billing goes by the router's
attested model either way). A request without a seal is refused with 400
`missing_encryption`.

**Verification is offline and in here.** The pinned router (`TINFOIL_HOST` in
`tinfoil.mjs`, a measured constant: `inference.tinfoil.sh`, the same router
horse-power's candidate names) serves its own attestation document at
`/.well-known/tinfoil-attestation` for a nonce this enclave picks, fetched
through the router's tunnel. `@tinfoilsh/verifier` 2.x checks that the document
answers that nonce, the hardware quote, the Sigstore provenance of the
`tinfoilsh/confidential-model-router` release against an embedded trusted
root, and that the two measurements agree. A client that seals its own
requests gets the same document for its own nonce from
`GET /private/.well-known/tinfoil-attestation` and verifies it itself;
`/private/attestation` still relays the older bundle from `atc.tinfoil.sh`
for clients that have not moved, and nothing in here trusts it. The
verified key is cached for an hour per worker and dropped on a key-config
`422` from the router (one re-attest-and-retry, then the router's answer
passes through). A `2xx` from the router with no response nonce is refused
rather than passed on unopened. `/health` shows `tinfoil.verified` and
`measurement`, never the key.

**Never OpenRouter.** horse-power's `/enclave/authorize` answers a `private/*`
model with a single `tinfoil` candidate; `normalizeCandidates` would append the
usual OpenRouter terminal, and for a private prompt that fall would be the leak
the model exists to prevent, so `server.mjs` strips it. A private request that
arrives with no Tinfoil candidate at all is refused with 400
`model_rejected_private_path`; one whose candidate cannot be used (no key, no
tunnel, attestation failed) is refused with 502 `upstream_unreachable`, after a
`tinfoil_attestation_failed` report where that was the cause. It is not
answered elsewhere. `upstreamBinding.mjs` binds `private/` to the Tinfoil host
so horse-power cannot pair it with another provider either, and the converse,
a Tinfoil candidate for a public model, is refused too.

**Billing.** The router's usage line (`X-Tinfoil-Usage-Metrics`: a header on a
JSON answer, a trailer on a stream) carries the counts, the cached count and
the attested served model. The enclave settles `provider: 'tinfoil'` with
those; horse-power prices from the attested model and fails closed to the
dearest private rate when it is not one it knows. The client's
`X-Private-Model` claim never sets the price. A `2xx` with no usage line is
reported as `tinfoil_usage_missing`; on the relay path it still settles a
zero-count row so the request is not lost.

**Key custody.** `TINFOIL_API_KEY` arrives like every other bearer key
(`tinfoil_key_ciphertext`, KMS-gated, with the plaintext init fallback) and is
reported under `key_sources.tinfoil`. The client's own PayPerQ credential never
reaches the router: the relay swaps it for the enclave's key.

What stays with horse-power: `/private/v1/convert/file` (document conversion,
not a chat model) and the legacy `/encrypted/*` and `/tinfoil/*` aliases,
which no published client uses.
