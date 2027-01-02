# Published enclave measurements

Clients pin `PCR0` and refuse to send queries to any enclave whose attestation
document reports a different value. The KMS key policy that releases the
OpenRouter API key is conditioned on the same `PCR0`.

Rebuild from the tagged commit with `./scripts/build-enclave.sh` and confirm you
get the identical `PCR0`. If it matches, the running enclave is provably built
from this source.

## v0.120.0 (2027-01-02) — Idle upstream connections are kept for 45 seconds (#613); only listed OpenRouter server tools are forwarded, and compaction is served through OpenRouter (#614)

- Chat completions, Messages, Responses and `count_tokens` requests to upstream providers go on a dedicated keep-alive agent that keeps an idle connection for 45 seconds; Node's default agent kept one for 5. More requests skip the TCP and TLS handshake.
- A request written onto a pooled connection the upstream had already closed is sent once more on a fresh connection, instead of counting as an upstream failure. Only for a connection reset within 250 ms of sending, when no response had started and the enclave did not cancel the request itself.
- The private relay still opens its own connection per request; speech, decisions and calls to the settle host are unchanged.
- **OpenRouter's server tools are an allow-list**: `openrouter:web_search`, `openrouter:web_fetch`, `openrouter:datetime`, `openrouter:tool_search` and `openrouter:apply_patch`. Any other `openrouter:*` tool, and Anthropic's `advisor_*` tool, is dropped before the request leaves, on chat completions, Messages and Responses, with a `tool_choice` that named it. Function and custom tools are unchanged.
- **A `/v1/messages` request that asks for compaction** (`context_management` with a `compact_*` edit) goes to OpenRouter instead of to Anthropic or Respan directly. OpenRouter is a recipient of those requests. Other context edits are unchanged.
- Built on v0.119.0 (`324b9b9`) with #613 and #614. No backend prerequisite.

| | |
|---|---|
| PCR0 | `3d4823f466c4c4a329f18d2b32a7011ff5b93da65ec6d434c3ddbf9732a0d38e09cd868371ccdd90cfce5b49b095e28a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `6668e595adb405c9e81a4fd93503ca16a1c61233adff624fe5ccc66c36fdd97708890faa266b8016d44c7e03c8e7704c` |
| Source | `21c140b` |
| Build | run 53299195719 |
| Cutover | run 53299876603; fleet refresh 53300897100, Successful (13:10Z–13:27Z) |
| Previous | `405cdb1a0964e1cd3c4dbaf052e4b53501190348429a394f3934ed4980d597707394c52d33bdc8b98b219d8bb382e098` (v0.119.0) pruned |

## v0.119.0 (2027-01-01) — A request body over the size limit is answered with 413 instead of a dropped connection, and chat completions accepts 32 MB (#611)

- **A request body over the route's limit now gets `413`** with a message naming the limit, on chat completions, Messages, Responses, decisions, speech and the private relay. Until now the connection was destroyed mid-upload, so the client saw a network error. The rest of the body is read and discarded (never kept) so the answer can be delivered; the discard stops after as much again as the route's limit (32 MB at most) or 30 s, and the connection is then closed two seconds after the answer is written.
- **Chat completions accepts 32 MB**, up from 25 MB, matching Messages and Responses. The private relay stays at 25 MB.
- The `request_unreadable` report to the backend carries a `reason` where this build knows it: `too_large`, `bad_json` or `not_initialised`.
- Built on v0.118.0 (`09ae6e4`) with #611 alone. No backend prerequisite.

| | |
|---|---|
| PCR0 | `405cdb1a0964e1cd3c4dbaf052e4b53501190348429a394f3934ed4980d597707394c52d33bdc8b98b219d8bb382e098` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `6d84e0946bbdfa92cd7117d42f8833399fe0e9cb8208eee4385e3aa28df7706ad471d999ceb89f60ef53d53d8f2fab94` |
| Source | `324b9b9` |
| Build | run 53100669648 |
| Cutover | run 53101206482; fleet refresh 53102185280, Successful (06:50Z–07:06Z) |
| Previous | `f47b9226af44bedb5e433d7b856715f2fd279680374d5d19447971e91bfb9ca3825e534d186cec122631267d571b7ee2` (v0.118.0) pruned |

## v0.118.0 (2026-12-31) — Idle client connections are kept for 60 s instead of 5, and a worker remembers the token count of a message it has measured (#609)

- **An idle client connection is kept for 60 s** (Node's default of 5 s until now), advertised in `Keep-Alive: timeout=N` as the 5 s was. The value can be set per fleet in the init blob (`client_keep_alive_seconds`, clamped to 5..240).
- A connection older than about four minutes (jittered by 10%) is retired: its next response carries `Connection: close`. Each worker caps its idle connections in total and per client address; over a cap the longest-idle connection is closed. A connection with a request in flight is never closed by these.
- **A worker now keeps, for each message it has measured, a 16-byte hash and its token count**, so the next turn of a conversation counts only what is new. The hash is keyed by a random per-process salt and the caller's credential; no text is kept; an entry is written only after the backend authorized the request and is gone within 30 minutes of its last use. Nothing about it leaves the enclave except four counters on `/health` (`entries`, `hits`, `misses`, `rotations`).
- The count sent to the backend is unchanged for every request that was counted before. A request with more than 2M characters of text, which was not counted, is now counted once its earlier messages are remembered.
- `/health` gains `connections` and `count_memo`: integers per worker.
- The release workflow starts the build host's enclave with the fleet's sizing (6 vCPU, 8192 MiB, 6 workers) by default.
- Built on v0.117.0 (`36dad1a`) with #609 alone. No backend prerequisite.

| | |
|---|---|
| PCR0 | `f47b9226af44bedb5e433d7b856715f2fd279680374d5d19447971e91bfb9ca3825e534d186cec122631267d571b7ee2` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ec51aa13613c4a86d64cfbf97e52abacfee065ef600201bfb59c4fab2b71eee1117189c00fb8d84075eb3188e1dfb813` |
| Source | `09ae6e4` |
| Build | run 53017804156 |
| Cutover | run 53019559014; fleet refresh 53020883604, Successful (19:04Z–19:20Z) |
| Previous | `7afddf743fa753f4170119add47a29ecfbcfaa3bff8221fce1e485155464bc4724472039bfcef8f16fa03acef3b5564f` (v0.117.0) pruned |

## v0.117.0 (2026-12-30) — A failed provider attempt records the kind of error, the provider's request id and the rate limit spent, and the request shape counts content blocks by type (#608)

- When a provider answers 4xx or 5xx (other than 401 and 429; a 5xx body was not read before), **its error message is now tested against a fixed list of wordings** (Anthropic's, Fireworks' and Gemini's), and the name of the first that matches is recorded: `category`, one of a closed set such as `thinking_signature`, `tool_use_unanswered`, `prompt_too_long`. Until now the message was not read at all. The message is still never copied, logged or sent anywhere; what leaves is one name from the list, or nothing.
- The request path a provider writes in front of its message (`messages.1.content.0: …`) is now read as the field the error is about, rebuilt from the same closed list of request-field names as an envelope's own `param`. An envelope's own `param` is used when it has one.
- Every wording is matched only at the start of the message, after that path, so text the message quotes from the request cannot select a name.
- The category rides each `failed` candidate in the trace and the error report (`upstream_category`), re-checked against the closed set at both boundaries. Tinfoil's errors stay status-only.
- A failed attempt's response headers are read for three more things, recorded on the same `failed` candidate and so **sent to PayPerQ's backend in the trace, where none of them was before**: the provider's own id for the request (`request_id`), so a provider's support can be asked about one failure, and on a 429 the wait it asked for (`retry_after`, seconds) and which rate limit was spent (`limit`: `requests`, `input_tokens`, `output_tokens`, `tokens`). Not read for Tinfoil.
- The request shape in the trace gains **how many content blocks of each type the messages hold** (`blocks`: counts under a closed list of type names; any other type is counted as `_other`; image blocks that are not a base64 jpeg/png/webp of at most 5 MB are counted separately) and **the names in the caller's `anthropic-beta` header** (`betas`, each shaped like a beta name, at most 24). Counts and header names only; no block's content is read.
- Built on v0.116.0 (`f416bf9`) with #608 alone. Backend counterpart: PayPerQ/horse-power#1765.

| | |
|---|---|
| PCR0 | `7afddf743fa753f4170119add47a29ecfbcfaa3bff8221fce1e485155464bc4724472039bfcef8f16fa03acef3b5564f` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `7b4bb99bbc73cef393cdcfb98ea9925cf5b83e90b80503dfcd1b6a5f15bf04b8d7dbd41da05772f38b886e9966851452` |
| Source | `36dad1a` |
| Build | run 52814244082 |
| Cutover | run 52816340608; fleet refresh 52817948345, Successful (19:03Z–19:24Z) |
| Previous | `2880d29b193e25dac0f933f093aebe5afdc283909085115dc0965553095ed6502135429f4f0b3bd319cae0d7fdd50a66` (v0.116.0) pruned |

## v0.116.0 (2026-12-30) — Claude models may be served by Google Vertex AI directly, behind Anthropic (#607)

- A new provider, `vertex-claude`: `anthropic/*` models on Vertex AI's Anthropic publisher endpoint (`aiplatform.googleapis.com`, the global location), with the Google token the enclave already mints for `google/*` models. It is tried where horse-power lists it, on `/v1/chat/completions` and `/v1/messages`, streamed or not. **Google becomes a direct recipient of those requests**; until now a Claude request reached Vertex only through OpenRouter.
- The request is Anthropic's Messages body with the model named in the path instead of the body and `anthropic_version` set by the enclave. On `/v1/messages` the caller's `anthropic-beta` header is forwarded; a request naming a beta the endpoint does not take is not sent there and the next provider serves it (`unsupported_beta` in the trace, with the beta's name). On `/v1/chat/completions` no `anthropic-beta` header is sent, as for Anthropic.
- An `anthropic/*` model may reach the Vertex host only as `vertex-claude`, and a `google/*` model only as `vertex`. The candidate's path must name the candidate's own model on the global location.
- A caller's `provider.order` or `provider.only` naming `google-vertex` counts as this provider for a Claude model; a pin on a Vertex region does not. An `order` of `anthropic` then `google-vertex` counts too: the Anthropic candidate is tried ahead of this one. For every other provider the first entry of an `order` must still name it.
- Token counting (`/v1/messages/count_tokens`) is unchanged and stays on Anthropic.
- Built on v0.115.0 (`8208047`) with #607 alone. Backend counterpart: PayPerQ/horse-power#1758.

| | |
|---|---|
| PCR0 | `2880d29b193e25dac0f933f093aebe5afdc283909085115dc0965553095ed6502135429f4f0b3bd319cae0d7fdd50a66` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `3fcee93d4154ab50fb69b5f6f96dd5a011652b6d6fc25f3c2473bf25a9beb270a86c250ae4d207d65ac460ac30ce5576` |
| Source | `f416bf9` |
| Build | run 52766911953 |
| Cutover | run 52771202022; fleet refresh 52772836952, Successful (14:50Z–15:12Z) |
| Previous | `7ce93feb0652d6452a386ebf15ea7fc1b5619ea0cb68be3525066cb1f409ee0b940367aa95519f0b0d487e142dbcf158` (v0.115.0) pruned |

## v0.115.0 (2026-12-24) — A provider.only list is an allow-list of who may serve the request (#605)

- A request's `provider.only` list is honoured by a direct route when that route's provider is one of the entries. Before, every entry had to name it, so a list such as `["anthropic", "google-vertex"]` was served through OpenRouter. `provider.order` is unchanged: its first entry must still name the route's provider.
- A `provider.only` entry naming `anthropic` is served by Anthropic's own API and no longer by the Respan gateway in front of it: the list restricts who may serve the request, and a gateway is one more party than it names. `only: ["respan"]` selects the gateway. A `provider.order` naming `anthropic` is a preference and is served as before.
- A `provider.only` or `provider.order` entry naming a Vertex region (`google-vertex/us-east5`) no longer counts as the direct Vertex route, which is served from the global endpoint only. Such a request goes to OpenRouter, where the region is applied. `google-vertex` and `google-vertex/global` still do.
- Built on v0.114.0 (`029a374`) with #605 alone. Backend counterpart: PayPerQ/horse-power#1742.

| | |
|---|---|
| PCR0 | `7ce93feb0652d6452a386ebf15ea7fc1b5619ea0cb68be3525066cb1f409ee0b940367aa95519f0b0d487e142dbcf158` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `3d471412a17a18249f0f9e395c655bdfb80826ca2224761a498e8e84e6994c09ede6ddd15fd99f7910daf8d3cfa21433` |
| Source | `8208047` |
| Build | run 51468682262 |
| Cutover | run 51473505921; fleet refresh 51475013734, Successful (00:45Z–01:07Z) |
| Previous | `64f0fc0f3d4f23805714ed5055a73cc87e34321fe328f13184656508c0ebf207a10151124945f8e6c0901d246aa97308` (v0.114.0) pruned |

## v0.114.0 (2026-12-23) — Response trailers are announced only to a client that can receive them (#603); arlen-1 may be served by Abliteration AI, with Venice as its fallback (#604)

- On the routes the enclave proxies to horse-power, a response's `Trailer` header is relayed only to an HTTP/1.1 client, and not on `HEAD` or on a response with no body or a declared `content-length`. Every other client receives the same response without that header.
- `/private/v1/chat/completions` and `/private/chat/completions` announce the `X-Tinfoil-Usage-Metrics` trailer to HTTP/1.1 clients only. Any other client receives the sealed stream without it, and the request settles as usual.
- `abliteration/arlen-1` and the id it was first listed under, `venice/arlen-1`, may reach `api.abliteration.ai` or `api.venice.ai`, like the three Abliteration AI models Venice already hosts. Until now the `venice/` id could reach Venice only. **This adds a recipient for those requests**: Abliteration AI now receives them directly, where before they reached it through Venice.
- The model's sampling limits are checked before the request leaves on both routes: `temperature` above 2 or `top_p` of 0 is refused by name, as are `min_p` and `logit_bias`.
- Built on v0.113.0 (`6584ee0`) with #603 and #604. Backend counterpart of #604: PayPerQ/horse-power#1738.

| | |
|---|---|
| PCR0 | `64f0fc0f3d4f23805714ed5055a73cc87e34321fe328f13184656508c0ebf207a10151124945f8e6c0901d246aa97308` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `5366a64a006fe2762c19f00a7ac07a9b779a86aa35849cbd4cc5dd317c2ed2185ceb0ec9fc35792f13e9dd13b7dbcc0d` |
| Source | `029a374` |
| Build | run 51443108873 |
| Cutover | run 51452856789; fleet refresh 51454536962, Successful (22:44Z–23:07Z) |
| Previous | `e80e68ef56cfa30db73326c52585c757996aaba6d361e1d678e1e8f30e995997705b122953c14010844803ea9d8a5058` (v0.113.0) pruned |

## v0.113.0 (2026-12-23) — A proxied request no longer carries a `Trailer` header (#602); a sealed relay request is sent to the private router on its own connection (#599); only an origin-form request-target is proxied to horse-power (#598); an Upgrade request gets the route decision an ordinary request gets, and a forwarded handshake carries no body headers (#600); a proxied request is released when horse-power answers before its body is complete (#601)

- On the routes the enclave proxies to horse-power, a request's `Trailer` header is no longer forwarded, on ordinary requests, on Upgrade requests and on the transcription control handshake. One header fewer leaves the enclave and nothing new does. The proxy never relayed request trailers, so the header announced fields that did not follow; a request that sent it without a chunked body was not answered. Response trailers are relayed as before. Routes served in the enclave are not involved.
- `POST /private/v1/chat/completions` (and `/private/chat/completions`): the sealed request is now sent to the private router on a connection opened for that request, used by no other request and closed when the response ends. Before, it travelled on the kept-alive connection the enclave's other calls to the router use. The request now carries `Connection: close`; its body, its other headers and its recipient are unchanged, and each relay request pays one TLS handshake to the router.
- The enclave's own calls to the router (`private/*` models on `/v1/chat/completions`, speech, the attestation document and `/private/.well-known/hpke-keys`) keep their shared keep-alive connections.
- On the routes the enclave proxies to horse-power, a request or an Upgrade whose request-target is not origin-form (a path starting with `/`) is now answered `400` by the enclave and is not proxied. That covers absolute-form (`GET http://host/path`) and asterisk-form (`OPTIONS *`). Before, such a target was forwarded as typed. This narrows what leaves the enclave: such a request is no longer forwarded, and nothing is sent anywhere new.
- HTTP clients send absolute-form only to a forward proxy, which `api.ppq.ai` is not; origin-form requests, with or without a query, are proxied as before.
- Routes served in the enclave are not involved, and an absolute-form spelling of one keeps its `404`.
- A request that carries upgrade headers now gets the same route decision as one that does not: when its target is one of the routes the enclave serves, or a near-miss spelling of one, the enclave answers `404` itself and the request is not forwarded to horse-power. Before, every Upgrade other than `/ws/transcribe` was forwarded. None of the enclave's routes is upgradable. Nothing new leaves the enclave: horse-power receives fewer requests than before.
- An Upgrade to any other path (`/ws/voice`, …) is proxied as before. The handshake the enclave forwards for it is sent without a body and no longer repeats the client's `content-length`, `expect` or `trailer`; its `Connection` header is `Upgrade`, written by the enclave, instead of the client's value. `Upgrade` and the `Sec-WebSocket-*` headers pass as the client sent them.
- `/ws/transcribe` is served, refused or proxied exactly as before. The control session the enclave opens to horse-power for it no longer repeats the client's `content-length`, `expect` or `trailer` either.
- On the routes the enclave proxies to horse-power, when horse-power's response ends before the request body has reached it in full, the enclave now closes that upstream request and its connection instead of keeping them open for the rest of the body. Before, they stayed open until the body completed or horse-power closed the connection.
- The client still receives horse-power's whole response, trailers included. What is left of its request body is read and discarded in the enclave rather than forwarded, so less of that body leaves the enclave than before and nothing new does; the client's connection stays open for its next request. A request whose body is complete when the response ends is forwarded as before, and routes served in the enclave are not involved.
- Built on v0.112.0 (`34330a3`) with #602, #599, #598, #600 and #601. No backend prerequisite.

| | |
|---|---|
| PCR0 | `e80e68ef56cfa30db73326c52585c757996aaba6d361e1d678e1e8f30e995997705b122953c14010844803ea9d8a5058` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `1934b06ca49df2b51d51e38cae63b97b2433d84a3f06ec8a0fa718e8a2df4f9803d9b9f7ec7c87931c28874c0861e1a0` |
| Source | `6584ee0` |
| Build | run 51431479549 |
| Cutover | run 51433587095; fleet refresh 51435421176, Successful (21:04Z–21:21Z) |
| Previous | `f4a116b3b4bbe50240eb92e887c8e43407862a6bff9bb13f082a61b8e39ce58e71ebc19cc4820eb04a5be1e7d40e94c3` (v0.112.0) pruned |

## v0.112.0 (2026-12-23) — A proxied request body keeps its framing on every method (#597)

- On the routes the enclave proxies to horse-power, a request body is now forwarded with the framing it arrived with on every method: a chunked body is sent `transfer-encoding: chunked`, and a body with a `content-length` keeps that header even when the request's `Connection` header names it. Before, a body on `GET`, `HEAD`, `DELETE` or `OPTIONS` could be forwarded without either. Routes served in the enclave are not involved.
- Built on v0.111.0 (`a024b16`) with #597 alone. No backend prerequisite.

| | |
|---|---|
| PCR0 | `f4a116b3b4bbe50240eb92e887c8e43407862a6bff9bb13f082a61b8e39ce58e71ebc19cc4820eb04a5be1e7d40e94c3` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `97b1184beea2d8d473cbfa97a7fd8e84f751c30da733049b736ddd4a2d0da10aa07888de0034ca1503b615f081c2b2b6` |
| Source | `34330a3` |
| Build | run 51393198803 |
| Cutover | run 51394492205; fleet refresh 51396423145, Successful (17:44Z–18:06Z) |
| Previous | `095ced76d3aaf2135813fc8743879827fb6c210a6658056528f4f2b1889bad81c3e950f5f2444dc7075387d374bfa4e9` (v0.111.0) pruned |

## v0.111.0 (2026-12-23) — Tinfoil's model router is verified from the attestation document it serves; `/private/.well-known/tinfoil-attestation` relays that document to clients (#594)

- `private/*` chat on `/v1/chat/completions`, private text-to-speech and the realtime speech socket now attest Tinfoil's router from the document it serves at `/.well-known/tinfoil-attestation` for a fresh 32-byte nonce, fetched through the router's own tunnel and verified in the enclave by `@tinfoilsh/verifier` 2.1.0 against the pinned config repo `tinfoilsh/confidential-model-router`. **Nothing the enclave trusts comes from `atc.tinfoil.sh` any more**, and chat and text-to-speech no longer contact it; the only thing the new request carries is the nonce. No request content is involved.
- Bodies are sealed to the X25519 HPKE key the verified document endorses and the speech socket is pinned to the TLS key it endorses, as before. A failed fetch or verification still fails the request; there is no fallback.
- New route `GET /private/.well-known/tinfoil-attestation?nonce=<64 hex>[&enclave=inference.tinfoil.sh]`: the pinned router's document for the caller's nonce, relayed unchanged and never cached. It is what a Tinfoil SDK 2.x client fetches (`attestationRelay`) before sealing, and the client verifies it itself. Any other `enclave` value or a malformed nonce is refused with 400 before anything is forwarded; at most 8 relays run at once per worker, and a caller that disconnects frees its slot. Unauthenticated, like `/private/attestation`: **the router receives the caller's nonce and, when the caller sent them, the SDK's `Tinfoil-SDK` and `Tinfoil-SDK-Version` headers (short tokens naming the SDK), and nothing else about the caller.**
- `GET|POST /private/attestation` is unchanged and still relays the older bundle from `atc.tinfoil.sh` for clients that verify that format; the enclave itself no longer trusts or verifies it.
- The speech socket's `ready` message keeps `tinfoil.tls_public_key`. `tinfoil.bundle` is now the relayed older bundle and is present only when the certificate it names carries that same TLS key; it is omitted when `atc.tinfoil.sh` does not answer within 3 seconds. That is the longest one connection attempt waits for it, and a session makes at most two attempts (the second after a router key change). The bundle is cached for 10 minutes; after a failed fetch none is requested for 10 minutes, and after a bundle for another key none is requested for that key for 1 minute. A client that does not use `bundle` verifies the router from the relay route above and compares the TLS key.
- `@tinfoilsh/verifier` 1.1.11 is removed from the image.
- Built on v0.110.0 (`4c62853`) with #594 alone. Backend counterpart: PayPerQ/horse-power serves the same relay route on its own `/private` mount.

| | |
|---|---|
| PCR0 | `095ced76d3aaf2135813fc8743879827fb6c210a6658056528f4f2b1889bad81c3e950f5f2444dc7075387d374bfa4e9` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `e6d177b8b85ff5dca45d9b4c72da615393a5eeb1105529ec4d7d4fccc99ce7c530c03944f9e22aaf94d4a3bb838d9583` |
| Source | `a024b16` |
| Build | run 51341385726 |
| Cutover | run 51384836864; fleet refresh 51385505151, Successful (16:52Z–17:14Z) |
| Previous | `973d459e83b054b60bfdf41a49bfcaf9c5fbe5b99f6f20678c679261c27d139d1a74aa530515014890749c37c2b566a1` (v0.110.0) pruned |

## v0.110.0 (2026-12-22) — `/v1/messages` and `/v1/responses` report how the upstream ended the answer, and Anthropic's refusal category (#596)

- The settle trace's `upstream_outcome` (the upstream's finish reason, its own stop reason, a block reason, an in-band error code) was reported on chat completions only. It is now reported on `/v1/messages` and `/v1/responses` too, read from the upstream's own frames in the same way.
- A new member, `upstream_outcome.refusal_category`, carries the category Anthropic gives in `stop_details.category` when it refuses a request: one of `cyber`, `bio`, `frontier_llm`, `reasoning_extraction`, `general_harms`, `cryptanalysis`, or `other` for a value not on that list.
- **This adds data to the settle sent to horse-power** for those two routes: fixed words and a three-digit code, as chat completions already sent. No request or response text is read; the explanation Anthropic writes beside the category never leaves the enclave.
- Built on v0.109.0 (`8a9d5eb`) with #596 alone. Backend counterpart: PayPerQ/horse-power#1714. Either side can ship first; horse-power drops `refusal_category` until its change is deployed.

| | |
|---|---|
| PCR0 | `973d459e83b054b60bfdf41a49bfcaf9c5fbe5b99f6f20678c679261c27d139d1a74aa530515014890749c37c2b566a1` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `c0faa43cd4af4dcad62dc3ac8ff14f4999fd037ad9f80e464f37683cef8621b402c8176f7d0de8f5ed727dcc7be33b2d` |
| Source | `4c62853` |
| Build | run 51136808153 |
| Cutover | run 51143898281; fleet refresh 51145934658, Successful (19:19Z–19:36Z) |
| Previous | `e73ba436c2ee22f9a7a29738a5371c93fe3181725e7e45a62685bff2735d622962b0d152445cf2ca7cd645a72eaf4249` (v0.109.0) pruned |

## v0.109.0 (2026-12-22) — The PII detector is verified from the attestation document it serves, with `@tinfoilsh/verifier` 2.1.0 (#592); the settle reports the one-hour share of a prompt-cache write (#595)

- `pii_redaction: true` works again: the hosted detector's current SEV-SNP report is one the 1.x verifier cannot parse, so every such request ended in 503 `pii_redaction_unavailable`. Nothing was sent unredacted; the request failed closed.
- The detector's attestation is now the document it serves at `/.well-known/tinfoil-attestation` for a fresh 32-byte nonce, fetched through the detector's own tunnel and verified in the enclave by `@tinfoilsh/verifier` 2.1.0 (installed as `tinfoil-verifier-v2`) against the pinned config repo `tinfoilsh/confidential-pii-cpu`. **The attestation service `atc.tinfoil.sh` is no longer contacted for the detector**; the only thing the new request carries is the nonce. No request content is involved.
- The text is sealed to the X25519 HPKE key the verified document endorses, as before; a document that endorses no key in that format is refused. A failed fetch or verification still fails the request closed.
- `private/*` chat, speech and `/private/attestation` keep the 1.1.11 verifier and the ATC bundle. `@noble/curves` and `@noble/hashes` stay at 2.2.0 for every existing dependency (`overrides`); the new verifier carries its own 2.5.1.
- Claude upstreams report cache-write tokens split by cache lifetime (five minutes or one hour). The settle sent only the total; it now also sends `cache_write_1h_tokens`, the one-hour share, when the upstream reports the split.
- Read on the Messages dialect and on chat completions. A token count only; nothing about request or response content is added to the settle.
- Built on v0.108.0 (`6b9fb40`) with #592 and #595. Backend counterpart of #595: PayPerQ/horse-power#1713.

| | |
|---|---|
| PCR0 | `e73ba436c2ee22f9a7a29738a5371c93fe3181725e7e45a62685bff2735d622962b0d152445cf2ca7cd645a72eaf4249` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `1f89a2fcedf1c9a4f79c3a9773ad4e59bba7ec0c77c55631c4ed084ff421efcd0ee3464613a6228aa11a64a81b3984f4` |
| Source | `8a9d5eb` |
| Build | run 51085023610 |
| Cutover | run 51087381015; fleet refresh 51089539477, Successful (15:10Z–15:32Z) |
| Previous | `dd2f60e1d621b49dd15a24e6fc26f5887fe641dca1e8f22bc67d5f208df69cbc28f24ddf9a36c7f7b926d0d073beabe5` (v0.108.0) pruned |

## v0.108.0 (2026-12-19) — A caller's fallback models are dropped on every request, not only on free models (#585); Abliterated Large Flash v2 may be served by Abliteration AI, with Venice as its fallback (#589, #591); Fireworks takes images on its Spot route and inside `/v1/messages` tool results (#590)

- `models`, `fallbacks` and `route` are dropped before the request leaves, on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`, for every model. Until now this applied to free models only. **This removes recipients**: a request no longer reaches another model, its provider, or the moderator used for that model's lab, through a caller's fallback list.
- How the `provider` object is handled does not change. If no host can serve the request's model, the caller now gets the upstream's error instead of an answer from one of its fallback models.
- `abliteration/abliterated-model-large-flash-v2` and the id it was first listed under, `venice/abliteration-abliterated-model-large-flash-v2`, may reach `api.abliteration.ai` or `api.venice.ai`, like the two Abliteration AI models Venice already hosts. Until now the `venice/` id could reach Venice only. **This adds a recipient for those requests**: Abliteration AI now receives them directly, where before they reached it through Venice.
- The model's sampling limits are checked before the request leaves on both routes: `temperature` above 2 or `top_p` of 0 is refused by name.
- The Abliteration AI models now take up to 10 images in one request, on both routes, where the limit was 4. The provider raised its own limit; a request over 10 is still refused before it leaves.
- A request that carries an image is now admitted on the Fireworks Spot route, on `/v1/chat/completions` and `/v1/messages`, when the model takes images. Until now Spot refused every such request and Fireworks Standard or OpenRouter served it.
- `/v1/messages`: an image inside a tool result is admitted on Fireworks, Standard and Spot, under the same media types and size limits as an image in a user turn. A PDF or a tool reference inside a tool result is still admitted on Anthropic's wire only.
- **This changes the recipient for those requests**: Fireworks serves them, where OpenRouter and the host it chose did before. No new recipient is added.
- Built on v0.107.0 (`308e837`) with #585, #589, #590 and #591. Backend counterpart of #585: PayPerQ/horse-power#1629. Backend counterpart of #589 and #591: PayPerQ/horse-power#1693. Backend counterpart of #590: PayPerQ/horse-power#1696.

| | |
|---|---|
| PCR0 | `dd2f60e1d621b49dd15a24e6fc26f5887fe641dca1e8f22bc67d5f208df69cbc28f24ddf9a36c7f7b926d0d073beabe5` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `0768e062b2a9731be7b8116c31b6cbac7ecb3323c485abd2e8a7258920d4de68e1d65c27d45e6cb54018ab58b11d682c` |
| Source | `6b9fb40` |
| Build | run 50503675014 |
| Cutover | run 50504235680; fleet refresh 50505156801, Successful (15:41Z–15:57Z) |
| Previous | `3a448862be74e8c79df5822566f17e7b747eaaa244f85f398aa6eb49b1732cd7afd5eca3af99aab2fd3af03aeca82e2f` (v0.107.0) pruned |

## v0.107.0 (2026-12-17) — A request for no reasoning is served at the lowest effort the upstream accepts when the model cannot turn reasoning off (#586)

- Chat completions: a request that turns reasoning off (`reasoning_effort: "none"`, `reasoning: { effort: "none" }` or `reasoning: { enabled: false }`) for a model that always reasons is no longer refused with HTTP 400. horse-power names, per upstream candidate, the lowest effort that upstream accepts (`reasoning_off_as`: `minimal` or `low`), and the body built for that candidate asks for that effort instead. Until now such a request earned OpenRouter's "Reasoning is mandatory for this endpoint and cannot be disabled", or an `unsupported_value` from Azure OpenAI, on every attempt.
- The rewrite is per candidate, on a copy: the OpenRouter body and each direct body are built from the caller's own request, and only a candidate that carries the field has its "off" replaced. A candidate without it is sent the request as before, and an upstream that honours a true off (`reasoning_off`) still gets one.
- The field is read for the OpenRouter candidate and for direct candidates on the chat, OpenAI Responses (OpenAI, Azure OpenAI) and Bedrock dialects. Candidates on Anthropic's Messages dialect and Tinfoil (`private/*`) candidates are never rewritten, whatever they carry.
- Only an "off" is rewritten. A request that names an effort, a reasoning budget, or nothing at all goes out unchanged, and so does a contradictory `reasoning` object (`enabled: false` beside an effort other than `none`, `enabled: true` beside `effort: "none"`, or either beside a budget).
- In the `reasoning` object form, `effort` becomes the named effort and `enabled` is removed; `exclude` is kept, and a top-level `reasoning_effort` the object was shadowing is dropped with it.
- `reasoning_off_as` is read as an enum: any value other than `minimal` or `low` is ignored. It comes from horse-power's model catalog and is never derived from the request.
- The substitution is stated to the caller: the response carries `Ppq-Reasoning-Effort: minimal` (or `low`), naming the effort the request went out at on the upstream that answered. It is a response header on streamed and non-streamed answers alike, is listed in `Access-Control-Expose-Headers`, and is absent whenever the request was served as asked. A model served at such an effort may still spend, and bill, a small number of reasoning tokens.
- What leaves the enclave: one new response header to the caller, `Ppq-Reasoning-Effort`, carrying one of two fixed words from horse-power's catalog. It tells the caller only that their own "off" was sent at that effort. Nothing is added to authorize, settle, trace or error reports, and the upstream receives the same request with one reasoning value changed.
- `/v1/responses` and `/v1/messages` are unchanged.
- Either side can ship first: without the field from horse-power nothing is rewritten.
- Built on v0.106.0 (`5d4d34f`) with #586 alone. Backend counterpart: PayPerQ/horse-power#1642.

| | |
|---|---|
| PCR0 | `3a448862be74e8c79df5822566f17e7b747eaaa244f85f398aa6eb49b1732cd7afd5eca3af99aab2fd3af03aeca82e2f` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `87127b5aff8798cd735314d10a097fd61ce6b2cebe7f3b54f88c302a0e39766d02a372210a4abb84d64463b8e6f3c4a1` |
| Source | `308e837` |
| Build | run 49963720568 |
| Cutover | run 49964893284; fleet refresh 49966217579, Successful (03:24Z–03:45Z) |
| Previous | `d207b7a97b099458174afda8efd8c4533229f9f3dff3194d01bc57137f8748939d3709e42cd61462932e89e7d03e29f0` (v0.106.0) pruned |

## v0.106.0 (2026-12-16) — An upstream's 4xx is reported with the provider's error code, type and the request field it named (#584)

- When an upstream answers 4xx (other than 401 and 429), the enclave reads three machine fields of its error envelope and reports them to horse-power: the provider's own error `code` and `type` (`unsupported_parameter`, `invalid_request_error`) and the request field the error named (`param`). They ride each `failed` candidate in the trace (on settles and error reports) and the error report itself as `upstream_code`, `upstream_type` and `upstream_param`. Until now a request a provider refused said only `azure:400`, so nobody could tell which field was at fault.
- **This is new information leaving the enclave, and it is bounded to identifiers.** The envelope's `message` is never read: it can quote the request. `code` and `type` are kept only when the whole value is identifier-shaped (letters, digits, `_ . -`, at most 64 characters). `param` is rebuilt from a closed list of request-field names: indexes are dropped, and the path is cut at the first name not on the list and below any member whose members the caller names (a schema's `properties`, `metadata`, `logit_bias`, a tool call's `arguments`), so `tools[0].function.parameters.properties.ssn` leaves as `tools.function.parameters.properties._other`. Every word of a reported `param` therefore comes from the fixed list. The limit of that: a name the caller chose could still appear if it is itself one of the listed field names and sits somewhere the enclave does not know to be caller-named. horse-power learns which kind of error a provider raised and about which request field, not any value in the request.
- `private/*` models are not affected: an error from Tinfoil is reported by status only, as before.
- For OpenRouter the provider's own envelope inside `error.metadata.raw` is read by the same rules. The provider's name is not reported.
- A lab's policy code (`cyber_policy`) is left off the report of an error passed through to the caller, so the refusals horse-power counts per account stay the ones read off a direct OpenAI or Azure attempt, as before.
- A failed direct attempt's error body is now read, bounded to 16 KiB and 2 s, for every direct provider except Tinfoil (before: Abliteration AI, and OpenAI and Azure for a lab refusal); the fallback to the next upstream is unchanged. The report for an error passed through to the caller is sent once that error body has been read, or after 2 s without a reason; it is still one report, sent before the settle.
- What the caller receives is unchanged: a passed-through 4xx still carries the upstream's own message, sanitized as before.
- Either side can ship first: a horse-power without its counterpart drops the new fields.
- Built on v0.105.0 (`787f772`) with #584 alone. Backend counterpart: PayPerQ/horse-power#1614.

| | |
|---|---|
| PCR0 | `d207b7a97b099458174afda8efd8c4533229f9f3dff3194d01bc57137f8748939d3709e42cd61462932e89e7d03e29f0` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `cb1c1548c28a278116454a728d150f79bdfab77ccefa1f878ec5283d038160c21222ea92b3463b80dc9a448f73f7659e` |
| Source | `5d4d34f` |
| Build | run 49685586366 |
| Cutover | run 49686381101; fleet refresh 49687836125, Successful (01:02Z–01:24Z) |
| Previous | `3f2721bc545cc522e3a30a2608c001bb292c82b9f5461a63644141cd295589d9f2d8a6b29a81e83489e410f6a9481240` (v0.105.0) pruned |

## v0.105.0 (2026-12-15) — Fireworks Spot is served as its own provider, `fireworks-spot`, with a first-token deadline (#582)

- A candidate with provider `fireworks-spot` is now admitted. It reaches `api.fireworks.ai` with the Fireworks key the enclave already holds, on the chat-completions and `/v1/messages` paths, and only under a Spot router id (`accounts/fireworks/routers/<model>-spot`); a `fireworks-spot` candidate naming any other model is skipped. Spot is Fireworks' best-effort tier of the same models: **the recipient is unchanged**, and a request Spot refuses (`429`, `503` or any other non-2xx) is served by the next candidate, as with every provider.
- A direct candidate may carry `first_token_deadline` from horse-power (`base_ms`, `per_1k_input_tokens_ms`, `per_output_token_ms`, `assumed_output_tokens`, `max_ms`). When it does, and another candidate remains, the enclave cancels the attempt if no response headers have arrived by the deadline (clamped to 1 to 180 seconds) and tries the next candidate. Nothing has reached the caller at that point. An attempt that has started answering is never cancelled or replayed.
- An attempt dropped at its deadline is reported in the settle trace as `route.failed[{provider, class: "deadline"}]`, with no status. No request content is involved: the trace holds the provider name and the class.
- The model id a Spot answer carries (the Standard model id, or the router id on a non-streaming `/v1/messages` answer) is rewritten to the public model slug before the answer leaves the enclave, like every other wire id.
- Requests that carry an image are not sent to a `fireworks-spot` candidate.
- Built on v0.104.0 (`8c52d29`) with #582 alone. Backend counterpart: PayPerQ/horse-power#1604.

| | |
|---|---|
| PCR0 | `3f2721bc545cc522e3a30a2608c001bb292c82b9f5461a63644141cd295589d9f2d8a6b29a81e83489e410f6a9481240` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `2c48e47f4a77dfc0988420f0efaf321c6a60aea75ae0ae14b55bc65484c0cb96650a76060d08988944b3cd65478ffac5` |
| Source | `787f772` |
| Build | run 49541269800 |
| Cutover | run 49573491072; fleet refresh 49575528062, Successful (15:32Z–15:54Z) |
| Previous | `63f9249299b902b821afc77f7908657c2f2763e64f0cdb322ae77b0f7d2df6437cc0c3f3c0c05fe7fff2524fb9c2080a` (v0.104.0) pruned |

## v0.104.0 (2026-12-15) — Claude's reasoning titles are written by Claude Haiku 5.5 instead of gpt-4o-mini (#580); free-model requests drop fallback routing and upstream-run tools (#583)

- For a caller that sends `x-ppq-reasoning-titles: 1`, each paragraph of Claude's reasoning summary is now sent to `anthropic/claude-haiku-5.5` for its title, in place of `openai/gpt-4o-mini`, on every route that titles it (anthropic, respan and OpenRouter). **This changes the recipient**: OpenAI no longer receives those paragraphs. What is sent is unchanged (one paragraph, up to 1,200 characters, PII placeholders not restored, over OpenRouter on PayPerQ's key with `provider: { zdr: true }`), and OpenRouter serves Haiku 5.5 with zero data retention only on Google Vertex and Amazon Bedrock. Without the header, nothing is sent.
- The title request asks for no thinking (`reasoning: { enabled: false }`) and no longer sends `temperature`, which Haiku 5.5 rejects.
- On a free-model request (`ppq/free`, `openrouter/free`), `models`, `fallbacks` and `route` are dropped before the request leaves, on `/v1/chat/completions`, `/v1/messages` and `/v1/responses`. The request is served by the free alias only.
- The same requests no longer forward any tool the upstream runs: `web_fetch*` and every `openrouter:*` tool are dropped alongside the `web_search*` tools already removed. Function tools are untouched.
- The chat-completions settle for a free-model request now carries exactly the cost the upstream reported in `total_cost_usd`, where it always sent `0` before, as the `/v1/messages` and `/v1/responses` settles already do. No request content is involved. horse-power charges the caller for a free-model request only when that cost is above zero.
- Built on v0.103.0 (`a206745`) with #580 and #583. Backend counterpart of #580: PayPerQ/horse-power#1587. Backend counterpart of #583: PayPerQ/horse-power#1608.

| | |
|---|---|
| PCR0 | `63f9249299b902b821afc77f7908657c2f2763e64f0cdb322ae77b0f7d2df6437cc0c3f3c0c05fe7fff2524fb9c2080a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `c81a3f1490fee77e40f709df254be700c555e3affd9b0029fa16ccd4f5d8f3188552a3913d92098672c5e0cbf805bd70` |
| Source | `8c52d29` |
| Build | run 49519609631 |
| Cutover | run 49521603081; fleet refresh 49523227103, Successful (11:03Z–11:25Z) |
| Previous | `bdd3a4f66bc3251ce9f2044acc8dc5b1f04fc25a192078b19eaf8b1492e95f635566114a293035f2b2b73030041ff37d` (v0.103.0) pruned |

## v0.103.0 (2026-12-14) — Claude models can be served by Venice on its chat wire, ahead of Respan, when horse-power offers the candidate (#573); Claude turns served by OpenRouter get reasoning titles too, so a web search no longer drops them (#579)

- A new direct provider, `venice-claude`: `anthropic/*` models on `api.venice.ai/api/v1/chat/completions`, with the Venice tunnel and key the enclave already holds. **This adds a recipient for those requests**: Venice, which forwards them to Anthropic, would not otherwise see them. It is tried only when horse-power lists the candidate; Respan, Anthropic and OpenRouter stay behind it.
- Bindings: the `anthropic/` family may reach `api.venice.ai` as provider `venice-claude` only, and only under a `claude-*` wire id. The uncensored `venice` provider cannot serve an `anthropic/*` request.
- `/v1/chat/completions`: `cache_control` marks and signed `reasoning_details` entries (`anthropic-claude-v1`) are forwarded; any other reasoning echo is dropped. A request with no reasoning asked for is sent with `reasoning: { enabled: false }`. Venice's own system prompt is off and `user` is not forwarded.
- `/v1/messages`: the body is translated to the chat wire with `cache_control` kept on system, user, tool-result and tool-definition blocks, signed `thinking` blocks sent as `reasoning_details`, and `thinking` / `output_config.effort` sent as `reasoning_effort`. The answer's thinking comes back as `thinking` blocks with their signatures, and cache reads and writes are reported in `usage`.
- A request this wire cannot carry unchanged skips the candidate and is served by the next one: a forced `tool_choice`, `parallel_tool_calls: false`, `n` above 1, `response_format: json_object`, sampling penalties, `seed`, `logprobs`, a trailing assistant message, `safeguards`, `output_config.format`, a `context_management` edit other than keeping all thinking, `provider.zdr`, `data_collection: "deny"`, web search, and a `provider` pin on another provider.
- The upstream's model id is rewritten to the public slug on the `model` key only, so the same string inside generated text is left alone.
- A caller that sends `x-ppq-reasoning-titles: 1` now gets Claude's reasoning titled when OpenRouter serves the turn (`anthropic/claude-*`), not only on the anthropic and respan routes. OpenRouter serves every Claude turn with a web search, so the web app's step list lost its titles whenever search was on. **This extends an existing recipient to those turns**: each paragraph of the summary OpenRouter relays, up to 1,200 characters and with PII placeholders not restored, is sent to `openai/gpt-4o-mini` over OpenRouter on PayPerQ's key, with `provider: { zdr: true }`. Not the prompt, not the answer. Without the header, or with reasoning opted out, nothing is sent.
- Only frames OpenRouter says a Claude model served are read: when OpenRouter falls back to another model, its reasoning is never sent to the title model and goes out as it came.
- Titles go into `delta.reasoning` only. `reasoning_details` go out as they came, on these turns and on the direct routes alike: Claude's own text, and on OpenRouter its signature, so a replay still sends what Claude signed. Frames with anything else in them (the answer, citations, keepalives, the usage frame) pass through as they came, and titles are never billed to the caller.
- The stage now reads every SSE line ending (CRLF and CR, not only LF) and a `data:` line without its space, puts every title on a line of its own after a blank one (where the web app reads titles), and lets a frame that never ends pass through untitled past 1,000,000 characters instead of holding it.
- Built on v0.102.0 (`4d6da2f`) with #573 and #579. Backend counterpart of #573: PayPerQ/horse-power#1571.

| | |
|---|---|
| PCR0 | `bdd3a4f66bc3251ce9f2044acc8dc5b1f04fc25a192078b19eaf8b1492e95f635566114a293035f2b2b73030041ff37d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `6b43548fe40af2b518e4b3cbbde6ff14d86f551e2339d67ef2172e0b1294a74ca0d66072f3f7a6d5826687faf95deff4` |
| Source | `a206745` |
| Build | run 49299224473 |
| Cutover | run 49300104708; fleet refresh 49304103885, Successful (14:13Z–14:30Z) |
| Previous | `48fe7700c4ffef7896d051b9db88b9f456d8d8684a8abe09bc5d056b1fa0cc08e0b836b3f8c7aaaf639f99957fe16942` (v0.102.0) pruned |

## v0.102.0 (2026-12-11) — Claude thinking a client sends back without a signature is dropped before OpenRouter, and a failing answer counts once toward the reasoning-title breaker (#572)

- On a Claude request bound for OpenRouter, Claude thinking in an assistant turn's `reasoning_details` that carries no signature (`reasoning.text`, `anthropic-claude-v1`, as the direct routes relay it since #567) is dropped before the request leaves. Anthropic cannot verify unsigned thinking blocks, so a client replaying them could fail the turn. Blocks that carry a signature, OpenRouter's own, are kept whole. Less leaves the enclave, nothing new.
- Reasoning titles: when several paragraphs of one answer are waiting on titles and the title model fails, that answer counts once toward the worker's breaker. One answer can no longer pause titles for every answer on the worker.
- Claude turns on the anthropic and respan routes ask for `thinking.display: "summarized"` on adaptive-thinking models and relay the summary as `reasoning` and `reasoning_details` (`anthropic-claude-v1`), the shape OpenRouter sends. A caller that opts out (`include_reasoning: false`, `reasoning.exclude`) gets none, and signatures are never relayed.
- A caller that sends `x-ppq-reasoning-titles: 1` (the web app, for Claude models) gets each paragraph of that summary behind a `**Title**` line. **This adds a recipient for that reasoning**: each paragraph, up to 1,200 characters and with PII placeholders not restored, is sent to `openai/gpt-4o-mini` over OpenRouter on PayPerQ's key, with `provider: { zdr: true }`. Not the prompt, not the answer. Without the header nothing is sent.
- A title that fails or does not come within 2 s is the paragraph's opening words. Titles are never billed to the caller. `/health` counts them as `reasoning_titles` (`model` / `fallback`); counts only.
- With `transcribe_in_enclave` set in the init blob, and the enclave configured with horse-power's passthrough host and the settle secret, an Upgrade to exactly `/ws/transcribe` on the api path is answered by the enclave. Otherwise it is piped to horse-power as before. The switch is the host's and off unless set, so nothing changes until it is (#565; backend prerequisite: PayPerQ/horse-power#1560).
- When the enclave answers the route, the audio goes from the enclave to the provider only: Deepgram (`mip_opt_out=true` always), or Tinfoil's realtime endpoint, opened only to a certificate whose SPKI SHA-256 equals the TLS key in the router's verified attestation, with no fallback to Deepgram. **horse-power no longer receives the audio**: it gets a control socket over the settle tunnel carrying the client's `auth`, byte counts and `close`, never audio or transcripts.
- A client may seal the session to the enclave's attested HPKE key (`hello` / `hello_ack`, then AES-256-GCM frames both ways), and `ready` relays the Tinfoil attestation the enclave verified. `/health` reports `transcribe: { in_enclave, sessions }`.
- Built on v0.101.0 (`819de44`) with #572 alone. Backend counterpart: PayPerQ/horse-power#1565.

| | |
|---|---|
| PCR0 | `48fe7700c4ffef7896d051b9db88b9f456d8d8684a8abe09bc5d056b1fa0cc08e0b836b3f8c7aaaf639f99957fe16942` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `9f56648f274052320e7d41ed096062248fd22283da9562bc3f4ef2725a1f41c32e0dbc008a6ec43554dfcd46fe631fa9` |
| Source | `4d6da2f` |
| Build | run 48831166397 |
| Cutover | run 48836843688; fleet refresh 48839212542, Successful (17:50Z–18:07Z) |
| Previous | `50b783171ced6f86758834f70f05931508ef827e15797cecfefbd67f56dd8b828cfc96945669c276506c73e36b0c0c24` (v0.101.0) pruned |

## v0.101.0 (2026-12-11) — Serve /ws/transcribe inside the enclave, behind a switch (#565); Claude turns on the direct routes relay the reasoning summary, titled by a second model for callers that ask (#567)

- Claude turns on the anthropic and respan routes ask for `thinking.display: "summarized"` on adaptive-thinking models and relay the summary as `reasoning` and `reasoning_details` (`anthropic-claude-v1`), the shape OpenRouter sends. A caller that opts out (`include_reasoning: false`, `reasoning.exclude`) gets none, and signatures are never relayed.
- A caller that sends `x-ppq-reasoning-titles: 1` (the web app, for Claude models) gets each paragraph of that summary behind a `**Title**` line. **This adds a recipient for that reasoning**: each paragraph, up to 1,200 characters and with PII placeholders not restored, is sent to `openai/gpt-4o-mini` over OpenRouter on PayPerQ's key, with `provider: { zdr: true }`. Not the prompt, not the answer. Without the header nothing is sent.
- A title that fails or does not come within 2 s is the paragraph's opening words. Titles are never billed to the caller. `/health` counts them as `reasoning_titles` (`model` / `fallback`); counts only.
- With `transcribe_in_enclave` set in the init blob, and the enclave configured with horse-power's passthrough host and the settle secret, an Upgrade to exactly `/ws/transcribe` on the api path is answered by the enclave. Otherwise it is piped to horse-power as before. The switch is the host's and off unless set, so nothing changes until it is (#565; backend prerequisite: PayPerQ/horse-power#1560).
- When the enclave answers the route, the audio goes from the enclave to the provider only: Deepgram (`mip_opt_out=true` always), or Tinfoil's realtime endpoint, opened only to a certificate whose SPKI SHA-256 equals the TLS key in the router's verified attestation, with no fallback to Deepgram. **horse-power no longer receives the audio**: it gets a control socket over the settle tunnel carrying the client's `auth`, byte counts and `close`, never audio or transcripts.
- A client may seal the session to the enclave's attested HPKE key (`hello` / `hello_ack`, then AES-256-GCM frames both ways), and `ready` relays the Tinfoil attestation the enclave verified. `/health` reports `transcribe: { in_enclave, sessions }`.
- Built on v0.100.0 (`3547d45`) with #565 and #567. Backend counterpart of #567: PayPerQ/horse-power#1565.

| | |
|---|---|
| PCR0 | `50b783171ced6f86758834f70f05931508ef827e15797cecfefbd67f56dd8b828cfc96945669c276506c73e36b0c0c24` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `30f9feb53bba963fc5afadd4c2785072a105f5fb96488f153824f20cc197d6e911a6f9d029ac16659ab6c42b1dd11131` |
| Source | `819de44` |
| Build | run 48823877254 |
| Cutover | run 48828602813; fleet refresh 48830386844, Successful (17:05Z–17:27Z) |
| Previous | `aa330bedb1ab77f582bc1fadbc2d1dee3edaf0b6f59eceda37c58f41069ac59c865d930f4e373ab5c155d487ae647864` (v0.100.0) pruned |

## v0.100.0 (2026-12-10) — GPT turns on the direct routes ask for and relay reasoning summaries (#562); settles count OpenRouter's search tool and only the tool calls that executed (#559)

- GPT turns on the openai, azure and bedrock routes ask for `reasoning.summary: 'auto'` and relay the summary as `reasoning` and `reasoning_details`, the shape OpenRouter sends.
- Settles carry `web_search_calls`, `server_tool_calls` and the `'openrouter'` / `'unpriced'` engine labels. On `/v1/messages`, OpenRouter's search tool is counted, and only tool calls that executed are counted, with no fallback to the requested count. Counts only; no request content is involved.
- Built on v0.99.0 (`527c263`) with #562 and #559. No backend prerequisite.

| | |
|---|---|
| PCR0 | `aa330bedb1ab77f582bc1fadbc2d1dee3edaf0b6f59eceda37c58f41069ac59c865d930f4e373ab5c155d487ae647864` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ec150cc91851e0de189042b8e166a1a711cecda20dc6bad96d2c0bace97dc2420be8a0eff7acc4f297e3b5842bd42c4b` |
| Source | `3547d45` |
| Build | run 48425412385 |
| Cutover | run 48552535091; fleet refresh 48552922420, Successful (13:08Z–13:38Z) |
| Previous | `08c88d3265d0e379bbcc83d33b3249f1e213d01e5745d258133636dd4cf0c54155a4f62271cbcb868e5439f3629d7129` (v0.99.0) pruned |

## v0.99.0 (2026-12-09) — One reasoning directive on the OpenRouter leg, with a budget that fits under the spend cap (#554); the API-key spending-limit backoff is remembered like the balance one (#558)

- A request sent to OpenRouter now carries one reasoning directive. When the caller sends both `reasoning` and `reasoning_effort`, or the enclave has to fit a reasoning budget under the spend cap it applies to `max_tokens`, the two are reconciled into a single directive instead of being forwarded side by side for the upstream to refuse. When no budget fits under the cap, `reasoning_effort` is dropped with it.
- horse-power's `429 api_key_limit_backoff` at authorize (a key over its spending limit that keeps retrying) is treated as `balance_backoff` already is: remembered per credential for the `Retry-After` it names (60 s at most), answered from memory until then, and not reported to `/enclave/error`. No request content is involved; the memory holds a credential fingerprint and a deadline.
- The published record check now refuses a record that stacks pre-accepts (#553, no measured path).
- Built on v0.98.0 (`c50a194`) with #554 and #558. Backend counterpart of #558: PayPerQ/horse-power#1508, promoted after this cutover.

| | |
|---|---|
| PCR0 | `08c88d3265d0e379bbcc83d33b3249f1e213d01e5745d258133636dd4cf0c54155a4f62271cbcb868e5439f3629d7129` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `8f4bee582d7b0bddeb179474fcc8cf42a8722b73b3ca3e92ea2eb04ff5ca0cff0ccc54f78913694fb09d89e56add40c4` |
| Source | `527c263` |
| Build | run 48315554692 |
| Cutover | run 48330822637; fleet refresh 48331306817, Successful (15:02Z–15:34Z) |
| Previous | `5bd5626cdffdb49eee4ea97e9b6b9120c7b82080f8b8faf5c82643e68a73d43ccaae041b49a23d3d60f5a4d374fd8492` (v0.98.0) pruned |

## v0.98.0 (2026-12-07) — Lab moderation may screen requests bound for Google's models, using OpenAI's moderation endpoint (#555)

- `MODERATOR_LABS` now lists `google` beside `openai` for the `openai-moderation` moderator. When horse-power turns the Google policy on, the intent-bearing parts of a request bound for a `google/*` model (the open-weight `gemma` family excepted) are sent to OpenAI's moderation endpoint. **This adds a recipient for those requests**: OpenAI would not otherwise see them. The README's Lab moderation section says so. Nothing is screened for Google until horse-power sends a `google` policy; it starts in `observe`, which refuses nothing.
- A request that may reach more than one listed lab (Auto Router, fallback lists) is screened once: a policy in `enforce` is applied before one in `observe`, and among equals horse-power's order decides.
- Built on v0.97.0 (`54219a4`) with #555. Backend counterpart: PayPerQ/horse-power#1513.

| | |
|---|---|
| PCR0 | `5bd5626cdffdb49eee4ea97e9b6b9120c7b82080f8b8faf5c82643e68a73d43ccaae041b49a23d3d60f5a4d374fd8492` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `3d37027fb38a9402ff82009f6bc217ede329c8a1899ec188884da70b5e21546d223ae94edc3d0c9bf587cfdae7455769` |
| Source | `c50a194` |
| Build | run 47866052612 |
| Cutover | run 47869419990; fleet refresh 47869828000, Successful (16:42Z–17:07Z) |
| Previous | `70d4ee7a36d0295d081f85fe36821b74d97f65b8ee9a3b8d3c7ce5b744602f7f945d9dd00689066957cbad3a47d3c40d` (v0.97.0) pruned |

## v0.97.0 (2026-12-04) — Title requests are served from an allow-list of the body (#550); tool results on `/v1/messages` may carry an image, a PDF or a tool reference (#548)

- A chat-completions request carrying `x-ppq-intent: title` is rebuilt before measure and authorize: the model as named, the text of system, user and assistant messages, an integer `max_tokens` between 1 and 32, and `stream` when it is literally `true`. Every other member of the body is discarded. Authorize carries `title_rebuilt: true` for such a request, and `pii_redaction: true` on one is a 400.
- `x-ppq-intent` reaches `/enclave/authorize` from chat completions only. The Messages, Responses, count-tokens, decisions, speech and private-relay routes no longer forward it.
- `/v1/messages`: an image, a PDF or a tool reference inside a tool result is admitted on Anthropic's wire (#548).
- Built on v0.96.0 (`d09a3c0`) with #548 and #550. Backend counterpart of #550: PayPerQ/horse-power#1493.

| | |
|---|---|
| PCR0 | `70d4ee7a36d0295d081f85fe36821b74d97f65b8ee9a3b8d3c7ce5b744602f7f945d9dd00689066957cbad3a47d3c40d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `44b4f7c7655a2ed09580ada750a96ea13bceeb29ec074ce3849d24c2037f0b4ba1c986e272febeef88ffb7c97d44a311` |
| Source | `54219a4` |
| Build | run 47353451258 |
| Cutover | run 47355446053; fleet refresh 47358159058, Successful (14:59Z–15:20Z) |
| Previous | `8e04a2a0bc7b55b54389cb3dd4c80643f3435b2330152de8bfb9cb36b79598c2433621c016c976ec4081f7523b784b1a` (v0.96.0) pruned |

## v0.96.0 (2026-12-04) — Claude 4.7+ models: `temperature`, `top_p` and `top_k` are dropped before the request leaves (#545)

- Claude models from Opus 4.7 onward answer 400 to `temperature`, `top_p` and `top_k` ("`temperature` is deprecated for this model"). Forwarded as they came, such a request failed on both direct candidates and was served by OpenRouter, which drops them. The three are now removed for those models before the request leaves, on `/v1/chat/completions` and on `/v1/messages`, for a provider on Anthropic's wire (`anthropic`, `respan`). Models that still take them (Opus 4.6, Sonnet 4.6, Opus 4.5, Haiku 4.5) are untouched, and the caller's own body, which the OpenRouter fallback sends, is not changed.
- The per-model rules read a dated snapshot id (`claude-opus-5-5-20260921`) as the same model, and Fable 5.2 joins the adaptive-thinking set.
- The `/v1/messages` and `/v1/responses` relays record the request shape on the trace, as the chat route does: member names, counts and the bounded routing values listed in `trace.mjs` (`describeRequestShape`). No content.
- Built on v0.95.0 (`7db0ccf`) with #545 alone. Backend counterpart: horse-power `main` 816fbba (PayPerQ/horse-power#1483).

| | |
|---|---|
| PCR0 | `8e04a2a0bc7b55b54389cb3dd4c80643f3435b2330152de8bfb9cb36b79598c2433621c016c976ec4081f7523b784b1a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `37aa1c6739ee665fb80a4e8b3bfbbb890765d671ce18e502f4609cca8df6660cc34ed72051a851f5dbecb660680e7815` |
| Source | `d09a3c0` |
| Build | run 47300070856 |
| Cutover | run 47301448680; fleet refresh 47301763523, Successful (08:55Z–09:25Z) |
| Previous | `984c771044e673e0e3f9422c9ac67f511d6725d43ff20c47a970daf426268eee5f1fb0d3541c00663a5d442a9825344d` (v0.95.0) pruned |

## v0.95.0 (2026-12-04) — Three Claude Code request shapes on `/v1/messages` are served direct (#476)

- Claude Code sends three shapes on `/v1/messages` that the direct gate refused, so those requests were served by OpenRouter. Each is enabled by an `anthropic-beta` and is answered 400 without it:
  - a top-level `safeguards` array (beta `dangerous-tool-use-*`);
  - a message-level `output_config` on a mid-conversation `system` message (beta `per-turn-control-*`);
  - `tool_addition` content blocks (beta `mid-conversation-tool-changes-*` or `inline-tools-*`).
- **`safeguards`** is admitted for every row and dropped by the shared projection. The relay re-attaches it for a provider on Anthropic's own wire (`anthropic`, `respan`) when the caller sent the beta; without the beta the request still goes direct, with the field removed. No other direct provider receives it. `safeguard_results` reaches the caller untouched.
- **A message-level `output_config` and `tool_addition` blocks** are admitted for a provider on Anthropic's wire only, and sent as they came. Without the beta the candidate is skipped under the reason the gate gave before, and OpenRouter serves as it did. Every other provider keeps refusing both.
- The reasoning effort reported to horse-power at authorize is the last message-level `output_config.effort` when a message carries one, ahead of the request-level setting.
- The chat-completions dialect and the OpenRouter fallback are unchanged.
- Built on v0.94.0 (`80f9eee`) with #476 alone. No backend prerequisite.

| | |
|---|---|
| PCR0 | `984c771044e673e0e3f9422c9ac67f511d6725d43ff20c47a970daf426268eee5f1fb0d3541c00663a5d442a9825344d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `9ab2cb73e56b81c745230398195e026a9b2d6a8ecfce0e486fe4d022e007b8361710ae8a5ea2ad8bf409d613ebe57976` |
| Source | `7db0ccf` |
| Build | run 47220714057 |
| Cutover | run 47222163606; fleet refresh 47283036178, Successful (06:39Z–07:04Z on 2026-12-04) |
| Previous | `e12cb545a890e4535042e27b4c9e5f8e08ee47fe3a1d7ecfdb1a768cc66cb869553cb96df3bd7370a3bb19fa26fa7ce8` (v0.94.0) pruned |

## v0.94.0 (2026-12-03) — Respan's gateway as an upstream for Claude models; broader moderation refusal message (#535, #540)

- **A new upstream, `respan`** (#535): Respan's gateway to Anthropic's Messages API at `gateway.respan.ai`, with its own key, tried ahead of Anthropic first-party when horse-power offers it for an `anthropic/*` model. Anthropic direct and OpenRouter stay behind it. It is on the list of providers that receive plaintext (README, threat model).
- **Bindings.** A `respan` candidate is accepted only on that host, with that key, on the Messages wire, and with a wire id that names Anthropic as the upstream (`anthropic/claude-…`); the gateway chooses the upstream for a bare id, so a bare id is refused. `anthropic/*` models may reach the gateway as provider `respan` only, and no other model family may.
- **`disable_log: true`** is added to every request body sent to Respan, on `/v1/chat/completions` and `/v1/messages`.
- Routing receipts and traces name `respan` and `gateway.respan.ai` when it serves. New optional key `/ppq-enclave/respan-key(-ciphertext)`, reported on `/health` as `key_sources.respan`; new tunnel on vsock 9463.
- **Moderation refusal message** (#540): the text returned with `moderation_blocked` no longer names the provider or the pre-check. Status and code are unchanged.
- Built on v0.93.0 (`cc3d271`) with #535 and #540. Inert for Respan until horse-power offers the candidate (its `RESPAN_DIRECT_ENABLED`, off in production at publication).

| | |
|---|---|
| PCR0 | `e12cb545a890e4535042e27b4c9e5f8e08ee47fe3a1d7ecfdb1a768cc66cb869553cb96df3bd7370a3bb19fa26fa7ce8` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `0a79893c720877a1bcd631dfd4f35ec94fd96cdde483fb7c549dd33eb2aafd6594fc32c36a3392e75b7ea3b24d06af0b` |
| Source | `80f9eee` |
| Build | run 47122687343 |
| Cutover | run 47133943968; fleet refresh 47134744684, Successful (15:07Z–15:34Z). An earlier cutover (47118000632) for `8f19c753…` (src `76f48a2`, #535 alone) refused to swap: #540 had been built on the host meanwhile. That measurement never ran and was removed from `accepted_pcr0` in #541 |
| Previous | `fa3087e5637a43c5ab9958cbb43e599d3fcef5ed7468227544bb52668402d4da106f3ebf6d432e8ead97836620fc2778` (v0.93.0) pruned |

## v0.93.0 (2026-12-03) — Lab moderation for OpenAI's models; a lab's refusal is not replayed (#532)

- **Lab moderation (horse-power ADR 0005).** When horse-power's authorize answer carries a moderation policy for the model's lab, the enclave sends the parts of the request that state its intent (system and developer instructions, the first user message and the latest user text; never tool results, images or files) to that lab's moderator and reports the result with the settle, or with the terminal failure report when nothing settles. Today one moderator exists, OpenAI's moderation endpoint, for OpenAI's models only (`MODERATOR_LABS`, measured). Modes: `observe` (beside the request, never delays or refuses it) and `enforce` (refuses at a threshold with HTTP 400 `moderation_blocked`); a moderator that is slow, rate-limited, down or has no key never fails the request.
- **This is the first value derived from request content to leave the enclave**: a score from 0 to 1 per harm category (four decimals), `flagged`/`blocked`, the top category, and the number and total length of the parts screened. No text, no excerpt, no hash. OpenAI receives the screened parts as a separate call, including for zero-data-retention requests. See the README's "Lab moderation" section.
- **A lab's policy refusal is the answer.** A 400 from OpenAI or Azure whose error code is `cyber_policy` is returned to the caller under that code (with our own message, not the lab's) and reported with `upstream_code`; the prompt is no longer re-sent to OpenRouter. Only the code is read.
- The trace's `upstream_outcome` gains `error_type` (a closed list of lab refusal codes) and `refusal: true` when the model answered through its structured refusal field.
- The caller's `User-Agent` is forwarded to horse-power at authorize as `x-ppq-client-user-agent`.
- New optional key `/ppq-enclave/openai-moderation-key(-ciphertext)`, reported on `/health` as `key_sources.openai_moderation`; `/health` gains aggregate `moderation` counters.
- Built on v0.92.0 (`f7a6fb8`) with #532 alone. Backend prerequisite: horse-power `main` 40245b1 (PayPerQ/horse-power#1459).

| | |
|---|---|
| PCR0 | `fa3087e5637a43c5ab9958cbb43e599d3fcef5ed7468227544bb52668402d4da106f3ebf6d432e8ead97836620fc2778` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `821daf58c0bfbcef50aa8e7250d93bd7ecb7aa0723ae57214f9f37ab259bad0868eae4934a6cd7b2da9d90f794d2ff54` |
| Source | `cc3d271` |
| Build | run 47097550303 |
| Cutover | run 47100421151; fleet refresh 47100761904, Successful (11:56Z–12:26Z). Re-run 47105726832 on the same PCR0 after #537 (the cutover workflow had not delivered the moderation key to the single box); fleet refresh 47105979413, Successful (12:28Z–12:49Z) |
| Previous | `e1ed90b20c1cda1dfdbad4f52b567bdffc25bdce1831e8c7569e45e5aacd261dc97c99b7947433f2fabdda3ae30c5fa3` (v0.92.0) pruned |

## v0.92.0 (2026-12-01) — ElevenLabs speech: `optimize_streaming_latency` no longer sent (#526)

- `POST /v1/audio/speech` no longer adds `optimize_streaming_latency` to the ElevenLabs request. ElevenLabs refuses the parameter on `eleven_v3_conversational`, `eleven_v4` and `eleven_v4_turbo`, which could not be served; they now are.
- Built on v0.91.0 (`d4de321`) with #526 alone.

| | |
|---|---|
| PCR0 | `e1ed90b20c1cda1dfdbad4f52b567bdffc25bdce1831e8c7569e45e5aacd261dc97c99b7947433f2fabdda3ae30c5fa3` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `4cf00851d1cc968ecb0afd892758a261f20d74a3121e0b3d9307f2f6082c71da796d21c8fffe0cee9459a67c39e45a56` |
| Source | `f7a6fb8` |
| Build | run 46642471354 |
| Cutover | run 46647983911; fleet refresh 46648355073, Successful (12:48Z–13:09Z) |
| Previous | `1786f69ec95c3d292b806c7c8acea8b1065c605dca417e4a4de67fffd8588547cd2d1553a99b61515051e5aa956dfd71` (v0.91.0) pruned |

## v0.91.0 (2026-12-01) — OpenRouter routing preferences absorbed on single-route models; refusals name the member (horse-power #1438 / #524)

- For models with one route (`abliteration/*`, `venice/*`), a caller's OpenRouter `provider` object no longer refuses the request when it holds only routing preferences: `sort`, `allow_fallbacks`, an `order` whoever it names. Constraints the route cannot promise are still refused, under the member's name (`provider.max_price`, `provider.require_parameters`, `provider.data_collection`). Every other row is unchanged.
- A direct-only refusal's error report carries the upstream's own error `upstream_code` and `upstream_param` when Abliteration AI's error envelope was read. Identifiers only; the message never leaves.
- The `/v1/messages` translation drops a tool definition's `defer_loading` hint instead of refusing the request.
- Built on v0.90.0 (`8db820c`) with #524 alone.

| | |
|---|---|
| PCR0 | `1786f69ec95c3d292b806c7c8acea8b1065c605dca417e4a4de67fffd8588547cd2d1553a99b61515051e5aa956dfd71` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ef870cbace9d596fe6a970913e3244bb9754f43c0830f4011fc8bf2aa2359bdcff971fe6fa36e0c9e64459924feb9592` |
| Source | `d4de321` |
| Build | run 46618918891 |
| Cutover | run 46628137650; fleet refresh 46628397038, Successful (10:37Z–11:06Z) |
| Previous | `e1837035873a156a05d24475d9ad1dfc3308e91a619bbb40e4bf1293685929112588247356029b695a76aec5dc645699` (v0.90.0) pruned |

## v0.90.0 (2026-11-30) — Gemini per-end-user identifier on both legs; `provider.require_parameters: false` absorbed (#516, #479)

- Vertex direct: the per-end-user `safety_identifier` rides `metadata` on the compat body instead of a top-level `labels`. OpenRouter: `user` is set on a `/chat/completions` body that may be served by Gemini (`google/*` except gemma, `~google/*`, the Auto Router), as it already is for OpenAI.
- Direct eligibility absorbs `provider.require_parameters` when it is exactly `false`; `true` still bails.
- Built on v0.89.0 (`e8cc3b7`) with #479 and #516.

| | |
|---|---|
| PCR0 | `e1837035873a156a05d24475d9ad1dfc3308e91a619bbb40e4bf1293685929112588247356029b695a76aec5dc645699` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `229b5fd36a19fd050ad245127d18e4bb0950b0a241a9d34ad7bb7494d97956745eeea9bbab604531d5b06b00d7663f55` |
| Source | `8db820c` |
| Build | run 46398810185 |
| Cutover | run 46400337010; fleet refresh 46400654180, Successful (10:39Z–10:56Z) |
| Previous | `1edb5dd2…` (v0.89.0) and `1683d9a0…` (v0.88.0) pruned |

## v0.89.0 (2026-11-27) — Routing receipts on /v1/messages and /v1/responses (#517)

- `/v1/messages` and `/v1/responses` carry the routing receipt `/v1/chat/completions` carries: SSE comment lines ahead of the first frame on a stream, the two signed headers on a JSON answer and on a refused upstream status. `served_model` is the first model the upstream's answer named.
- Built on v0.88.0 (`e3f4459`) with #518 alone.
- Recorded with v0.90.0: it ran from 2026-11-27 to 2026-11-30 and was superseded before its own entry was published.

| | |
|---|---|
| PCR0 | `1edb5dd23f1f08133254bd7b4a64ba377c0560fca419ef9aaa33fcd3e23a60efa941fdc69ac5c19a15bebbea8e0d9370` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `b2708ecc925625f1bfedc5d6d649fe29dd16b95fdc4e28abccec39a76eafcb0786f80d85ea85499a621bdae4937e46cc` |
| Source | `e8cc3b7` |
| Build | run 45990956066 |
| Cutover | run 46006747158; fleet refresh 46006989449, Successful (13:33Z–13:54Z) |

## v0.88.0 (2026-11-26) — Abliteration AI serves /v1/messages; `thinking` on chat is forwarded, not refused (horse-power #1407 / #512)

- `/v1/messages` for `abliteration/*` models is served by Abliteration AI first, through the chat translation Venice already had, with Venice behind it. Until this, the relay skipped it as `endpoint_not_served_direct` and Venice served every such turn. On that endpoint too, a safety refusal is not sent on to the next upstream, and a response is read to its end (bounded) when the client leaves.
- `thinking` on chat completions is accepted for `abliteration/*` and `venice/*` rows instead of refused. Abliteration AI receives it in the shapes it takes (a boolean, or `{type: enabled|disabled}`; a budget is removed, `adaptive` sends nothing); Venice rows drop it.
- Built on v0.87.0 (`54aa2e6`) with #512 alone.

| | |
|---|---|
| PCR0 | `1683d9a02eef73663cf5e3c2cb596fb42b69c06c569e96c3fbb193e6e73d4306f799bdf50de5a5389afbc0e8bc317e80` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `055078fda6be88ab1b4369574d94238b4d26dbc75597f932a13d3ac0f27c88bf6788ead1c2bd5aca220ebd322da0e83f` |
| Source | `e3f4459` |
| Build | run 45824458563 |
| Cutover | run 45828230527; fleet refresh 45828482608, Successful (13:22Z–13:53Z) |
| Previous | `14deda0d…` (v0.87.0: ran on the fleet 11:46Z–13:22Z, superseded before it was published as current) and `781444c01d9b8f8ac28d5aa11bb4d0fbbc1dfd9d543a37f9bcc5221ed6c42866bf35d7d543424d2633cf13621ceded75` (v0.86.0) pruned |

## v0.87.0 (2026-11-26) — Error reports say why a direct-only model refused a request (#510)

- A direct-only refusal's error report (`model_rejected` for a 400, `upstream_unreachable` otherwise) carries `reason`, a closed token (`UNMAPPABLE_FIELD`, `CONTENT_POLICY`, `UPSTREAM_RATE_LIMITED`, ...), and `field`, the name of the request field it was about when the skip names one. Content-free; the refusal the caller receives is unchanged.
- Built on v0.86.0 (`cc2a083`) with #510 alone.

| | |
|---|---|
| PCR0 | `14deda0d1417c2c88b1f59886866e8af61f9b9a872390fa9fbef2d55c60090ea44bb4046ceac1e458432055af19f1b16` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `936160c2f8e4fb3f252233a59e0b71dc5e00e0559734f4bb5490bb22f2186ad7b992360137ec64167f7f2cb6e21ebc10` |
| Source | `54aa2e6` |
| Build | run 45804038246 |
| Cutover | run 45808678127; fleet refresh 45808916915, Successful (11:15Z–11:46Z) |
| Previous | `781444c0…` (v0.86.0) |

## v0.86.0 (2026-11-25) — Abliteration AI web search; an aborted Abliteration AI turn is read to its end (horse-power #1399 / #507)

- Web search on `abliteration/*` models is served by Abliteration AI itself: the `web` plugin or the web-search server tool is sent as `web_search_options`, and the searches the provider reports (`usage.server_tool_use.web_search_requests`) ride the settle as `web_search_calls`. A `web` plugin with `enabled: false` asks for no search. A fallback turn is still searched by Venice.
- When the client disconnects from an Abliteration AI response, the enclave no longer cancels the upstream: it reads the response to its end (at most 10 minutes), writes nothing, and settles the usage the provider reports. Measured on 2026-11-25, this provider bills a request in full once accepted, whatever happens to the connection. Every other upstream is cancelled as before.
- Built on v0.85.0 (`b7e2516`) with #507 alone.

| | |
|---|---|
| PCR0 | `781444c01d9b8f8ac28d5aa11bb4d0fbbc1dfd9d543a37f9bcc5221ed6c42866bf35d7d543424d2633cf13621ceded75` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `86fa247811bff3b8c9d011f64d9e42becb1ef1e102886866f555be8d4f2d29503b5de648123cc425e5acff120dafaea5` |
| Source | `cc2a083` |
| Build | run 45663246444 |
| Cutover | run 45669426534; fleet refresh 45669705430, Successful (17:54Z–18:18Z) |
| Previous | `26642a58f15f7fcc63ac33ffe8989c338ecd9e36e45ef802bbd6218ffc4dca5d2a9cee5d928cb9f80cc2f9b3a75ff07a` (v0.85.0) pruned |

## v0.85.0 (2026-11-24) — Azure OpenAI as a direct upstream for openai/ models (horse-power #1384 / #504)

- New provider `azure`: GPT models deployed on the Foundry resource are reached over the Responses API at `/openai/v1/responses`, using the existing Foundry tunnel and key. No new host, key or boot change.
- The `openai/` family is served on the Foundry host only by an `azure` candidate, and an `azure` candidate's upstream model must be an OpenAI model id.
- Built on v0.84.0 (`40e086e`) with #504 alone.

| | |
|---|---|
| PCR0 | `26642a58f15f7fcc63ac33ffe8989c338ecd9e36e45ef802bbd6218ffc4dca5d2a9cee5d928cb9f80cc2f9b3a75ff07a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `8c8895ea468828bcd88349f1a8597bff3f8685a40f5a812982de292e7a0b9a3a27a6825c1d9670860bf6f41e79b43a37` |
| Source | `b7e2516` |
| Build | run 45431899769 |
| Cutover | run 45465516766; fleet refresh 45465971509, Successful (19:10Z–19:32Z) |
| Previous | `b3044673…` (v0.84.0: ran on the fleet 2026-11-23 22:01Z – 2026-11-24 19:10Z, superseded before it was published as current), `111b3934…` (v0.83.0), `a0a432e8…` (v0.82.0) and `28a66aa9…` (accepted only, #493) pruned |

## v0.84.0 (2026-11-23) — Vertex per-end-user safety label (horse-power #1376 / #501)

- Direct Vertex chat requests carry `labels.safety_identifier`: the same per-end-user identifier sent to OpenAI, cut to Vertex's 63-character limit. Vertex candidates only; nothing is sent without the identifier secret.
- Built on v0.83.0 (`3770114`) with #501 alone.

| | |
|---|---|
| PCR0 | `b30446735a947c0dafac894598f19512a968a25834bdc29bed32bbd55d8c655f13a1d1e205a0402860f7b915b342633e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `5a020580e6a4a59f139f9f396753ea6656190c908e3e6f24e36d74c0c74d4d174418db3580db6230c6d8aa5c6717ebe9` |
| Source | `40e086e` |
| Build | run 45269132095 |
| Cutover | run 45270109503; fleet refresh 45270651625, Successful (21:39Z–22:01Z) |
| Previous | `111b3934…` (v0.83.0: ran on the fleet 20:27Z–21:39Z, superseded before it was published as current), `a0a432e8…` (v0.82.0) and `28a66aa9…` (accepted only, #493) pruned |

## v0.83.0 (2026-11-23) — Abliteration AI as a direct upstream; a system entry in messages[] for venice/* (#496/#498, #493)

- Abliteration AI (`api.abliteration.ai`) is a direct upstream: provider binding, key (`/ppq-enclave/abliteration-key`), tunnel on vsock 9462, and exact-id bindings for `abliteration/abliterated-model`, `-large-flash` and `-large-v2`. The two older `venice/abliteration-abliterated-model-large-*` ids are still accepted. For the two models Venice also hosts, Abliteration AI is tried first and Venice is the fallback.
- A failed 4xx from this provider is read to tell its safety filter (a 400 to the caller, never retried on Venice) from a permission or account error. Every direct-only 400 refusal now reports `model_rejected` as terminal, so the authorize hold is released.
- The model's own request rules (`min_p`, `logit_bias`, sampling ranges, a `tool_choice` with no tools, 4 images per request, one token limit) apply on the Venice route to the two hosted models as well, since Venice passes those requests on (#498).
- Also the first published image with #493: `/v1/messages` translates a system entry in `messages[]` for `venice/*`. Its own image, `28a66aa9` (src `928fcb0`), ran on the fleet from the morning of 2026-11-23 as an accepted measurement and was never made current.

| | |
|---|---|
| PCR0 | `111b3934ba64a6ef1272773f2e37a0947b39d259d8847fef9ef1906d361f6c41ff8d4fd3f7b8f01254f9d81acd6e6bcf` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `d25f245f303b302444b0e138232b4bd8aaa0ef98ca358fc079d72def7fab51318982d45eb2d65287d34a5c9ab11301d1` |
| Source | `3770114` |
| Build | run 45251142405 |
| Cutover | run 45253646748; fleet refresh 45253934078, Successful (19:55Z–20:27Z) |
| Previous | `a0a432e86c645fbdf81d351d0b25ae47e9de6d988cf7094c5df8210a1cd9c7c9aa5a80c658d6f224d26f5ad11813b447` (v0.82.0) and `28a66aa97f4fa83d8ab9a8cf2d5bc7d8faa1a0a48d66eef281dad4b582d53e72d0c8df66a9b9b0fdce23c4420f490742` (accepted only, #493) pruned. `78775484…` (#496 alone) was pre-accepted in #497 and removed in #499 without ever being deployed |

## v0.82.0 (2026-11-20) — OpenAI safety identifier on aliases, the Auto Router and fallbacks (horse-power #922/#490)

- `mayReachOpenAi` decides where the per-end-user identifier is attached: `openai/*` (not gpt-oss), `~openai/*`, `openrouter/auto*`, and any `models[]` or `fallbacks[]` entry matching those. Chat sends `user`, Responses `safety_identifier`, and `/v1/messages` now sends `metadata.user_id` and drops a caller's top-level `user` / `safety_identifier`. Before this, alias and Auto Router requests went out unidentified.

| | |
|---|---|
| PCR0 | `a0a432e86c645fbdf81d351d0b25ae47e9de6d988cf7094c5df8210a1cd9c7c9aa5a80c658d6f224d26f5ad11813b447` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `71316d65f9c7d5d741a739e035519b258976b70977c8961b339f7bba369aa83758a4815a98ca840d0fb64e1bc899663f` |
| Source | `9d932a0` |
| Build | run 44730632577 |
| Cutover | run 44733855245; fleet refresh 44734091099, instance refresh Successful (12:23Z–12:44Z) |
| Previous | `a254db15e83b4587a8c4f1944a1227f3e81f4d8ed68d17703bcf89dc098d450dd60354e315eaf0074b4dd025dd1fa9e0` (v0.81.0) pruned |

## v0.81.0 (2026-11-19) — reasoning off on rows hp marks `reasoning_off` (horse-power #1343/#484)

- `candidateToRow` copies a literal `reasoning_off: true` from an `/enclave/authorize` candidate to `row.reasoningOff`. On such a row a bare `reasoning: {enabled: false}` projects as `reasoning_effort: 'none'` instead of bailing to OpenRouter. Combined with an effort or budget, or on a row without the flag, it still bails.

| | |
|---|---|
| PCR0 | `a254db15e83b4587a8c4f1944a1227f3e81f4d8ed68d17703bcf89dc098d450dd60354e315eaf0074b4dd025dd1fa9e0` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `df313de33230895dd6e6b7a219c44c706eba19d3b7067c69c28d1b96657fe54d4c1ac41748fbfaff34c6d9878f4e0a02` |
| Source | `0cdbaca` |
| Build | run 44503336287 |
| Cutover | run 44505666929; fleet refresh 44506234681, instance refresh Successful (started 10:38Z) |
| Previous | `f368eaed6c5feca0acc0f0e8a8d3ab5791e396e2d2602629cb280aa9f590987bf722add9a216dec292cea5bea100dd54` (v0.80.0) pruned |

## v0.80.0 (2026-11-18) — Venice on /v1/messages by translation (#480/#481)

- The Messages relay serves a `venice/*` candidate direct by translating to Venice's chat wire (`chatMessages.mjs`): the projected Messages body becomes a chat payload that runs the chat route's own gate, projection and Venice shaping (now one shared `buildChatDirectBody`), and the chat SSE / JSON answer comes back as Anthropic SSE / Message with usage in the additive convention. Before this every `venice/*` request on `/v1/messages` was refused ("not available on this endpoint"). Web search on these models stays refused on this endpoint.
- `venice` joins the trace's route providers (its chat-route traces carried no `route.chosen`).

| | |
|---|---|
| PCR0 | `f368eaed6c5feca0acc0f0e8a8d3ab5791e396e2d2602629cb280aa9f590987bf722add9a216dec292cea5bea100dd54` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `aa53541489e05cdbc7fc16bb5ca35582b25f8e6ab0edee35959523ecc9963fe7d88e299f7b7361e8a354f06c983c62ba` |
| Source | `cd7bf8a` |
| Build | run 44367452164 |
| Cutover | run 44370569241; fleet refresh 44370904898, instance refresh Successful (started 18:40Z) |
| Previous | `07cb03ca95c9c68e878e8946c991b9838d1f3f91ffd5d564bba3a00cde5a5bfc363c797fe857b72849d1aca77cc069a5` (v0.79.0) pruned |

## v0.79.0 (2026-11-16) — Anthropic first-party direct on /v1/messages (#450/#472)

- The Messages relay tries an Anthropic first-party candidate before OpenRouter: the candidate's own `/v1/messages`, the projected body as is, `x-api-key` with the caller's `anthropic-version` (the pinned default only when none was sent), and Anthropic's dated model echo rewritten to the public slug. OpenRouter stays the fallback.

| | |
|---|---|
| PCR0 | `07cb03ca95c9c68e878e8946c991b9838d1f3f91ffd5d564bba3a00cde5a5bfc363c797fe857b72849d1aca77cc069a5` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `4ec781ce81950b1211a86b8deb52c65453629f7907d2cf0899317dd7e21799b07101045c2e2473eeeb0421280c72fbdd` |
| Source | `d095131` |
| Build | run 43874467840 |
| Cutover | run 43876142487; fleet refresh 43876401614, instance refresh Successful 13:59Z |
| Previous | `56fe9759cedad19f8117145793d128294ee1e47c11a10c29d62ac1664b4a5bb749fde4ab67db29c992e99246242f9198` (v0.78.0) pruned |

## v0.78.0 (2026-11-15) — upstream_outcome on the trace (#468/#469; horse-power #1306/#1308)

- The chat relay reads how the upstream ended the answer from the structure of the provider's own frames (finish reason, native/stop/block reason, in-band error code and provider slug; never the error's message) and reports it as `trace.upstream_outcome`.

| | |
|---|---|
| PCR0 | `56fe9759cedad19f8117145793d128294ee1e47c11a10c29d62ac1664b4a5bb749fde4ab67db29c992e99246242f9198` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `cb529843d343204c410a772f11051f289ad74d6b269ea1b59491775d874cc12e11522fe071b8f141d2e9bccdd9c21a80` |
| Source | `919ef19` |
| Build | run 43747489624 |
| Cutover | run 43748006441; fleet refresh 43748486396, instance refresh Successful 19:14Z |
| Previous | `b8c35683ecc4f0c4724a1a341e290ebae7bc70507bb614912b7fdafe068072ed318cec081db9426757103dcc1c92d2b9` (v0.77.0) pruned |

## v0.77.0 (2026-11-15) — request_shape safety_settings + sampling knobs, provider account errors → 503 (#465 / #461; horse-power #1303 / #1299)

- `describeRequestShape` reports Gemini `safety_settings` as a `{category: threshold}` map (fixed category order, enum values only) plus `temperature`, `top_p` (two decimals) and `max_tokens` (exact integer); out of range is dropped.
- An upstream provider refusing PayPerQ's own account (402, billing-marked 4xx) is served as a 503, never relayed as the provider's 402.

| | |
|---|---|
| PCR0 | `b8c35683ecc4f0c4724a1a341e290ebae7bc70507bb614912b7fdafe068072ed318cec081db9426757103dcc1c92d2b9` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `fa1823bcb376b26cefc642bce4a0e30111a89dab96a459a3612ba1e1f3e8b606eb59ae60892b7532bbb099e56d86d483` |
| Source | `83e226d` |
| Build | run 43704087687 |
| Cutover | run 43704867734; fleet refresh 43706504813, instance refresh Successful 11:23Z |
| Previous | `5375a93819ff366935f0a4f55e1ed23110552f2da74c8dbeb5acb420ff9aa7a8f4d01905e011504ba523e3ebb3b29e9d` (v0.76.0) pruned |

## v0.76.0 (2026-11-14) — data_collection carried, service_tier on settle, Vertex Gemini 400s absorbed, translator error labels, web_search alias, Claude suffix parity (#459/#460; horse-power #1294)

Built from `43ae9c0` by CI run
[43598738039](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43598738039).
One squash since v0.75.0 (#460).

- **The caller's `provider.data_collection` rides to OpenRouter like `zdr`**
  on the chat path, the directive replace, the hard pins and the relays
  (`routing.mjs`, `hardProviderPin.mjs`). Previously dropped.
- **`service_tier` is reported on settle** from the OpenRouter usage chunk,
  streamed chunk or head field (`cost.mjs`, `server.mjs`), so horse-power
  can bill Google's Flex tier at Flex.
- **Vertex direct, Gemini 3.8+/4**: `frequency_penalty` / `presence_penalty`
  are dropped (Vertex 400s on them) and a `thought_signature` sentinel is set
  on unsigned assistant tool calls when a tool result is the last turn
  (`upstreams.mjs`).
- **Translator errors** (`ResponsesToChatSse`, `MessagesToChatSse`) read the
  nested `error.message`, label by the upstream that answered, and expose
  `failed` so a translator-fatal stream settles as `upstream_error`.
- **#429**: the neutral `web_search` tool is normalised to the OpenRouter alias
  before routing, so Auto-mode search on non-Anthropic models takes the Exa
  plugin on this path as on horse-power. A caller's own `web_search`
  function keeps its forced `tool_choice`.
- **Claude routing suffixes** (`:nitro` / `:floor` / `:exacto`) relax the
  Anthropic → Vertex order while keeping Bedrock excluded, matching
  horse-power.

Decisions, speech and every non-chat route are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `5375a93819ff366935f0a4f55e1ed23110552f2da74c8dbeb5acb420ff9aa7a8f4d01905e011504ba523e3ebb3b29e9d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `f8514bb837062a9aa73d0501551b41549bb975a926ddf43a5f52c72f22ea11b8236fc54483fdc88a4be11c5eb5c39f8b` |

## v0.75.0 (2026-11-13) — Tinfoil `cost_usd` forwarded on settle; Claude routed off Amazon Bedrock (#455/#456; horse-power #1292)

Built from `ea20ad8` by CI run
[43502486233](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43502486233).
Two squashes since v0.74.0 (#455, #456).

- **Both Tinfoil settle paths carry `tinfoil_cost_usd`**, the router's own
  price for the answer parsed from its usage line (`tinfoil.mjs`,
  `server.mjs`, #455). Absent when the line carried none or on a counted row
  after a client abort; a blank or malformed `cost_usd=` is "not reported",
  never a $0 price. horse-power bills from it when present and alerts when
  it drifts from the rate table (horse-power #1292).
- **Claude is routed Anthropic → Vertex → OpenRouter with Bedrock excluded on
  every path** (`routing.mjs`, #456). The credit grant behind the Bedrock
  BYOK pin is spent, and its `allow_fallbacks: false` turned a Bedrock outage
  into hard 503s; Claude now defaults to `order: ['anthropic','google-vertex']`
  with `amazon-bedrock` ignored and fallbacks on, and `amazon-bedrock` joins
  `venice` in the platform-wide exclusion. The Messages/Responses relays apply
  the same exclusions and order.

Chat on other routes, decisions, the Messages/Responses relay and speech are
otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `bd2b83aef6f4d50c5c090e30e969101ba0bc0ea4c1696f0c6b19b25a5176fe2773143805bacf36808766c56f5de85c10` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `3551cc633456cc72b9968bfb8047c3f51775270b92fbac63574d5919b046fb416fc6229820ddae44cb030e3a9ec5b69f` |

## v0.74.0 (2026-11-13) — non-streaming chat on direct routes: streamed from the upstream, kept alive, assembled; status line held only while it is free (#411/#449)

Built from `eda3619` by CI run
[43483459349](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43483459349).
One squash since v0.73.0 (#449).

- **A non-streaming `POST /v1/chat/completions` served by a direct upstream is
  asked for as a stream**, run through the stream pipeline and assembled into
  one `chat.completion` (`chatJson.mjs`). While it generates the enclave
  writes one space every 20 s (`NONSTREAM_KEEPALIVE_MS`), so the NLB's 350 s
  idle timeout no longer drops a long answer that was then billed in full and
  delivered to nobody (#411).
- **The status line of an assembled answer commits at the earlier of
  body-whole or first keepalive.** A failure inside that window is a 502 with
  the chat error envelope; after it the 200 is out and the envelope is the
  body. Both settle as failures. The #396 hold for a translated JSON body is
  unchanged.
- **A stream's status line is flushed at upstream headers** (`flushHeaders`),
  not with its first frame.
- A client that hangs up while the upstream's headers are pending cancels
  that request; one that hangs up mid-generation cancels it and settles what
  was generated. `trace.streaming` is the caller's `stream === true`.

OpenRouter-served requests, decisions, the Messages/Responses relay, speech
and the Tinfoil Class A relay are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `a274d53ce9a8e006ed30ba8bcf683fc6c1b8d68f43dfcb66d3c8fc12cf3e356ce8d13ca2282a367e642b96f47f3ec457` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `0f3eda4c6f984f9cf1a3393073cc034698efe5491f9e783b748106b6b9984402fa0d554108e677b5fd174ada58ce8d07` |

## v0.73.0 (2026-11-13) — Claude + `response_format: json_schema` pins Anthropic direct instead of Bedrock (#445/#446; horse-power #1276/#1277)

Built from `d47912c` by CI run
[43433057393](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43433057393).
One squash since v0.72.0 (#446).

- **A non-Fable Claude request carrying `response_format.type === 'json_schema'`
  is routed `{ order: ['anthropic'], allow_fallbacks: false }`** (`routing.mjs`,
  #446) instead of the terminal Bedrock pin. OpenRouter's Bedrock endpoints do
  not serve structured outputs, so under the no-fallback pin every such
  request was a 404 "No endpoints found". `json_object`/`text` keep the
  Bedrock pin; the plugin, web-search and Opus 5 branches keep precedence and
  are unchanged. Mirrored in horse-power `services/chatPayload.ts` (#1277).

Chat, decisions, the Messages/Responses relay, speech and the Tinfoil relay
are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `3ef8468bfeafb86689d2d0117773be96594f350e41b9743e6cb4f8c749c0d36011be751e0a9191acb57c8e495aaa8472` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `53f1b30d5b154b9ead6c2c915e8b21c47e4c7e15f88ba0f7c8d9e2f7ef5c6dc2d81e1c6ebe0150860172b3847f28ca11` |

## v0.72.0 (2026-11-13) — direct Vertex path carries `reasoning_effort` as `thinking_level` (#441/#442; horse-power #1263/#1264)

Built from `1019985` by CI run
[43395767594](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43395767594).
One squash since v0.71.0 (#442).

- **A Gemini request with `reasoning_effort` stays on the direct Vertex route**
  (`upstreams.mjs`, #442). v0.70.0 sent `thinking_config.include_thoughts`
  beside the client's `reasoning_effort`, which the Vertex compat surface
  refuses ("Expected one of either `reasoning_effort` or custom
  `thinking_config`; found both"), so every effort-bearing Gemini request
  400'd on the direct attempt and fell back to OpenRouter. Now an effort of
  `low`/`medium`/`high` travels as `thinking_config.thinking_level` with
  thoughts on and the top-level field leaves the wire; any other effort, or
  any effort on a Gemini 2.x wire model, keeps the top-level field and sends
  no `thinking_config` (the pre-v0.70.0 shape). Mirrored in horse-power
  `services/directProviders/vertexAdapter.ts` (#1264).

Chat, decisions, the Messages/Responses relay, speech and the Tinfoil relay
are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `45f34ae15b60d8ffe2df6d132e27a9d5182b9b8c22a3c1d149d515a6c8d03f599110d0add62cd2c2cb073936bc29463e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `15d7f4714391f4b8eba0f5b7bbc76083cb63270f667d177a7742895cf18820e7996c09bc0f5f164629ce189aa84b430c` |

## v0.71.0 (2026-11-12) — native web-search call cap on openai/*-pro; `provider.data_collection` absorbed on the direct route (#427/#430, #436/#438; horse-power #1254, #1262)

Built from `5058951` by CI run
[43278511481](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43278511481).
Two squashes since v0.70.0 (#430, #438). A build of #430 alone (`600a46c4`,
pre-accepted as #437) was superseded before its cutover ran and never served.

- **Native web-search tool calls are capped at 5 on `openai/*-pro` models**
  (#430; horse-power #1254). See that PR for the shape.
- **`provider.data_collection` no longer costs the direct route**
  (`eligibility.mjs`, #438). `'allow'` is absorbed on any row; `'deny'` on a
  ZDR row or a row whose provider is in `DATA_COLLECTION_DENY_PROVIDERS`
  (fireworks, vertex, anthropic, bedrock, openai — the providers OpenRouter
  itself routes to under `deny`). Any other value still bails. `provider` is
  still never forwarded. Byte-synced with horse-power
  `services/directProviders/eligibility.ts` (#1262).

Chat, decisions, the Messages/Responses relay, speech and the Tinfoil relay
are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `509e904649e6bedea2b267e20c3b262e6436dd076b4ff7934d67bf252245ad52b611f98f47f79f982188873726f15e51` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `b4aeaeaf4ba917d6d301d36088ec7f75650d893fb7eb18f7094a2a95d4fc331399445a051afa15af7107c6f24c78e52f` |

## v0.70.0 (2026-11-12) — direct Vertex path streams Gemini thoughts (#432/#433; horse-power #1257/#1259)

Built from `f436dc6` by CI run
[43264907651](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43264907651).
One squash since v0.69.0 (#433):

- **Vertex requests ask for thoughts and get them lifted into reasoning
  deltas** (`upstreams.mjs`, `reasoningMirror.mjs`, `firstToken.mjs`,
  `server.mjs`). Google's OpenAI-compatible endpoint emits a Gemini model's
  thinking only when the request carries a literal
  `extra_body.google.thinking_config.include_thoughts`, and then as
  `delta.content` flagged `extra_content.google.thought: true` (non-streaming:
  a `<think>…</think>` prefix of `message.content`). Until now the direct
  route sent nothing and the client saw a silent gap until the first answer
  token — up to minutes on `google/gemini-4-carbon` — while the same request
  via OpenRouter streamed `reasoning` from the start. The enclave now sets
  that field on every Vertex request (the client's own `extra_body` is still
  dropped, #426), lifts flagged thought parts into `reasoning_content`, and
  runs the existing Fireworks reasoning mirror for Vertex rows too, so the
  wire shape is OpenRouter's (`content: ""` + `reasoning` +
  `reasoning_details`) and the first-token detector counts a thought as
  reasoning. Byte-synced with horse-power's `utils/reasoningMirrorStream.ts`
  and `services/directProviders/vertexAdapter.ts` (#1259).

Chat, decisions, the Messages/Responses relay, speech and the Tinfoil relay
are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `ca364805d10dadcc288538552725ddbed115e0f39d38ee16e2caae604b3dc5723e02369d434a6226dada79ffb1fb3db8` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `0e4e952322bd1ccb1c450722d08d06fbd470e97d00f4016ae88b40ba54ca0123d2c36fb07e95001ee2d83dbed2614c0f` |

## v0.69.0 (2026-11-11) — a literal `extra_body` key no longer costs the direct route (#425/#426; horse-power #1247)

Built from `1d7e26f` by CI run
[43048297949](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/43048297949).
One squash since v0.68.0 (#426):

- **`extra_body` joins `UNHONORED_CLIENT_FIELDS`** (`eligibility.mjs`). The
  OpenAI Python SDK merges its `extra_body` option into the request body
  client-side, so the key never reaches the wire; the JS SDK has no such
  option, so code ported from Python sends it as a literal top-level key.
  OpenRouter ignores that key (a bogus `provider.only` pin inside it is served
  normally while the same pin at top level is refused), so dropping it changes
  nothing the caller receives. Until now it was an `unsupported_field` bail
  that sent the whole request to OpenRouter instead of the direct provider,
  11.7k requests a week, all on Gemini rows. Its members are never unwrapped:
  that would honour what OpenRouter does not. Byte-synced with horse-power's
  `services/directProviders/eligibility.ts` (#1248).

Chat, decisions, the Messages/Responses relay, speech and the Tinfoil relay
are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `ab84557c02e158ec01cbd60f6029b8d777b926a8df3bc9642004fd2ef5a865a54545ce2ffa45332d80ea7a7367ba2160` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `f6339811af16cadc8c00c00dd1aaf2b8234693ff5f9ac59caf279da5020c335ed0d493aba6c5078457dda806d1bbfcb7` |

## v0.68.0 (2026-11-10) — relay authorization default is private/kimi-k3-1-pro (#421)

Built from `014ee65` by CI run
[42876158721](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/42876158721).
One squash since v0.67.0 (#421):

- **`DEFAULT_PRIVATE_MODEL` is `private/kimi-k3-1-pro`.** A sealed relay
  request (`POST /private/v1/chat/completions`) that names no model in
  `X-Private-Model` is authorized and balance-checked as this id. It was
  `private/kimi-k3`, which Tinfoil retires on 2026-11-12 and horse-power
  drops from its catalog (#1232); from then on a header-less relay request
  would be refused at `/enclave/authorize` as an unknown private model even
  when its sealed body already named the successor. The default is the
  authorization claim only: the served model is whatever the client sealed,
  which this enclave cannot read or rewrite, and billing follows the
  router's attested model. The README says so.

| Register | Value |
|---|---|
| PCR0 | `568af627a9d408868aaff5c735fb8a339fdd40be519b5e598a5dacf5c275f77f1823410fc6054cf6271cecc4e7b6843a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `12add0921a4cd1662edbd87d80fcf99a2ba26ffb11e1a8901f1950bb7b7346db331d566808e101961cb925f6e65d33e0` |

## v0.67.0 (2026-11-06) — a direct-only tier is never served by OpenRouter as its base model (#418)

Built from `8ebabc2` by CI run
[42270928710](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/42270928710).
One squash since v0.66.0 (#418, for horse-power #1220):

- **`direct_only` declaration honoured.** `/enclave/authorize` may now answer
  `direct_only: { provider }` beside the candidate list, for a model that only
  a direct router serves (first use: `deepseek-v4.1-flash-1017-ultrafast`, a
  Fireworks ultra-fast router priced 8x the standard tier). The enclave takes
  the declaration on top of its own namespace list (a floor a declaration
  cannot lower; a malformed one or `openrouter` is ignored) and refuses at the
  OpenRouter terminal exactly as for `venice/*`: a `direct_only_model_*` error
  naming the id the caller sent, never the standard tier served under the
  premium id. The declaration is exclusive: a direct candidate under any other
  provider is skipped (`not_the_direct_only_provider`), not sent.
- **Relays apply the same rule at their terminal.** The Messages and
  Responses relays serve the declared provider directly where they have a
  relay for it (Fireworks on Messages) and otherwise answer a 400
  `direct_only_model_unsupported_request` ("not available on this endpoint")
  rather than falling through to OpenRouter. Refusals keep Retry-After on
  429/503 and are reported as `upstream_unreachable` unless a 400.
- A client that left before the terminal is `abandoned_before_upstream`, not a
  refusal.

| Register | Value |
|---|---|
| PCR0 | `fb212323488d46245a4b8d83445426a1e697181a416de9e563ed8e8270a6995a1c32c956daf7d39234827ffc9c1dc824` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `e14be845c36a822a27059fb1d0974a02023ab6ec32bc705e73286c9a68e640366bea11abccc8218139349e7f916a51f8` |

## v0.66.0 (2026-11-05) — a failed non-streaming translated answer is a 502, not a 200 (#396)

Built from `f32ca2c` by CI run
[42102749153](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/42102749153).
One squash since v0.65.0 (#396):

- **The status line waits for the body on a non-streaming translated answer.**
  Since v0.60.0 a non-streaming request on the Responses wire (OpenAI, Bedrock)
  is served from one buffered Responses object. The status line still went out
  when the upstream's headers arrived, so a failed object (`status: "failed"`),
  a non-JSON body or an over-cap body reached the client as HTTP 200 carrying
  the dialect's error object. Both the chat path and the Messages relay now
  commit the status line through `commitHead`: at once for a stream or a
  pass-through, and for a JSON-mode translator only once the body has been
  read — 502 when the translation failed, the upstream's status otherwise
  (horse-power's #894 rule on its own path). An upstream that dies before the
  body is whole is likewise a 502 with the error object rather than an
  implicit 200. A translated relay answer carries the translator's content
  type, not the upstream's.
- **Routing receipt:** `upstream_status` stays what the upstream answered
  with; a new `served_status` states what the client got (equal except in the
  case above). For a non-streaming translated chat answer the receipt headers
  now wait for the body and carry the upstream's model echo as `served_model`.

| Register | Value |
|---|---|
| PCR0 | `5882445a16b327a957a0f7b587724b26debde7900b99c7645c689ae408476a68f8aba945bf2e84ddb5c90f82e0a1e3e6` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `617dd0485ca61ad641928f807b8ef275959c152eb94fbf7c066effa31e89f7ae43cffc35878a96ef83ee93375bc30b2a` |

## v0.65.0 (2026-11-05) — adaptive-thinking set catches up with Claude 5.5 (#410; horse-power #956/#990/#1207)

Built from `c07e7c1` by CI run
[41922040081](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/41922040081)
(attempt 3; attempts 1–2 failed in the apt step on a snapshot.debian.org
outage before any enclave code was built). One squash since v0.64.0 (#410):

- **`ADAPTIVE_ONLY_THINKING` gains `claude-opus-5-5`, `claude-sonnet-5-5` and
  `claude-haiku-5-5`** (`anthropic.mjs`). The set mirrors horse-power's and
  had missed the Opus 5.5 (hp #956) and Sonnet 5.5 (hp #990) additions; Haiku
  5.5 arrives with hp #1207. A thinking request for an id missing from the set
  goes out as `thinking: {type:'enabled', budget_tokens}`, which the 5-family
  models reject with a 400, and falls back to OpenRouter — so those three
  models now take the direct Anthropic path with `thinking: {type:'adaptive'}`
  + `output_config.effort` like Opus 5 and Sonnet 5 do.

Chat routing, decisions, the Messages/Responses relay, speech, PII and the
Tinfoil relay are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `f2fb8482501b5d0a021abf7fa52343ff5eb9bb4ed4d8271a1932813d20ae7a349b34065eb61afa756160cc68180fa41e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `69dcd9587bac7e5025e50eb4f580bc6e6372c21801ab3e0d4d3bcf8f991cab7fee48d78e99bc0ed924474a5e9d6f386b` |

## v0.64.0 (2026-11-03) — the PII detector's billable input tokens ride the settle (#401/#403; horse-power #1190)

Built from `1954514` by CI run
[41569101342](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/41569101342).
One squash since v0.63.0 (#403):

- **`pii_redaction_input_tokens` beside `pii_redaction_calls`** on every
  `/enclave/settle` and on the `/enclave/error` reports that carry PII usage
  (`pii/detector.mjs`, `pii/pipeline.mjs`, `errorReport.mjs`, server.mjs):
  the count Tinfoil's gateway returns in `x-tinfoil-billable-input-tokens` on
  each detector 200 (bounded, `0` is not a count), or ⌈UTF-8 bytes / 4⌉ of
  the text sent when the receipt is missing, flagged `inputTokensEstimated`.
  Nothing re-tokenizes and no text leaves the enclave. horse-power bills the
  PII fee from it at Tinfoil's metered rate ($0.0002/request + $0.80 per 1M
  input tokens, ×1.15) instead of the retired flat $0.005/request.
- A detector 200 whose body then fails, times out or is aborted still counts
  as one billed call with its tokens; a direct-only 400 refusal adds the
  spent detector usage to the `/health` unbilled totals.
- `/health` `pii_redaction` gains `input_tokens`, `input_tokens_estimated_calls`
  and `unbilled_input_tokens`.

Chat, decisions, the Messages/Responses relay, speech and the Tinfoil relay
are otherwise unchanged.

| Register | Value |
|---|---|
| PCR0 | `6e396a4619695f99c54312f7f5e65b1261945745e804eb21e208057bbe44741b550ce54e5fc02d8d83d4dcf3c75ffc2b` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ce3b8402bf0ee16e4524e48a60c247672e1d9ed353c6843aaa2e0198c40a46fc48ab7773682ae70c68b8837f852a5fb7` |

## v0.63.0 (2026-11-02) — the authorize payload names the request's reasoning effort (#404; horse-power #1198)

Built from `86e79cb` by CI run
[41510215720](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/41510215720).
One squash since v0.62.0 (#405):

- **`reasoning_effort` rides to `POST /enclave/authorize`** (`reasoningEffort.mjs`,
  `authorizeWithHorsepower` in server.mjs): the effort the body names — chat
  `reasoning.effort` / `reasoning_effort` through `canonicalizeReasoningObject`,
  Responses `reasoning.effort`, Messages `output_config.effort` or an enabled
  `thinking.budget_tokens` through `effortForBudget` — exactly as written and
  only from the six-word vocabulary (`minimal` … `max`), so horse-power is told
  the effort the upstream will see. Sent only when one is named; every other
  authorize body is byte-identical. An enum, never content. horse-power sizes
  the output floor it refuses always-on thinking models below from it
  together with the prompt (#1198, after Chatwoot 2152: two Fable turns whose
  whole balance-derived cap went to reasoning with nothing visible).

Chat, decisions, the Messages/Responses relay, speech and the Tinfoil relay
are otherwise unchanged; `effortForBudget` is now exported from anthropic.mjs.

| Register | Value |
|---|---|
| PCR0 | `c9ba1ac6dd6786e81ff09d0b330045119153ecd0d9e2c1ef829ba40ef5a761f2a5a9ca3c055cf2b87e4efa95eb6cfb55` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `55f7d49057a3bfa34475ca6fbf4aa4cb0fcd8176341ea6553a57701b2f497ec48ad6a0a5d3d7716fcccfa4cc3b05b160` |

## v0.62.0 (2026-10-30) — text-to-speech served in the enclave (#397; horse-power #1186)

Built from `9bae71e` by CI run
[41123621289](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/41123621289).
One squash since v0.61.0 (#398):

- **`POST /v1/audio/speech` is served here** (`speech.mjs`, `handleSpeech` in
  server.mjs) instead of being proxied to horse-power in the clear, so the
  text a user has read aloud is as private as the chat that produced it.
  horse-power learns the model, voice, language, speed and a character count
  at authorize and prices the settle from `input_chars`/`chunk_count`; the
  text goes only to the provider. Voxtral is sealed to Tinfoil's attested
  router (the `private/*` class-B path) and its PCM is levelled and encoded to
  MP3 in the enclave (`@breezystack/lamejs`); Deepgram and ElevenLabs are
  reached over two new tunnels (`api.deepgram.com` 9460, `api.elevenlabs.io`
  9461) with KMS-gated keys. Nothing settles before the first audio byte; the
  chunks that produced audio settle after it. A body `credit_id` is accepted
  as the credential (the production web app's shape) and provider refusals
  are answered in the direct handler's shape.
- Bindings: Deepgram and ElevenLabs under the `speech` dialect; Tinfoil also
  accepts it. Trace route providers gain `tinfoil`, `deepgram`, `elevenlabs`.

Chat, decisions, the Messages/Responses relay and the Tinfoil relay are
unchanged apart from four log lines that now print an error class instead of
the exception message.

| Register | Value |
|---|---|
| PCR0 | `ba0419b97730c1806e256f8ddf6abe0a6913cdb118d7a0590bcd6cfe12e85a84d34bdf1f2831389c0efad87d01eda233` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ebea40927b32ad0405fb090fcffb915c4fbf15d6ad1c0248b799af0c9e8e92ed53730bf3f0e089e36ce9bf35e7c6d835` |

## v0.61.0 (2026-10-29) — a max-tokens cap under the Responses API's minimum skips before the wire (horse-power #1173)

Built from `f586d64` by CI run
[40793289357](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40793289357).
One squash since v0.60.0 (#393):

- **`RESPONSES_MIN_MAX_OUTPUT_TOKENS = 16`** (eligibility.mjs). The OpenAI
  Responses API rejects `max_output_tokens` below 16 with a 400 (probed
  2026-10-28). The three Responses-wire projections (`toResponsesRequest`,
  `messagesToResponsesRequest`, `projectResponsesRequest`) used to forward the
  cap unchecked, so such a request was a 400 recorded as a failed candidate
  (horse-power's router counted the same 400 as a `schema` fallback, its
  allowlist-drift alarm) before OpenRouter served it. They now skip the
  candidate as `unmappable_field` on the caller's own field, so OpenRouter
  serves it with an honest reason. A skip rather than a clamp: clamping would
  bill tokens the caller did not ask for. The constant's doc comment records
  the probe, the alarm history and when to revisit.

Routing only; nothing about what the caller receives changes.

| Register | Value |
|---|---|
| PCR0 | `2454bae5503312b907669602ed421a515a82796292518722287d282a5eb00f7de93d532d02c42724eeb91435ab08fefd` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `bce38c81ab1b59a25d4a34cceb8cdd8192ab3d95e77617f4a614235706cd58267d454d99ec30ba21b9b29061e239d433` |

## v0.60.0 (2026-10-28) — OpenAI direct serves non-streaming requests; chat usage frame under the chat names (horse-power #1159)

Built from `4d92283` by CI run
[40747446243](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40747446243).
One squash since v0.59.0 (#390):

- **Non-streaming on the Responses wire.** A request without `stream: true`
  used to skip the OpenAI (and Bedrock) candidate as `stream_required` and ride
  OpenRouter. The caller's `stream` flag now rides the wire unchanged
  (`toResponsesRequest`, `messagesToResponsesRequest`,
  `projectResponsesRequest`; `Accept` follows it), and the one Responses object
  comes back as one `chat.completion` (`ResponsesJsonToChat`, bedrock.mjs), one
  Message (`ResponsesJsonToMessages`, responsesMessages.mjs) or whole on
  `/v1/responses`. A failed / errored / non-JSON / over-cap (4 MiB) body is the
  dialect's error envelope, recorded on the settle as `upstream_error_status`
  and reported `stream_failed`; the accepted prompt still bills. A refusal part
  is a text block under `stop_reason: refusal`.
- **Chat usage frame names.** The translated streamed chat usage frame carried
  the Responses names (`input_tokens` / `output_tokens`) since the Bedrock
  translator; it now carries `prompt_tokens` / `completion_tokens` with the
  details objects, as every other route does. Numbers, the subset convention
  and the settle are unchanged.

horse-power #1159 mirrors both translations; its conformance suite holds the
two ports byte-equal.

| Register | Value |
|---|---|
| PCR0 | `9d0690088a1a94a77df68c6b885ce8f42dca9a378afe3981b4399f6d7090352dda5098adba71a0db90dddfe5e6d81fca` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ad6dc5ec5aba6dac995acdf9003613eb7615bab826ba141557e87828fa402d752dc052a9f6fe5cda01204f9b9e8753ce` |

## v0.59.0 (2026-10-28) — OpenAI first-party as a direct upstream (horse-power #1156)

Built from `20e65ae` by CI run
[40619608685](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40619608685).
One feature since v0.58.1, in one squash (#386):

- **OpenAI first-party as a direct upstream.** An `openai` candidate from
  horse-power (`api_style: 'openai-responses'`, host `api.openai.com`,
  key_ref `openai`, vsock 9459) is served on the OpenAI Responses API with our
  own reseller key — the Bedrock translation minus SigV4 — on every dialect:
  chat (translated), `/v1/responses` (pass-through, `projectResponsesRequest`)
  and `/v1/messages` (translated, `responsesMessages.mjs`). The dialect relay
  is generic (`directGatePath` / `directProject` / `directTranslator` /
  `directRewriter` per dialect). A candidate's `reasoning_mode` rides onto the
  body (the `-pro` rows). OUR per-end-user `safety_identifier` is set on every
  direct body from the authenticated credit id. `openai` joins the image and
  verbosity sets; the ignore/pin tables learn `openai`. `ModelKeyRewriter`
  hides OpenAI's dated snapshot echo behind the public slug. The Messages
  translation holds at most 4 MiB pending. `api.openai.com` joins the family
  map for `openai/`.

Until horse-power enables `OPENAI_DIRECT_ENABLED`, no such candidate is sent;
every OpenAI request keeps riding OpenRouter as before.

| Register | Value |
|---|---|
| PCR0 | `9d9c0333cdaac3235c6df86718e57bae703b14ed8d9549fc421bb8802bb54070e1451228c50c969bed7a8352e0c797da` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `bd06b1c9d58058d068d18d89a9f5f781c8ab7d85ab7406c874099d7723fcf60b71c732a281d173b6436d9d3a739d68de` |

## v0.58.1 (2026-10-27) — Fireworks' Messages surface is /inference/v1/messages

Built from `1d635ae` by CI run
[40437422983](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40437422983).
One measured change since v0.58.0 (#382):

- **`messages.mjs` / `server.mjs`:** v0.58.0's direct Messages attempt posted
  to `/v1/messages` on `api.fireworks.ai`, a 404, so every claude-cli request
  recorded `route.failed [{fireworks, 404}]` and fell back to OpenRouter
  (fail-closed, no user impact, no gain). The dialect now derives the path
  from the candidate's chat path (`…/chat/completions` → `…/messages`, same
  prefix, so `/inference/v1/messages` on Fireworks) and skips a candidate
  whose path has no known shape (`direct_path_unknown`) instead of guessing.

Routing only; nothing about what the caller receives changes.

| Register | Value |
|---|---|
| PCR0 | `8b5019e8e54648dd8c86337a4ca2e942a83d556fb66f3a4140c7611b99134f478a0a0551e7fd641d63b7d350d831a115` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `20b255aa12ea4e0ecd72c46ce3dd9d736988347bb40e5c52e0f83058d26da139caeec8dc7acd634c77411cb075281a0e` |

## v0.58.0 (2026-10-27) — direct-route leaks for the Foundry-mirrored models closed (horse-power #1139)

Built from `35cc337` by CI run
[40429812294](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40429812294).
Three measured changes since v0.57.0, all mirrored in horse-power #1144:

- **`eligibility.mjs` (#377):** OpenRouter's `usage` accounting flag is an
  unhonored client field (dropped, never a bail); a client-echoed `cot_id` on
  a chat message is admitted and dropped at projection; `foundry` joins
  `ZDR_DIRECT_PROVIDERS` (Azure's modified abuse-monitoring exemption,
  approved 2026-09-16); `fireworks` and `foundry` join
  `IMAGE_DIRECT_PROVIDERS` for png/jpeg/webp data URIs on vision rows.
- **`server.mjs` / `messages.mjs` (#378):** the `/v1/messages` relay tries an
  eligible Fireworks candidate direct before OpenRouter, with the chat loop's
  controls (provider, host, key and family binding; hard provider pins and
  web search skip direct; failed attempts drained and recorded; client-gone
  handling before and during the attempt). The wire model id is rewritten to
  the public slug after PII restore; direct rows settle as `provider:
  fireworks`, `cost_source: catalog-tokens`, `route: direct`.
- **`eligibility.mjs` (#379):** an OpenRouter `provider` object the row
  honors is absorbed — `ignore` not naming the row (ported from horse-power
  #969), `order` whose first entry names the row, `only` whose every entry
  does, a boolean `allow_fallbacks` beside either — on a narrow pin table
  (a Foundry row counts as `fireworks`, never `azure`). `response_format:
  json_schema` passes on Fireworks-stack rows. Ollama-client fields
  (`options`, `keep_alive`, `think`, `num_gpu`) and `source_ip` are
  unhonored client fields.

Routing only: the same request now reaches Foundry or Fireworks direct where
it previously fell through to OpenRouter; nothing about what the caller
receives changes except the serving provider.

| Register | Value |
|---|---|
| PCR0 | `7d32df95b31731cd529dd0058289b0829fc69755e78961949ec04a9d1536c29aa679b268ad55bd0eecb146451799cf4e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `2b878fde4c291e100ba3a589971625534af905f03a3d1e5ae4d944f9cec395c9b7536590293e5ae5aa66ed5efe803e94` |

## v0.57.0 (2026-10-26) — cache breakpoints follow the tail through tool-role turns

Built from `d77a63d` by CI run
[40345984127](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40345984127).
One measured change since v0.56.0 (#374, the mirror of horse-power #1116,
Chatwoot 2125):

- **`routing.mjs` `addCachePromptMarks`:** the injected Anthropic
  `cache_control` breakpoints used to land on `messages[0]` and the last two
  user messages — Roo Code's rule, whose protocol carries tool results inside
  user turns. OpenAI-dialect agents (pi, the OpenAI SDKs, ai-sdk, LangChain)
  send tool results as `role: 'tool'`, so the breakpoint stayed on the user
  prompt and every tool round re-prefilled the whole loop at full input price.
  The function now also marks the tail — the last message of any role with a
  cacheable block (a `tool_result` block on the translated dialect, when its
  text is non-empty) — capped at three injected marks so a caller's
  tool-definition mark still fits under the provider's four, with a walk-back
  past an unmarkable tail. Chat and Roo/Cline-style conversations keep exactly
  their previous marks.
- **`anthropic.mjs` `contentToBlocks`:** a caller's part-level ephemeral
  `cache_control` (pi's anthropic cache format, OpenRouter-style clients) is
  carried onto the translated block instead of being rebuilt away, hoisted onto
  the `tool_result` block for tool messages, so caller-managed breakpoints
  survive the direct Anthropic path and the existing four-mark cap counts them.

Cost only, never answers: a breakpoint changes what the provider reads from
cache, not what it returns.

| Register | Value |
|---|---|
| PCR0 | `340c7df8d8b0d4e0ca488f7c937f947a97371b83d11f59abb3b2d9812c4a4d9f08e0887e12a24c617dde8823229f780e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `e3d9299c49dfd3b6650a5f9b551e7855b359e1d82615bc7570c49e2f424da949270e8730cf064735fd96769e5a8f314f` |

## v0.56.0 (2026-10-24) — output counter tolerates special-token literals; PROXY trust wording

Built from `5e232d9` by CI run
[40039582670](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40039582670).
Two measured changes since v0.55.0, both from GitHub advisories filed in the
Oct 17-19 report wave against v0.48.0 that had not entered either triage pass:

- **#368** (GHSA-9mp7-85qr-4p7h): `OutputCounter.finish()` tokenized the
  delivered deltas with the library's default options, which throw on a
  special-token literal such as `<|endoftext|>`; every other counting module
  already passed `{ disallowedSpecial: new Set() }`. The server's fallback
  caught the rejection and settled **output 0** for a stream that lost its
  usage frame (a client abort after output was delivered, or an upstream that
  died mid-answer), so a caller who had a model echo the literal and then
  aborted paid for input only. The counter now uses the tolerant option, and a
  slice the tokenizer still rejects is estimated by ratio instead of zeroing
  the total, so `finish()` keeps its "never throws" contract.
- **#370** (GHSA-rf8h-3wff-jgrg, accepted risk): comment-only change in
  `proxyListener.mjs`. The old TRUST paragraph said nothing but nginx could
  reach the PROXY port; the vsock hop behind the forwarder carries no peer
  identity, so any local process on the parent can assert a client address.
  The comment, OPERATIONS.md and README known gap 10 now say the address is
  vouched for by the parent host as a whole, which the threat model already
  grants. No behaviour change.

An intermediate build of `e93aa98` (#368 alone, PCR0 `a6a58263…`) was
pre-accepted in #369 and never deployed; #371 removed it before any cutover.

| Register | Value |
|---|---|
| PCR0 | `ca05a2a2c4540bc7033016706aa9f4dcbd173afeadf7d4081dfcc4bfba6e1ca4b9b4aaaa790158cf09a7e387ffe09b59` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `a857c8f6151a8447fe697087b401910c2b1f4b9c1c26b6f2550f69acd6d514e87ad1e02843a2956392b96cdf21f966f7` |

## v0.55.0 (2026-10-23) — per-candidate ZDR flag under the provider ceiling

Built from `4bec54a` by CI run
[40018814217](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/40018814217).
One measured change since v0.54.0:

- **#355**: a direct provider can serve some models without zero data
  retention (Venice marks a model `private` or `anonymized`), but the enclave
  granted ZDR per provider, so every Venice model was admitted for a
  `provider.zdr: true` request. `ZDR_DIRECT_PROVIDERS` stays the ceiling and a
  per-candidate `zdr` flag narrows under it: `isZdrRow` requires the provider
  in the set **and**, when the row carries `zdr`, a literal `true`;
  `candidateToRow` copies the flag, coercing anything but `true` to `false`
  and leaving an absent flag absent. The flag can only narrow ZDR, never widen
  it. An absent flag keeps today's per-provider behavior, so a backend that
  does not send it yet sees no change; the horse-power change that sends it
  deploys after this measurement is current.

| Register | Value |
|---|---|
| PCR0 | `213cca33824e52b53f0059af6295d865965eb5aedaab6521a61753a067f9453a5f40d8b358daf663def092c06ec997cd` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `34bad10cc6d37e0a87576e0ca8717d130e7b55d47bc671857775ba6ebb627c5cd8e05c20aee22cb59ea82b16f9557458` |

## v0.54.0 (2026-10-23) — Oct 17-19 security batch, second wave (Matt's zip)

Built from `bdb3e90` by CI run
[39986491574](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/39986491574).
Seven measured changes since v0.53.0: six from the second wave of the Oct 17-19
security reports (27 further reports; triage and attribution in the reply to
the reporters) and one parity fix those changes surfaced:

- **#356**: `route_bail_field` in the settle (the caller's offending member
  name, free text until now) is bounded to the catalog-identifier shape
  (`^[a-zA-Z0-9._:/@-]{1,96}$`) before it leaves the enclave; a value outside
  it is omitted. Companion to horse-power #1104, which applies the same bound
  on receipt.
- **#357**: a caller's `provider.zdr` is kept through chat routing and the
  horse-power provider directive. The `anthropic/*` chat path re-applied the
  directive over the caller's body and dropped the zero-data-retention request
  (report 23); `applyProviderDirective` now merges the caller's `zdr` back in,
  with the Opus 4.8 web-search pin the only exception (parity with horse-power).
- **#358**: port of horse-power #1095/#1096. Only plugins in effect
  (`enabled !== false`) steer routing (`hasPlugins`), and the web-search server
  tool is swapped for the plugin only when the tool is callable
  (`webSearchToolActive`), so a disabled-only plugin list or a tool under
  `tool_choice: 'none'` no longer changes the route or the bill.
- **#359**: a non-streaming dialect answer larger than the 4 MiB relay buffer
  settled with zero output tokens (report 20). `readUpstream` keeps a byte tally
  past the buffer and the settle derives output tokens from bytes
  (`usage_source: 'counted'`), so an over-cap answer is billed, not free.
- **#360**: GHSA-33j5-hgc8-9mgg leftovers. A body that fails to parse is
  refused with a constant message ("request body is not valid JSON") at all four
  parse sites instead of echoing the body (F-01), and the dialect relay's line
  pump is capped at the dialect's `maxResponseBytes` in UTF-8 bytes, skipping
  only the oversized line while the extractor keeps seeing the stream, with the
  SSE boundary emitted before any error frame (F-03).
- **#361**: the receipt's `served_model` on a translated direct route (Bedrock
  and the other wire translators) is the upstream's first echoed model only when
  it passes the model-id shape, else `null`, and the settle carries
  `served_model_terminal` when a later echo disagrees. Report 04: the receipt
  could repeat a value the caller influenced.
- **#362**: the Anthropic provider branch reads the *callable* web-search
  predicate, as horse-power has since #1096: an `openrouter:web_search` tool
  under `tool_choice: 'none'` (or a forced choice naming another tool) can
  never search, so it no longer moves the request off the Bedrock BYOK pin onto
  OpenRouter credit. Found by the horse-power #1107 conformance fixtures.

| Register | Value |
|---|---|
| PCR0 | `8c9b71bdea12e7e8262d7e5517dd4d35ef3b4bd41f47413fead6fc525ffe1e4401055ceff1ac6057071cf8efc8e6dd31` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `ab55b47719aebefa6e401916f8220be916c0f6188974621bea863a2aa5cf323a40ca081b5bc9ec2d8620f0c8f0568564` |

## v0.53.0 (2026-10-22) — opt-in PII redaction (`pii_redaction: true`)

Built from `d7242d2` by CI run
[39829136035](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/39829136035).
One measured change since v0.52.0:

- **#317**: `pii_redaction: true` on `/v1/chat/completions`, `/v1/messages`
  and `/v1/responses` detects personal data with Tinfoil's hosted `pii-filter`
  (attested in here against `tinfoilsh/confidential-pii-cpu`, the text sealed
  with EHBP to the attested key), pseudonymizes the body before it leaves for
  the provider, and restores the placeholders in the response (SSE or JSON,
  tool-call arguments included). The mapping lives only in enclave memory for
  that one request. Fail-closed: a flag the enclave cannot honour is refused
  with `503 pii_redaction_unavailable`; a non-boolean is `400
  pii_redaction_invalid`; `private/*` models are `400
  pii_redaction_unsupported_model`. Settle carries `pii_redaction_calls` so
  horse-power bills the fee as its own `pii_redaction` row. The parent gains a
  vsock proxy to `pii-filter.tinfoil.sh` (port 9458) and the allow-list entry
  for it. Companion to horse-power #1065 and PPQdotAI #2901.

| Register | Value |
|---|---|
| PCR0 | `0318504262757a1db442f8c7499a9d86d88fe5ee9c763987094d7522a06f10d5d24230496a823f3ea26bd84d32ba5ccf` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `1961fdeac8a3b84e121d0853ab67f6d962f89700fd8d95fc9c5933fa87f1523823c6da23b06240ff69f43e61f795d73a` |

## v0.52.0 (2026-10-22) — Node 22.23.4 runtime (October 2026 Node security release)

Built from `86019d5` by CI run
[39718514613](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/39718514613).
Two measured changes since v0.51.0:

- **#350**: the runtime stage's `node:22-bookworm-slim` digest moves from
  `6c74791e…` (Node 22.23.1, 2026-07-14) to `de170b39…` (Node **22.23.4**,
  2026-10-21). This is the [October 2026 Node.js security
  release](https://nodejs.org/en/blog/vulnerability/october-2026-security-releases):
  ten CVEs on the 22.x line, four high, among them a Brotli decoder
  out-of-bounds write (CVE-2026-111497, reachable through `fetch()` from a
  server that replies `Content-Encoding: br`), two TLS hostname-verification
  bypasses (CVE-2026-105483, CVE-2026-106069) and a `dns.resolve` NUL
  truncation (CVE-2026-105482), plus c-ares, OpenSSL, undici and ca-cert
  updates. Go base, Amazon Linux base and the Debian snapshot are unchanged.
- **#348**: a web plugin with `enabled: false` is not a search, anywhere the
  enclave reads one (`responses.mjs`, `routing.mjs`,
  `webSearchTransforms.mjs`); the companion to horse-power #1094.

| Register | Value |
|---|---|
| PCR0 | `b8ef6c5a18e0d7830cd42820d22c1cf88a7fe1b0c048978d68f51ac9ba1b90bba0ebe49c178a3ca983d996f38b0e35bc` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `f3207f1d5a31264b26e9f6c0e044032b351fc55f339d39704ac6fcc32e10896bac0ebd301b070077d67812bafc83c5fa` |

## v0.51.0 (2026-10-21) — is_byok and web_search_engine on settles

Built from `164a0b8` by CI run
[39508195718](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/39508195718);
the dev enclave rebuilt the same commit and produced the identical PCR0. One
measured change since v0.50.0:

- **#344**: chat, Messages and Responses settles carry `is_byok` (a boolean
  equal to the cost branch the extractor took: BYOK provider cost vs
  OpenRouter's `cost`; omitted on direct rows and when no usage frame was read)
  and `web_search_engine` (`exa` when the outbound OpenRouter body carried the
  `web` plugin with `engine: 'exa'`, `native` for a provider-native search,
  omitted with no search). The companion to horse-power #1088, which bills the
  published $0.02 web-search fee only on BYOK rows whose settled cost excludes
  Exa; horse-power ignored these keys before #1088 and gates the fee on them
  after. No other settle field, and nothing on the decisions or private-relay
  paths, changed.

| Register | Value |
|---|---|
| PCR0 | `44554ac0792e173f775a6ce4361dd2df65a88f478b01510cb6a77b6fdfe580b063d39d3e79cc8eff4a67c033bb55dc5f` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `0834081488646ec5ff688706701d8d70f2a5681a5516bd911f63befd12c00a0b855d3d29895c3216f94c8c31bb04a403` |

## v0.50.0 (2026-10-20) — the Oct 17-19 security-report batch

Built from `f21c517` by CI run
[39342835892](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/39342835892);
the dev enclave rebuilt the same commit independently and produced the identical
PCR0. Thirteen measured changes since v0.49.0, all from the external security
reports received 2026-10-17 to 10-19 (one PR per distinct finding; each PR body
carries the report triage):

- **#324**: near-miss spellings of an enclave route (`/v1/chat/completions/`,
  `/V1/Chat/Completions`, `//v1/…`, percent-encoded, absolute-form, fragment)
  are refused with the enclave's own 404 instead of being proxied to
  horse-power, which served them outside the enclave with no receipt.
- **#330**: the Messages and Responses relays refuse an unauthorised free alias
  and strip paid plugins and web-search tools on free models, as the chat path
  did; the chat strip also covers the dated `web_search_YYYYMMDD` tool.
- **#336**: the private relay settles a conservative output floor from relayed
  chunks and bytes when the client aborts before the usage trailer, instead of
  0/0; `relayed_bytes`, `relayed_chunks`, `sealed_request_bytes` ride on the settle.
- **#339**: `chatCompletion` registers its close listener before the first
  await, abandons before any upstream send when the client is gone, and bills
  the consumed prompt from the input measure when no usage frame came.
- **#332**: the sealed store names its CMK on decrypt (`--key-id` with
  `--encryption-algorithm SYMMETRIC_DEFAULT`), pins the production key id in
  measured code and refuses a foreign id from the init blob
  (`acme_store: failed:key-not-pinned`).
- **#325**: `n` is bounded by `max_tokens_cap` and sent to `/enclave/authorize`.
- **#326**: Messages `document` blocks with text, content or URL sources and
  Responses `input_file` by URL or id are measured in the authorize pre-flight
  (`url_parts` added to the measure).
- **#327**: `/v1/decisions` sanitizes a non-2xx upstream body like the other routes.
- **#333**: the request id is resolved once, bounded to the authorize shape, for
  authorize, settle, error reports and the receipt.
- **#335**: upstream binding is judged on the client's model string as well as
  hp's resolved id (`~` prefix stripped); receipt v3 carries `requested_model`
  (the caller's string) and `resolved_model`.
- **#338**: a candidate's provider is bound to its host, `key_ref` and
  `api_style`; a mismatch skips the candidate.
- **#340**: `settle_host` and `passthrough_host` must be on the allowlist in
  `hpHosts.mjs`; `/health` reports `hp_hosts`.
- **#334**: `private/*` guards are case-insensitive; the dialect relay refuses
  `private/*` itself.

| Register | Value |
|---|---|
| PCR0 | `81f186b18e0988221b109f64e14424590d06110a5eb32fd52a646670931bffde6602c2a00b34203abf6953d1e9fbac6a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `9cc13c6f233c6255ed916268456b413f9a854791e679e28eb77870cef7f5331d26060ba6de6b88a257f76910ad6f44a1` |

## v0.49.0 (2026-10-19) — a tool-call first token in the trace

Built from `f473cb0` by CI run
[39299306972](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/39299306972).
One measured change since v0.48.0:

- **#319**: `firstToken.mjs` records a first-token mark with
  `first_token_kind: 'tool_call'` when a streamed reply opens with a tool
  call, on the frame that announces the tool: chat completions
  `delta.tool_calls[]` with a non-empty `function.name` or
  `function.arguments`; Messages `content_block_start` of type `tool_use`;
  Responses `response.output_item.added` of type `function_call` or a
  non-empty `response.function_call_arguments.delta`. Until now only answer
  text and reasoning counted, so tool-first replies had no time-to-first-token.
  `tool_call` is a fallback: text or reasoning in any choice of the same frame
  still decides, so every frame that yielded a kind before yields the same
  kind. The detector still returns only an enum value, keeps nothing from the
  frame and stops parsing at the first token; `trace.mjs` accepts the new
  kind. horse-power accepts `tool_call` since #1067 (prod 2026-10-19).

| Register | Value |
|---|---|
| PCR0 | `7f3c56e56c1a75a215d6202d179d51a550ad4fa78b112fa5482714a492533e4c130eb3da96a2dfd1ffd387a0d9ae34e7` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `84889c5d4dbbe5395e34f973d6b3ecef3f23e96f4faae747d2e6a23ec597c100ad8a4b20ae6587db8a4fa3406a305d46` |

## v0.48.0 (2026-10-16) — the enclave presents x-enclave-secret on /enclave/authorize

Built from `74cf7de` by CI run
[38925559032](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/38925559032).
One measured change since v0.47.0:

- **#320**: `authorizeHeaders.mjs` sends the settle secret as `x-enclave-secret`
  on the `/enclave/authorize` call, exactly as settle and error already present
  it. horse-power's authorize response names the account that will be billed (a
  credit id, the account's master credential) and until now hp could not tell
  the enclave from any other caller of that route, so anyone could ask which
  account a key or a title request bills (horse-power #1069, pentest C1/H8).
  hp observes first and rejects an authorize without the header once the fleet
  is on this build. A client-supplied `x-enclave-secret` is never forwarded.

| Register | Value |
|---|---|
| PCR0 | `42b7b19c6a0331802cfa9e73eb59bea5c617d6adfa81c1f3807ee0a9a04bd215d90ab37dfb9f127b5b0703f36be87f65` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `f0965e57d6dc213b5644bc20c5811fe76eb44b7540a1965e4204f5efa54fa17b734def2e7d2fa9ef84ed6ff6f1ef7ccc` |

## v0.47.0 (2026-10-13) — hp's hard provider pin on /v1/messages and /v1/responses

Built from `a086549` by CI run
[38480643863](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/38480643863).
Ran in production 2026-10-13 → 2026-10-16 but was never recorded as `current`
(its publish PR, #316, was superseded by v0.48.0). One measured change since v0.46.0:

- **#313**: the verbatim dialect relay (`/v1/messages`, `/v1/responses`) now
  applies hp's `provider_directive` when it is a hard pin (`only: [...]`), via
  the new pure `applyHardProviderPin()` in `routing.mjs`; the caller's `zdr` is
  kept on top. Before, these routes forwarded the body untouched, so a
  `google/gemini*` request reached OpenRouter's default pool (Google AI
  Studio) despite hp's `only: ['google-vertex']` pin (horse-power #1060). Soft
  directives (derived-twin `order`) are still not applied on these dialects.

| Register | Value |
|---|---|
| PCR0 | `c414de57868b71df6c6f07b40afc7cdcfbcec73ebd472c211f0fb28f8d058b8f0e102b079cfb742c63c12503b7d3d78c` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `cd11cd716ce3cb1a870f5cc1ed7c8c14b13d9b3eb7ad19ef6ac69b0d8aff7d524af4d0043d598caff3083672639f5b66` |

## v0.46.0 (2026-10-13) — Gemini 2.5 Flash no longer excluded from Vertex

Built from `d019495` by CI run
[38472670649](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/38472670649).
One measured change since v0.45.0:

- **#311**: drops the hardcoded `gemini-2.5-flash → ignore: ['google-vertex',
  'venice']` branch in `routing.mjs` (a port of horse-power PR #405). Every
  `google/gemini*` model now arrives with hp's `provider_directive`
  `{ only: ['google-vertex'], allow_fallbacks: false, ignore: ['venice'] }`
  (horse-power #1060), which the platform-wide Venice merge preserves, so a
  Gemini OpenRouter fallback is served on Vertex.

| Register | Value |
|---|---|
| PCR0 | `9485b76dd5a11e5d98cb5528e2695747c3bc2815940bcbb0c55ed477f3f2fbd55dcba9cc66d152307159762ed7844cd1` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `883890872cb88b5634afb9bc7f7e3b5386566e27310836be2de2a5896090caffc3bce99ba1068911ec98e411140391cb` |

## v0.45.0 (2026-10-13) — OpenRouter's serving sub-provider settled on /v1/messages

Built from `6137b04` by CI run
[38303572629](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/38303572629).
One measured change since v0.44.0:

- **#308**: `/v1/messages` settles the sub-provider OpenRouter actually
  served. The dialect relay hard-coded `upstream_provider: null`, so a
  Messages request routed to a sub-provider settled as bare `openrouter`
  while the same model over chat completions settled with its sub-provider.
  The Messages path now reads OpenRouter's `provider` off the JSON body and
  off the stream (`message_start.message.provider`, top-level event
  `provider` as the fallback), merging field-wise so a later event never
  erases it, and the settle sends `upstream_provider: usage.provider ?? null`.
  The provider-name gate moved to `src/providerName.mjs`, shared by chat and
  Messages. `/v1/responses` stays `null` (OpenRouter only exposes it there via
  an opt-in that changes the client-visible body). Tracks PPQdotAI #2892.

| Register | Value |
|---|---|
| PCR0 | `166acd17907447747e1e2f2f1750fa84b747b553c3e858db7019f6f914a6cbbbe034c4a1f43144c922b55054436814b8` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `cef6a3cc5ed01a04bc7b23875fd3952400b672cda61b547067df15b080006948a797b8405bf03bebd3c149467d431513` |

## v0.44.0 (2026-10-12) — `:online` web search on every dialect; Tinfoil empty tools + sealed errors

Built from `a5bc1f9` by CI run
[38266529133](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/38266529133).
Two measured changes since v0.43.0:

- **#305**: the `:online` model suffix forces web search again. horse-power
  peels the suffix off `resolved_model` with every other routing suffix, so
  the enclave never learned it was there and the request ran offline. hp now
  answers `/enclave/authorize` with `web_search: true` (horse-power #1055),
  and the enclave adds the transport each upstream runs: the `web` plugin on
  chat completions (before the neutral snapshot, so the direct gate and the
  web-search transforms see it) and on Responses (with hp's #676 swap and Exa
  defaults), and Anthropic's dated `web_search_20250305` tool on Messages.
  `responsesHasWebSearch` also counts the plugin.
- **#304**: the Tinfoil Class B projection drops `tools: []` and a
  `tool_choice` left without tools, which Tinfoil's router 400s. Any router
  answer carrying `ehbp-response-nonce` is opened whatever its status, so a
  sealed 4xx/5xx reaches the client as readable JSON instead of ciphertext.

| Register | Value |
|---|---|
| PCR0 | `61f07df8373f5a933cb64a0e646bbb74d2dc6e5d259a8d2159147b2fdc666d09ea5b1dd7451e47642ff938d9bdde024b` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `e043ff2bdf4ad2b2f3798551a7f60506972f7de50daab5f6aef16c7e111fbc7288479b90009283651d5320bf60bf7723` |

## v0.43.0 (2026-10-11) — settle_id at authorize; every post-authorize exit reports

Built from `f6f8dc8` by CI run
[38162143972](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/38162143972).
One measured change since v0.42.0:

- **#298** — horse-power now takes a **balance hold** at `/enclave/authorize`
  (horse-power #1046): the request's expected cost, reserved against the
  account until it settles, so a burst of parallel requests on a near-empty
  balance can no longer each be approved for the whole balance. The hold must
  be keyed on an id the enclave chose, never the caller's `x-request-id`, so
  the per-request `settle_id` the settle and the error report already carry
  now rides the authorize payload too (omitted on `count_tokens`, which never
  settles). Four exits that ended an authorized request with neither a settle
  nor a terminal report — the decisions and dialect relays when the client
  left during authorize, the dialect relay's routing-model refusal, and the
  private relay's plaintext-body 400 — now report as terminal naming the
  account, so hp releases the hold instead of waiting for its expiry.

| Register | Value |
|---|---|
| PCR0 | `ce17622417e97857c605a26bf56986e468fbfc9d3b43781689ee32002ff44f2a1afd7b51f44db67e955df00a8148b4a9` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `4eeff6f989a203f83672d54e599efe5c9f4d0c7f10802bd23e7af7b405e5d49fe4326ece6da4890d1b2ac5cc017b2212` |

## v0.42.0 (2026-10-09) — Fireworks on Microsoft Foundry as a direct upstream

Built from `0b2d0c3` by CI run
[37982738948](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/37982738948).
One measured change since v0.41.0:

- **#292** — Fireworks sells the same open-weight models (Kimi K3, GLM 5.3,
  DeepSeek V4.1, …) through Microsoft Foundry, billed to the Azure subscription
  where ppq holds sponsorship credits. horse-power (#1026, #1027, #1040) offers
  a `foundry` candidate ahead of Fireworks direct for every model with a
  pay-per-token deployment; this image can take it. Wired the way Venice was:
  a vsock-proxy hop to `ppq-foundry.services.ai.azure.com` (the exact resource
  host, no wildcard) in the host allow-list, a matching listener and init-blob
  fields in `boot.sh`, KMS-gated or plaintext key delivery from the
  `/ppq-enclave/foundry-key-ciphertext` / `foundry-key` parameters (tolerated
  absent: a candidate with no tunnel or key is skipped to the next one),
  `foundry` in `key_sources` and the trace's provider list. Foundry speaks
  Fireworks' wire dialect, so the affinity header, reasoning mirror and
  assistant-turn reasoning replay now key on a set holding both providers.
  Foundry echoes the catalog id (`FW-Kimi-K3`) whatever the deployment is
  called; deployments are named after it, so the literal rebrand to the public
  id is unchanged. `foundry` is deliberately **not** in the ZDR set: Microsoft
  documents only that request data is shared with Fireworks and is silent on
  retention, so `provider.zdr` requests keep bailing past the candidate.

| Register | Value |
|---|---|
| PCR0 | `7573e8977a532c7e864f4f25f8bd963c3843011def50b52a5fb041a2b21011452385f77d43d24b6e517b20e8d403db49` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `59050f5f62479f11c5a8f28ec06c60b60fc051b2f7c62bca9f307d05a398ee91ab5d83d7d426ffc75fdbb4073cab74f0` |

## v0.41.0 (2026-10-07) — balance backoff answered enclave-first; Fireworks session affinity

Built from `1bec3d4` by CI run
[37552285332](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/37552285332).
Two measured changes since v0.40.0:

- **#288** — horse-power #1022 answers an account past its hourly
  balance-refusal threshold with `429` + `Retry-After` and the body code
  `balance_backoff`. The enclave now relays `Retry-After` from hp's authorize
  refusals on every dialect (chat, `/v1/messages`, `/v1/responses`,
  `count_tokens`); headers had never been relayed, so no SDK on api.ppq.ai
  saw the wait. A `balance_backoff` refusal is remembered per presented
  credential (SHA-256 of the credential string, hp's precedence, bounded
  per-worker map) for the seconds hp named, capped at 60, and a repeat inside
  that window gets the same `429` from the enclave with no round trip to hp.
  Such a refusal is not reported to `/enclave/error` (it still counts on
  `/health`). The credential-rate-limit `429` relays its header but is not
  remembered; `count_tokens` is exempt. `LOCAL_BALANCE_BACKOFF=0` disables
  the local memory. Pairs with horse-power #1023.
- **#287** — Fireworks' prompt cache only hits within one replica, and their
  docs ask callers to send `x-session-affinity` so prefix-sharing requests
  route together. The enclave now sends it for Fireworks candidates only:
  a 32-hex SHA-256 over the credit id and the first two messages' role and
  text, stable across a conversation's turns, distinct per credit, never
  logged, settled or traced. No body change (closes #286).

| Register | Value |
|---|---|
| PCR0 | `7b4e8bd38e48e6b60e57144107a272041ad2c6c9b318f52976a9f8ef75b8293cadff974eec119d1b444ef21236eb4de3` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `297b8c8f07808d842eaa4cb03fb2716f9a43fb21dde317e2ec8674daa68c73efe030e43aa68cc19cd932a99cb2fdab12` |

## v0.40.0 (2026-10-06) — the OpenAI Responses API is served in the enclave; Messages accepts any role

Built from `56724d9` by CI run
[37525618299](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/37525618299).
Two measured changes since v0.39.0:

- **#281** — `POST /v1/responses` (and `/responses`), the OpenAI Responses
  API, was the last chat surface to transit the enclave's TLS and be piped
  to horse-power in plaintext. It is served here now, on the same verbatim
  relay as the Messages dialect: the `/v1/messages` handler became a
  dialect-parameterised relay, and `responses.mjs` is its second dialect —
  hp authorize with `endpoint: responses` and the o200k measure over
  `instructions` and the `input` items projected onto the chat shape,
  `max_output_tokens` capped (set when absent), `safety_identifier` for
  `openai/*` models from the same secret as the chat path's `user`, the body
  forwarded verbatim to OpenRouter's `/api/v1/responses`, the frames relayed
  untouched and sealed back for an EHBP client, one settle from
  `response.completed` / `response.incomplete` (input with the cached bucket,
  output with the reasoning bucket, OpenRouter's cost, BYOK) or from the
  enclave's count of delivered deltas when the usage never came. A refused
  status passes through sanitized and never settles; a stream cut before
  the terminal event gets the dialect's `event: error` frame;
  `response.failed` is relayed and settled as an upstream error; Auto,
  autoclaw and `private/*` are refused on this route. The stored-response
  routes (`GET /v1/responses/{id}`, …) still go to horse-power. On both
  dialects the first-token mark now uses the shared detector, and a sealed
  cut-stream frame is no longer scheduled behind `res.end()`. Pairs with
  horse-power #1021.
- **#283** — the `/v1/messages` validator accepts any non-empty role string
  instead of pinning `user`/`assistant`: OpenRouter folds a `system` entry
  inside `messages` into the system prompt, as the horse-power route this
  replaced did, and v0.39.0 had been answering those bodies with its own 400
  (#282).

| Register | Value |
|---|---|
| PCR0 | `f91a01460c2b92f2cffe2c8845be69548005e3666513863b03869d56219dea8a01a2cd7d210860957b6ed84819dd7a4e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `0342f447b79eb10157350a449e354bedf8473bc636273e6fd3077a468acb5c1391d119f521d0b69b93e0151d09db9c45` |

## v0.39.0 (2026-10-06) — the Anthropic Messages dialect is served in the enclave

Built from `cc66e7c` by CI run
[37507094339](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/37507094339).
Two measured changes since v0.38.0, one route:

- **#276** — `POST /v1/messages` (what Claude Code speaks) used to transit
  the enclave's TLS and be piped to horse-power in plaintext, which forwarded
  it as-is to OpenRouter. It is served here now, the way chat is: cleartext
  credential headers, an optionally sealed body, hp authorize
  (`endpoint: messages`, the o200k measure over the Anthropic body projected
  onto the chat shape, `max_tokens` capped on the field the API requires,
  `thinking.budget_tokens` kept under it), the body forwarded verbatim to
  OpenRouter's `/api/v1/messages`, the frames relayed untouched and sealed
  back for an EHBP client, one settle from the stream's own usage
  (`messages.mjs`: `message_start` carries input and the cache buckets,
  `message_delta` output, stop reason and OpenRouter's cost) or from the
  enclave's count of delivered deltas when the usage never came. A refused
  status passes through sanitized and never settles; a stream cut before
  `message_stop` gets the dialect's in-band error frame; Auto, autoclaw and
  `private/*` are refused on this route. `POST /v1/messages/count_tokens`,
  which Claude Code calls twice per session with the whole prompt, is
  answered from Anthropic's own endpoint with the enclave's key and never
  bills. Other `/v1/messages/*` subpaths and the Responses API still go to
  horse-power. Pairs with horse-power #1018.
- **#277** — `count_tokens` derives the first-party id from the resolved
  slug when hp offers no Anthropic direct row, instead of answering 404.

| Register | Value |
|---|---|
| PCR0 | `e734c73748e446f68b5b4adbb8ab8d3cd29ee4b3af9c6e62589420b9affe3e9c1a65396627d93c85d5cc8cb85da5fb4a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `024be39e8e8e17b82e1379247a481f2dc7744805981cfe45696f490c25d4982c5052227c921f2718447d26e7580992d1` |

## v0.38.0 (2026-10-06) — one in-enclave retry on an OpenRouter 429 or 503

Built from `ca63897` by CI run
[37397768894](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/37397768894).
One measured change since v0.37.0:

- **#270** — when the terminal OpenRouter candidate answers 429 or 503, the
  enclave discards that answer and sends the same bytes once more, after the
  upstream's `Retry-After` when it is 2 s or less (else 500 ms; a longer one
  is passed through at once). The second answer, whatever it is, is the one
  passed through; nothing has streamed by then, so the client only ever sees
  the final answer. Over Sep 17 – Oct 1, 38 web requests from 30 users got
  such a status relayed; the client-side fallback that used to re-send them
  in the clear is gone since PPQdotAI #2824, so the retry lives here, with
  the same sealed request, upstream and key. A client that leaves during the
  pause gets no retry and a terminal `client_abort` report. The first attempt
  rides on the route's `failed` list beside the served one, so a receipt or
  settle trace can show `failed: openrouter 429` with `chosen: openrouter`;
  the direct-route bail reason counts direct failures only. Direct candidates
  already fall through to the next one; the Tinfoil terminal keeps its own
  re-attest path. A discarded answer whose body the upstream cuts off is
  drained with an error listener, as are the two discards that predate this
  release.

| Register | Value |
|---|---|
| PCR0 | `dea947006a45410526b75aea711be78870a3ce3f58862babec442d519221e377d40ac573eb11960cac1b9e0cd0509e11` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `2f6f717699c5168cb20a465a2fd6108e6a92458158e33a9d9e6d53bf972cb5f6a1c7acc31f86880ef1a3e77babfa3f57` |

## v0.37.0 (2026-10-02) — a direct-only model is answered by the enclave, not forwarded to OpenRouter

Built from `be73fd6` by CI run
[37037202464](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/37037202464).
One measured change since v0.36.0:

- **#266** — no `venice/*` id exists on OpenRouter, but the candidate loop
  treated OpenRouter as the terminal fallback for every model. When the
  Venice candidate was skipped (too many images, an unsupported image type,
  `logit_bias`, a function tool on a row without tool support, no key) or its
  attempt failed, the request was forwarded and the caller read
  `venice/… is not a valid model ID` — about a model that exists, for a
  request that failed for another reason. The enclave now answers itself
  (`directOnly.mjs`, with horse-power's messages for the same cases): a 400
  naming what the request asked for that the model cannot do, a 429 or 503
  with `Retry-After` when the upstream is rate limited or unreachable, a 502
  when it rejected the request shape, a 404 when horse-power offered no
  candidate. Nothing is sent to OpenRouter and nothing is settled; a request
  refused before any attempt is sent nowhere, and one whose direct attempt
  failed may have reached Venice. No upstream is named in any message, and a
  field name is echoed only when it looks like one. A 400 is counted, not
  reported; the others report `upstream_unreachable`.

| Register | Value |
|---|---|
| PCR0 | `417ad4f2f6304f62e2921435d97d8c4677b6651a06074b56217badd7513861758ca9f2db33d7ee2b3454322724642342` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `1389b72761817147750becc6dca2e01cd113be5752414a6e0bf6ff7a30776c0354c2ca9168a86aff511edb82fa89521b` |

## v0.36.0 (2026-10-01) — Venice web search and image input are served on the Venice upstream

Built from `ffea5a1` by CI run
[36927896407](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36927896407).
One measured change since v0.35.0:

- **#263** — a `venice/*` request that asked for web search or carried an
  image used to bail to OpenRouter, which cannot serve a `venice/*` id, so it
  failed. Both are now served direct, as horse-power serves them.
  `WEB_SEARCH_DIRECT_PROVIDERS` (`venice`) keeps a `web` plugin or a
  web-search server tool on such a row direct, and the tool is not counted as
  a function tool; `venice` joins `IMAGE_DIRECT_PROVIDERS`. The search intent
  is sent as `venice_parameters.enable_web_search: 'on'` with
  `include_search_results_in_stream`, the server tool is stripped from
  `tools`, `logit_bias` is refused by name, and images are held to
  png/jpeg/webp and to the row's per-message limit (hp's
  `max_images_per_message`, 1 when absent). Venice's citation frame is
  rewritten into the `annotations` shape PPQ clients read, on a stream and on
  a non-streaming body, and the vendor key is not forwarded. The searches
  that actually ran, counted from the citations returned, leave on the settle
  as `web_search_calls` — a count, no content — for horse-power to price
  (PayPerQ/horse-power#1008). A malformed `tools` value no longer throws in
  the gate.

| Register | Value |
|---|---|
| PCR0 | `134f048d4ff897ab9ccac07ce51f0e5728a4d56406c2bf5302eb38df29ab732d150c507c2cec1835025ff12ecf83c0de` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `550b75a393fcd83fcd00fe85eed0d89117945f567fd536ef489d4c87a511e14d392e2308d7f8b0f63b11b1c4975527e9` |

## v0.35.0 (2026-10-01) — ZDR Venice requests are served on the Venice upstream

Built from `d54988d` by CI run
[36892111276](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36892111276).
One measured change since v0.34.0:

- **#260** — `ZDR_DIRECT_PROVIDERS` gains `venice`, matching horse-power's
  copy of the set. A request carrying `provider: { zdr: true }` may be served
  direct only by a provider in that set; with Venice absent, every ZDR request
  for a `venice/*` model bailed to OpenRouter, which is told to ignore Venice
  and cannot serve a `venice/*` id, so it ended in a 400 while the enclave's
  own Venice upstream sat unused. The web app sends `zdr` on every Venice
  turn. Venice qualifies on the same basis hp records: its "Private" models
  are zero data retention, contract-enforced, and every seeded `venice/*` row
  is one. Venice web search and image input are unchanged by this release and
  are still not served direct by the enclave.

| Register | Value |
|---|---|
| PCR0 | `4a4f0eb852925e1991a4171e06cbee9eccb999ff9a62eae2c2f51550f6381227b923d018817e23bb0e9f885ad0bbd55e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `dc29fd9ba9f2258149b106634ffc87081065d0fb9492063ee3270fa51dfc78aec1201f609c13431e7a055c83bf941994` |

## v0.34.0 (2026-10-01) — reasoning field parity on the Fireworks direct path

Built from `3c5b0d4` by CI run
[36795581402](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36795581402).
One measured change since v0.33.0:

- **#256** — Fireworks returns a reasoning model's thinking only as
  `reasoning_content`; OpenRouter relays the same thinking as `reasoning` plus
  `reasoning_details`. An OpenRouter-native client therefore showed nothing on
  a direct turn and had nothing to replay, after which Kimi K3 stopped thinking
  on tool-loop continuation turns. On a Fireworks-direct answer the enclave now
  mirrors `reasoning_content` into `reasoning` and `reasoning_details` on every
  stream delta and on a non-streaming body (`reasoning_content` is kept), and
  replays an assistant turn's `reasoning_details` text as `reasoning_content`
  instead of dropping it. Only a parseable chat chunk naming
  `reasoning_content` is re-serialized; everything else passes through
  unchanged, and the fallback output counter is fed the original deltas so an
  aborted stream cannot be double- or under-billed. Nothing is retained or
  logged. The horse-power twin is PayPerQ/horse-power#1002; hp's conformance
  gate holds the two ports byte-equal.

| Register | Value |
|---|---|
| PCR0 | `2286edba1f7b9c778f6954ff8ae5b3dda7a5cc62f7b8371f384ace04fd993a730ea2bb5d08540d66666dc0fc32273db3` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `293e953a3d86ddde839bad7fc117fd1b99aeaf217a3232ae45b72c23036f1704a7a6561d3fec212bbdf4ff70fbea87d8` |

## v0.33.0 (2026-09-30) — upstream error bodies no longer name OpenRouter or PayPerQ's account with it

Built from `324f0ed` by CI run
[36756835310](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36756835310).
One measured change since v0.32.0:

- **#245** — OpenRouter is the terminal candidate and its answer was piped
  regardless of status, so a 4xx/5xx body reached the client byte-for-byte.
  That body carries a top-level `user_id`: OpenRouter's id for PayPerQ's
  organisation, one constant value on every request from every host, readable
  by any client with one bad model id. It can also carry the provider's name,
  links to openrouter.ai and the OpenRouter name itself. A passed-through
  error body is now buffered (bounded at 256 KiB) and sanitized before the
  extractor and rewriter see it: `user_id` and `metadata.provider_name` are
  deleted and the wording pass horse-power runs is applied to every string
  value. `error.message`, `error.code` and `error.metadata.raw` are kept. A
  body the sanitizer cannot process yields a generic error body, never a dead
  stream. An upstream error body is not query content, so this stays within
  the content-free rule. The horse-power twin is PayPerQ/horse-power#1000.

`PCR1` is unchanged from v0.32.0, so only `PCR0`/`PCR2` move.

`accepted_pcr0` carried `60c9da23` (incoming) and `212e3e96` (outgoing) during
the rollover (#254); `212e3e96` is pruned by this commit, after the fleet
refresh completed and every box reported the new measurement.

| | |
|---|---|
| PCR0 | `60c9da238a3ebc51444ef6b3d2ae7f12cd3531fca9f15ed2032eb90ba3eb7e313d2226034110ee60b079fb97c273a963` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `eb1ae2397e6fb41693511c80fc9cfafeed660f1b5f6505164dd2209b6cf173b305a5241a65dff458d3f4faf37bdf1df2` |

## v0.32.0 (2026-09-30) — routing receipt v2: the receipt names its request, its time and the served model

Built from `9af5baa` by CI run
[36729535518](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36729535518).
One measured change since v0.31.0:

- **#239** — A v1 receipt named a route and nothing else, so two requests
  for the same model produced byte-identical receipts and a signature taken
  from one verified for the other (measured on production, 2026-09-29). v2
  adds `request_id` (the caller's `x-request-id` when sent, with
  `request_id_source` saying who chose it), `issued_at` and `served_model`
  (what the upstream's answer named: its claim, under our signature). A
  response that is not an event stream now carries the signed receipt in the
  `Ppq-Routing-Receipt` / `Ppq-Routing-Receipt-Sig` headers. On a stream the
  receipt is written ahead of the first frame rather than the first byte, so
  upstream keep-alive comments precede it; `ReceiptGate` holds a first frame
  that arrives in pieces until it names its model, so the receipt never lands
  inside a line. See the README, "Attested routing receipts".

`PCR1` is unchanged from v0.31.0, so only `PCR0`/`PCR2` move.

`accepted_pcr0` carried `212e3e96` (incoming) and `8ef7fb63` (outgoing) during
the rollover (#244); `8ef7fb63` is pruned by this commit, after the fleet
refresh completed and every box reported the new measurement.

| | |
|---|---|
| PCR0 | `212e3e96ef9f4f15d01c38cec6dcb1651aa5b1d22175804f900670443d9d43880acc0e4999d4ac3ac6b31f1fb30a0d20` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `1bdd707059c194acef6abb3512d9e07cbc4c444bf83809c7f818b4b8a535144509f38021bd5326081f76e755ea911ef3` |

## v0.31.0 (2026-09-30) — OpenRouter quality floor, Venice-ignore merge, content-free request shape

Built from `97e230c` by CI run
[36660694031](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36660694031).
One measured change since v0.30.0:

- **#241** — Four routing and observability changes, each mirrored in
  horse-power where the conformance suites pin the parity:
  - The platform-wide `provider.ignore: ['venice']` is merged into a
    caller-supplied `provider` object instead of being dropped whenever one
    was present.
  - horse-power's optional `provider_floor` (a `provider.quantizations`
    allow-list computed from OpenRouter's live endpoint list) is validated and
    merged into the OpenRouter body; a caller's hard pin (`only`,
    `quantizations`, `zdr`, or an `order` without fallbacks) wins.
  - `prompt_cache_retention` joins the unhonored client fields, and a boolean
    `include_reasoning` is consumed like `reasoning.exclude`, so neither costs
    the direct route.
  - The settle trace carries a content-free `request_shape`: top-level field
    names, the model id the client sent, message/tool counts, an image flag,
    routing-directive values, and the `provider` object sent to OpenRouter.
    See the README's Observability section for exactly what leaves.

`PCR1` is unchanged from v0.30.0, so only `PCR0`/`PCR2` move.

`accepted_pcr0` carried `8ef7fb63` (incoming) and `d7bc06a5` (outgoing) during
the rollover (#242); `d7bc06a5` is pruned by this commit, after the fleet
refresh completed and settle rows from every box reported the new build.

| | |
|---|---|
| PCR0 | `8ef7fb63a7fea6c18c21064420faf3de77b07961b702957efac66d6cc9dc23c85c844944f74e95494d0a5c51a7371c2f` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `ef9055d65d0b862c97fbbc6ae067c2622fca0d774048be25c24e8a858d19b32e0a4caf94cd79325f58a00ec29fe4e6d0` |

## v0.30.0 (2026-09-28) — OpenAI `verbosity` is honored on the Bedrock candidate

Built from `baa3a5c` by CI run
[36453262251](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36453262251).
One measured change since v0.29.0:

- **#234** — OpenAI's top-level chat `verbosity` no longer makes the Bedrock
  candidate skip with `unsupported_field`. The eligibility gate admits it only
  for rows in the new `VERBOSITY_DIRECT_PROVIDERS` (bedrock) and only as
  `low | medium | high`; the projection forwards it for those rows and
  `bedrock.mjs` maps it to the Responses API's `text.verbosity`. Every other
  row keeps the existing `unsupported_field verbosity` skip, and an
  undocumented value on a Bedrock row skips as `unmappable_field`. Mirrored in
  horse-power's gate, where the eligibility-conformance suite pins the parity.

`PCR1` is unchanged from v0.29.0, so only `PCR0`/`PCR2` move.

`accepted_pcr0` carried `d7bc06a5` (incoming) and `918e94e2` (outgoing) during
the rollover (#235); `918e94e2` is pruned by this commit, after the fleet
refresh completed and the live attestation check against `api.ppq.ai` reported
the new measurement. As with every release, this publish follows the refresh
immediately: `ppq-private-mode` pins `current.pcr0` rather than the accepted
list, so its Nitro path for non-private models fails closed for as long as the
two disagree.

| | |
|---|---|
| PCR0 | `d7bc06a5dd6c17bb32eb7b8c04bf565085ec4e24779128ac757baa6b12a4312d5e4476a61698bc7be49ccfa5600940d7` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `9067249f0840f53c71d3d6c7c5efc4fe798b67b0741c32861a48ba910dd6e0d52f5b67a4fcdfaf5b171793cfe61433a3` |

## v0.29.0 (2026-09-24) — an upstream 4xx is named as the request's outcome in the settle trace

Built from `e80464c` by CI run
[36028694843](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/36028694843).
One measured change since v0.28.0:

- **#227** — when the upstream answers with a 4xx that the enclave passes
  through, the settle trace now carries `stream_end: upstream_error`. It used to
  say `clean`: the error body streams to completion like a served one, so
  `src.on('end')` named the outcome, and the early `finalize` that already
  counted `upstream_error_status` is an in-enclave counter that never crosses
  the settle. horse-power's request telemetry (#968 there) classifies an
  enclave request from `stream_end` alone, so a request the upstream had
  refused was being filed as `status: ok`. `setStreamEnd` is first-writer-wins,
  so naming the outcome where the 4xx is decided makes the later `end` a no-op,
  the same shape the client-abort path has always used.

  Verified on the dev enclave before this release: an independent build of
  `e80464c` reproduced this `PCR0`, and two requests OpenRouter rejects with a
  400 (`temperature: 7`, an invalid `response_format.type`) were recorded on
  staging as `upstream_error` / `upstream_error_status` / `http_status: 400`,
  with a normal request alongside them still recorded as `ok`.

`PCR1` is unchanged from v0.28.0, so only `PCR0`/`PCR2` move.

`accepted_pcr0` carried `918e94e2` (incoming) and `ce648df4` (outgoing) during
the rollover (#229); `ce648df4` is pruned by this commit, after the fleet
refresh completed and the live attestation check against `api.ppq.ai` reported
the new measurement. As with every release, this publish follows the refresh
immediately: `ppq-private-mode` pins `current.pcr0` rather than the accepted
list, so its Nitro path for non-private models fails closed for as long as the
two disagree.

| | |
|---|---|
| PCR0 | `918e94e2dfd3247279358dad148fc2085c9ce750c8cbda8365566ad1ebcdaa461e24f786de0ac79530aa5e4523502256` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `b6015be010e7b14625f7d6377f91de266e0093e467831b633b30ce164756dbdc3243fd21a4fae8337ec1c77b72d5a25a` |

## v0.28.0 (2026-09-23) — Venice's own system prompt is refused, as it always was on the direct path

Built from `2eb6a5b` by CI run
[35882060254](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35882060254).
One measured change since v0.27.0:

- **#224** — the enclave sends `venice_parameters.include_venice_system_prompt:
  false` on Venice candidates. Venice's schema declares that flag as a boolean
  defaulting to TRUE, so a body that omits it gets Venice's house prompt
  prepended. horse-power's direct adapter has always sent it
  (`services/directProviders/veniceAdapter.ts`); v0.26.0 ported Venice's
  tunnel, key and binding but not that body transform, and the gap only became
  reachable when the fleet roll on this date first keyed Venice here.

  It was a billing defect as much as a behaviour one, which is how it
  surfaced. Measured in production minutes after Venice came up keyed: "Say
  hello in five words." to `venice/gemma-4-uncensored` billed 19 input tokens
  through horse-power and 1578 through the enclave — about 1560 tokens of
  Venice's prompt charged to the caller on every request, roughly 38x the
  price for the same answer. On the behaviour side, these are the uncensored
  models the route exists to serve, and an upstream prompt PayPerQ neither
  wrote nor versions was shaping every reply.

  A caller cannot re-enable the house prompt: `venice_parameters` is not an
  allowed field, so a body carrying one is refused as `unsupported_field`
  before the assignment runs. Web search is not wired on this path; if it ever
  is, its keys join that same object, because `venice_parameters` is one JSON
  member and a later whole-object assignment would silently drop the flag.

`PCR1` is unchanged from v0.27.0, so only `PCR0`/`PCR2` move.

`accepted_pcr0` carried `ce648df4` (incoming) and `8a431e8b` (outgoing) during
the rollover (#225); `8a431e8b` is pruned by this commit, after the fleet
refresh completed and the live attestation check against `api.ppq.ai` reported
the new measurement. This publish follows the refresh immediately rather than
at leisure: `ppq-private-mode` pins `current.pcr0` rather than the accepted
list, so its Nitro path for non-private models fails closed — a 400, no leak —
for exactly as long as the two disagree.

| | |
|---|---|
| PCR0 | `ce648df41f5a3aa06a50a1231e6cb11c95c310fdd60aabf22d856a0d8d018923b632c4415322a749bde537a7085576df` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `515d9ba6c73025dae27105ee3bbe682883cea206e694147cdcd1750e8b1372dacccab5f0840ddfa388d7b8a97666cc53` |

## v0.27.0 (2026-09-23) — Tinfoil `private/*` models served in-enclave

Built from `924530f` by CI run
[35863583568](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35863583568).
One measured change since v0.26.0 (#212, with #220):

- **#210** — `private/*` (Tinfoil TEE) models move from horse-power into the
  enclave, in two classes told apart by path. **Class A**,
  `POST /private/v1/chat/completions`: the body is already sealed to Tinfoil's
  router by the client (ppq-private-mode, the Tinfoil SDK, the web app); the
  enclave cannot read it, relays the ciphertext, and bills from the router's
  usage-metrics header/trailer. **Class B**, a `private/*` model on
  `POST /v1/chat/completions`: the enclave verifies Tinfoil's SEV-SNP
  attestation itself (`@tinfoilsh/verifier`, offline given the ATC bundle),
  seals the body to the attested HPKE key, and decrypts the reply, so the
  ppq-private-mode proxy becomes optional. A private request never gains an
  OpenRouter fallback. New egress: `inference.tinfoil.sh` (vsock 9456) and
  `atc.tinfoil.sh` (9455). The Tinfoil key arrives like the other bearer keys
  (`tinfoil_key_ciphertext`, KMS-gated). `/private/attestation` serves a
  cached, single-flight bundle; a bare `X-Private-Model` id reads as its
  `private/` id (#220). Pairs with horse-power #954.

## v0.26.0 (2026-09-23) — Venice direct upstream, and smart routing moves into the enclave

Built from `65f9266` by CI run
[35811405428](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35811405428).
Two measured changes since v0.25.0, both of which move models that had been
refused or unreachable onto the enclave path:

- **#216** — `autoclaw/*` and `autorouter/*` are served here instead of being
  refused. They were the last chat models this proxy rejected outright
  (`400 model_rejected_smart_routing`), because the routing decision needs the
  decrypted prompt and the enclave deliberately never pulled in
  `@blockrun/clawrouter`. `src/smartRouting.mjs` ports the rules classifier
  only — `classifyByRules` plus `RulesStrategy.route`, no wallets, no x402, no
  pricing, no LLM fallback — and holds no tier table or keyword list of its
  own: horse-power answers `/authorize` with an `autoclaw` directive (profile,
  the four tier models, the agentic table, and the scoring, overrides and
  promotions verbatim) and the enclave validates that shape and classifies.
  Whole-directive rejection, like the `auto-router` allow-list; an hp that
  sends no directive still gets the old 400 rather than a silent fallback
  model. A tier or promotion model must be a plain slug, never `private/*` or
  another routing slug, because `resolveModel`'s refusals run before the
  decision is made. Settle carries `is_autoclaw` and `autoclaw_tier`. Pairs
  with horse-power #964.
- **#215** — Venice becomes a direct upstream: an allowlisted tunnel to
  `api.venice.ai` on vsock 9454, the key delivered through the init blob and
  sealed under the same CMK as the others, plus the family binding and the
  `venice` key source on `/health`. Venice-only ids exist nowhere else in our
  supply chain, so without this the enclave could only bail to OpenRouter,
  which cannot serve them.

`PCR1` is unchanged from v0.25.0, so only `PCR0`/`PCR2` move. Both changes were
rehearsed on the dev enclave against staging horse-power from a branch holding
the two merges, and verified again on the rolled production fleet: all four
Autoclaw and AutoRouter cases served the model the classifier predicted
(`SIMPLE` to `z-ai/glm-5.3-flash`, `REASONING` to `anthropic/claude-opus-5`, a
four-model custom list to its `MEDIUM` entry, a short list falling back to the
default profile), and each row landed with `isAutoclaw: true` and its
`autoclaw_tier`. Eight consecutive production probes after the roll succeeded,
against four of six failing on the boxes still running v0.25.0 before it.
Parity with horse-power's own path is enforced in CI by 216 decisions
generated from hp's `route()` calls.

Venice ships measured but unkeyed: `/ppq-enclave/venice-key-ciphertext` is not
provisioned yet, so boxes boot with `venice: absent` and Venice ids bail to
OpenRouter exactly as they did before this release. Provisioning the parameter
and refreshing the fleet completes it; no new image is needed.

`accepted_pcr0` carried `3fbd4502` (incoming) and `98efd12d` (outgoing) during
the rollover (#217); `98efd12d` is pruned by this commit, after the fleet
refresh completed and the live attestation check against `api.ppq.ai` reported
the new measurement. `e8484c17` stays: it is the incoming pre-accept for the
Tinfoil `private/*` release (#219), whose own rollover is still ahead.

| | |
|---|---|
| PCR0 | `3fbd4502449daf64e92ff97adf23c4de1de1ed98926ab99d205ac7fe5c1516f25f2e8bed2c1aed830032470404cd92cf` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `43889e9f12eb5b332e4d6d0133b113fd634c37bd9cbc97d1c9edffbc1772ac1d6751924e1134bf76fc7e25c45033edaf` |

## v0.25.0 (2026-09-22) — the served model is captured from the first chunk

Built from `19c749b` by CI run
[35745632762](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35745632762).
One measured change since v0.24.0:

- **#211** — the cost extractor captures the model that is serving a request
  from the first streamed chunk, not only from the usage frame. Since v0.23.0
  cancels the upstream the moment a client hangs up, an aborted stream never
  sees that frame, so its settle carried no served model: horse-power had
  nothing to price an aborted `openrouter/auto` stream with (Auto has no rate
  of its own) and stored $0 — three such rows in the 2026-09-22 abort audit.
  The settle's `model` is `usage.model || requested`, so an aborted Auto or
  alias request now lands on its row under the model that actually served it,
  with `autoModel` marking Auto: the same convention every completed row has
  always followed. Bounded to the slug shape and overridden by the usage frame
  when it arrives. Pairs with horse-power #953/#955, which price an Auto/alias
  estimate by the served model.

`PCR1` is unchanged from v0.24.0, so only `PCR0`/`PCR2` move. The dev box
reproduced `PCR0` from the same commit; on it, against staging, an aborted
Auto stream that had delivered 717 characters settled as
`anthropic/claude-sonnet-4.6`, `autoModel: true`, priced.

`accepted_pcr0` carried `98efd12d` (incoming) and `59c7b833` (outgoing) during
the rollover (#213); `59c7b833` is pruned by this commit, after the fleet
refresh completed and the live attestation check against `api.ppq.ai`
reported the new measurement.

| | |
|---|---|
| PCR0 | `98efd12d98e80fcdbdc12a0700e3ef1f1bfdce85d438cc3a7c23142919f1707c289a5f96f16ad02f06a91e46cdd0cea5` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `bb72df8d9e7417a6562edd405271b9f0207e02b9891a3106044215a9860025cbce31a22a42f5671ea7ccdb914987ec9d` |

## v0.24.0 (2026-09-21) — the pass-through waits 240 s for horse-power's status line

Built from `a469509` by CI run
[35652409731](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35652409731).
One measured change since v0.23.0:

- **#207** — the pass-through's wait for horse-power's status line goes from
  60 s to 240 s. It was the shortest link in the chain: Azure's front end
  answers an idle request at 230 s with its own 502, the nginx stream arm's
  `proxy_timeout` is 300 s, the NLB's idle timeout is 350 s. Once v0.23.0 put a
  `reason` on `passthrough_unreachable`, the residual failures read
  `CONNECT_TIMEOUT`, and one lined up exactly with a 63 s image generation
  that horse-power completed and billed after the enclave had answered 502 —
  nine such generations (63–186 s) in one ninety-minute window. At 240 s the
  enclave is the second to give up, so a client sees horse-power's answer or
  the front end's 502, never a spurious one. Streaming responses are untouched;
  the timer is cleared at the status line.

`PCR1` is unchanged from v0.23.0, so only `PCR0`/`PCR2` move. The dev box
reproduced `PCR0` from the same commit; on it, the same 12,000-token
non-streaming `/v1/responses` request answered 502 at 60.3 s on v0.23.0 and
200 after 88 s on this image.

`accepted_pcr0` carried `59c7b833` (incoming) and `98be05e6` (outgoing) during
the rollover (#208); `98be05e6` is pruned by this commit, after the fleet
refresh completed and the live attestation check against `api.ppq.ai`
reported the new measurement.

| | |
|---|---|
| PCR0 | `59c7b833b6f72dc3eef5a087d2e98ddc9239b8cae524dab3fac159d2e419a1a10a782c83804f810a2132876758b10943` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `71011f222b6b4ea9739ed153adfbb4689928908e39c2d4e855fc8c9894de6f4d9ef1a555456c2f2352e360352c87d98f` |

## v0.23.0 (2026-09-21) — abort cancels the upstream and settles the delivered output; pass-through hop reason

Built from `227a3cb` by CI run
[35625031701](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35625031701).
Three measured changes since v0.22.0, all on the chat stream and the
pass-through hop:

- **#201** — an upstream error after the client has hung up is no longer
  reported as `stream_failed`. Every such report since the api.ppq.ai flip was
  the enclave's own abort drain destroying the socket two minutes after the
  client left, paged as a failure nobody saw.
- **#204** — the upstream is cancelled the moment the client hangs up, and the
  settle carries the enclave's own o200k count of the output it delivered
  (`usage_source: counted`) when the usage frame never comes. Measured through
  OpenRouter for Fireworks, DeepSeek, Google and Anthropic: a 3 s abort billed
  16–18 percent of a full run and generation stopped at the abort, so the old
  "drain for 120 s because the provider bills the whole generation anyway"
  premise was false; it paid for two minutes of unread output and then billed
  the customer nothing (0/0 tokens) for what they had received.
- **#203** — `passthrough_unreachable` reports carry the hop's errno-style
  `reason`, `reused_socket` and `attempts` (the only way the cause leaves an
  enclave with no console); idle keep-alive sockets to horse-power are dropped
  after 30 s; a bodiless GET/HEAD/OPTIONS that fails on a stale pooled socket
  is retried once on a fresh connection.

`PCR1` is unchanged from v0.22.0 (same base digests and Debian snapshot), so
only `PCR0`/`PCR2` move: the signature of a source-only change. The dev box
built the same commit to the identical `PCR0` once 28 GB of stale Docker build
cache was cleared — a first attempt on the full disk had silently reused the
previous EIF, which is worth remembering before trusting any "build succeeded"
that does not show a fresh EIF timestamp.

`accepted_pcr0` carried `98be05e6` (incoming) and `82f9500f` (outgoing) during
the rollover (#205); `82f9500f` is pruned by this commit, after the fleet refresh
completed and the live attestation check against `api.ppq.ai` reported the new
measurement with the served SPKI and HPKE key committed in the document.

| | |
|---|---|
| PCR0 | `98be05e6ab26ba3db77fbebe0582f5c315b17bd269195af3d38564110a4de1469322dfd3a6d032b7805ec43dd996399b` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `c78424fd79ddc13d9edc1931e266bf3b0c76a67a8a63287e89e9cdd18c87368d40cbedfbf7338c4ec325b8ec0b8e8168` |

## v0.22.0 (2026-09-21) — structured-decision models served in-enclave (`/v1/decisions`)

Built from `f6dd83d` by CI run
[35594042099](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35594042099).
One measured change since v0.21.0:

- **#198** (closes #197) — OpenRouter's new `text->decisions` models (TypeSafe
  Jev) are refused on `chat/completions` and served only at
  `/api/alpha/decisions`. Every `api.ppq.ai` request lands here, and a path the
  enclave does not serve is passed through to horse-power in the clear, so a
  decisions call's `state` — exactly the kind of content chat keeps host-blind
  — would have been visible to PayPerQ. The enclave now serves
  `POST /v1/decisions`, `/decisions` and `/v1/systemone` itself
  (`decisions.mjs` + `server.mjs`): cleartext auth headers, optional EHBP
  unseal, a validator mirrored byte-for-byte in horse-power and gated by its
  conformance test, `/enclave/authorize` with `endpoint: 'decisions'` and an
  o200k input measure, one bounded JSON round-trip to OpenRouter over the
  existing tunnel, the answer passed through (EHBP-sealed for browsers), and
  a settle from the answer's inline `usage.cost`. The three paths join
  `ENCLAVE_ROUTES` so the api port serves them in-enclave. A usage-less 2xx
  is reported as the new `decisions_usage_missing` code. Routing receipts
  remain SSE-only, so a JSON decisions answer carries none (documented).

`PCR1` is unchanged from v0.21.0 (same base digests and Debian snapshot), so
only `PCR0`/`PCR2` move: the signature of a source-only change.

`accepted_pcr0` carried `82f9500f` (incoming) and `4a89e081` (outgoing) during
the rollover; `4a89e081` is pruned by this commit, after the fleet refresh
completed and decisions requests through `api.ppq.ai` were verified on every
target with production settle rows reading `isEnclave: true`,
`query_type: decision`, `cost_source: decisions-usage`.

| | |
|---|---|
| PCR0 | `82f9500f2770d26efba76358c728c5710af94d49092750d8a60120c0fef092887f26c655b5a97b5fa45afd9dd8a0a324` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `93505765929ba7fb245eb2d94774f3406cc7b6e7720ed3f06f7c4a483315913755f402c9df25acf07b210b9b32bb2cf4` |

## v0.21.0 (2026-09-21) — the issued certificate is the default TLS context; receipts signed by the served key

Built from `b1122ea` by CI run
[35578636896](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35578636896).
One measured change since v0.20.0:

- **#196** (fixes #195) — since the 2026-09-19 cutover, `api.ppq.ai` and
  `enclave.ppq.ai` presented the enclave's boot self-signed certificate
  (`CN=ppq-enclave-proxy`) to every client that negotiated TLS 1.2 or
  preferred RSA signatures — Windows Schannel among them — while TLS 1.3
  clients saw the Let's Encrypt certificate. `SNICallback` only *adds* a
  context to a connection; OpenSSL keeps the default context's RSA
  certificate selectable beside the issued P-256 one and lets the client's
  cipher order choose. The issued certificate is now the server's **default**
  context the moment it is installed (`servedIdentity.mjs`), the receipt
  signing key is chosen by the SPKI of the certificate a connection was
  actually served (so it cannot disagree with the attestation's
  per-connection commitment, #112), the boot key is P-256 like the ACME one,
  the receipt `alg` label follows the key type, and `/health` reports
  `served_default` so this class of failure is visible from outside.

`PCR1` is unchanged from v0.20.0 (same base digests and Debian snapshot), so
only `PCR0`/`PCR2` move: the signature of a source-only change.

**What it took to build.** The first two CI builds of `b1122ea` failed inside
Docker on the build host — a stale entry in the image layer database pointing
at an overlay directory that no longer existed — with 25 GB free and nothing
in the source at fault. Resetting the daemon's state (`/var/lib/docker` moved
aside; every build input is digest-pinned, so the re-pull is reproducible)
produced this measurement on the third run.

`accepted_pcr0` carried `4a89e081` (incoming) and `2823fe6c` (outgoing) during
the rollover; `2823fe6c` is pruned by this commit, after the fleet refresh
completed and every `api.ppq.ai` target was verified serving the Let's Encrypt
certificate on a TLS 1.2 handshake with `served_default.boot = false`.

| | |
|---|---|
| PCR0 | `4a89e081331db3fc3f7982b03eb02ae5a2abe240bdfca29c6fd4ba008a01c02d7347dcb8e7009b77ad200b004869403d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `164eddebad22ed0631d2a2d9bef1e45d794f4579fa003a3174eb4ee30fa556fb4d6c65e0bc6514b8aa53be47044af306` |

## v0.20.0 (2026-09-18) — pass-through gated on the PROXY port, api.ppq.ai on the certificate

Built from `231af5b` by CI run
[35372741045](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35372741045).
One measured-`src` change since v0.19.0:

- **#186** — the transparent pass-through to horse-power now applies only to
  connections that arrived through the PROXY-protocol port *with a client
  address in the header* (the api path). On the plain port, the one
  enclave.ppq.ai uses, routes the enclave does not serve return 404 whatever
  the init blob says, and
  no proxied request leaves without the MAC'd client address horse-power
  rate-limits and geo-blocks by. Found on the dev box: with a pass-through
  host configured, v0.19.0 proxied `/v1/models` on both ports. The same PR
  carries the api NLB and nginx-arm tooling (host scripts and workflows, not
  measured).

`PCR1` is unchanged from v0.19.0 (same base digests and Debian snapshot), so
only `PCR0`/`PCR2` move: the signature of a source-only change.

**Reproducibility WAS independently confirmed for this release:** the same
source built on the dev host produced byte-identical `PCR0`/`PCR1`/`PCR2` to the
CI run, and the dev enclave passed the 20-check regression and the 9 PROXY
protocol checks through the arm before the cutover.

**What this release also changed operationally, and what it cost.** The
cutover carried `ACME_DOMAIN=enclave-direct.ppq.ai,enclave.ppq.ai,api.ppq.ai`
(plan W4.1), and the enclave serves its stored certificate only when it covers
every configured name, so the swapped authority came up with no certificate
until CI issued the three-name one. That, together with a fleet refresh baked
from a build host whose on-disk EIF was newer than its running enclave
(fixed in #189), put a self-signed certificate on `enclave.ppq.ai` for about
sixteen minutes in two windows on 2026-09-18. The certificate now covering all
three names was issued through the renewal client pinned to the authority's
attested key (#191). Rule from this: never change the certificate name set in
the same step as a cutover; issue the certificate first through CI, then
re-init.

`accepted_pcr0` carried `2823fe6c` (incoming) and `93278c8f` (outgoing) during
the rollover; `93278c8f` is pruned by this commit, after the fleet refresh
completed and both `enclave.ppq.ai` targets were verified attesting `2823fe6c`
with the three-name certificate from the sealed store.

| | |
|---|---|
| PCR0 | `2823fe6c89a7a6ddf0fc68804ea79a927afe5b9e61e8fc175df9a4656cbddfb773f4103cb95a06f12434cfa31a61b73e` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `515abfd9d180ba5569c73809c417460b7310bbfaf86aba558b60d2cee5ab861d7944448a7c2fb97c17fa762b4b7359c9` |

## v0.19.0 (2026-09-18) — in-enclave input token count, api pass-through, observability, PROXY protocol

Built from `21254a0` by CI run
[35301178650](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/35301178650).
Four measured-`src` changes since v0.18.0:

- **#172** — the enclave counts its own input tokens (`gpt-tokenizer` o200k,
  pinned, zero deps) and reports media parts by size, so horse-power's
  pre-flight bound stops reading a base64 attachment as millions of tokens. The
  byte bound it replaces refused affordable private-mode requests — 38 in the
  24h before this release, across 14 users, each silently answered on the
  NON-private path. Counting is sliced (BPE is quadratic on whitespace-free
  runs) and yields, since it runs before horse-power authenticates the caller.
- **#176** — thin path check + transparent pass-through to horse-power for
  routes the enclave does not serve (api.ppq.ai step 1). **Inert here:**
  production init blobs set no `passthrough_host` (`/health` reports
  `passthrough: false`).
- **#177** — content-free trace on every settle, new failure codes, counters on
  `/health`.
- **#179** — PROXY protocol v1/v2 on a second inbound port, so the enclave can
  learn the client address on the api path. **Inert here:** nothing sets
  `INBOUND_PP_LISTEN_PORT` on `enclave.ppq.ai`.

`PCR1` is unchanged from v0.18.0 (same base digests and Debian snapshot), so
only `PCR0`/`PCR2` move: the signature of a source-only change.

**Reproducibility WAS independently confirmed for this release:** the same
source built on the dev host produced byte-identical `PCR0`/`PCR1`/`PCR2` to the
CI run, and the dev enclave served attested chat, tool calls, images, a 150 KB
document and a 100k-character unbroken run before the cutover.

`accepted_pcr0` carried `93278c8f` (incoming) and `fbaeb209` (outgoing) during
the rollover; `fbaeb209` is pruned by this commit, after the fleet refresh
completed and `enclave.ppq.ai` was verified attesting `93278c8f`.

## v0.18.0 (2026-09-10) — agentic Claude on the direct seam + route observability + GPT-6 Astra on Bedrock

Built from `7663c60` by CI run
[34517177273](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/34517177273).
Two measured-`src` changes since v0.17.0, both mirrors of merged horse-power PRs:

- **#164** — keep agentic Claude on the direct seam. opencode (via the AI SDK)
  replays a prior assistant turn's thinking as a `reasoning` content part on
  every subsequent turn; the gate bailed it `non_text_content` → OpenRouter,
  which is why ~88% of enclave Claude traffic (opus-5/sonnet/fable) fell back
  while single-turn haiku served direct (2026-09-10 OR-share audit). The gate
  now tolerates reasoning-family content parts on assistant turns (Anthropic-row
  only) and the translator drops them; a block-less assistant turn still bails.
  Also records `route`/`route_bail_reason`/`route_bail_field`/`direct_provider`
  in the settle meta, so direct-vs-bail is finally visible on the enclave.
- **#165** — Bedrock us-west-2 tunnel for GPT-6 Astra; native image blocks and
  the dropped sampling knobs on the Bedrock adapter; eligibility re-sync.

Every other commit in the `b978b9b..7663c60` range touches only
`attestation/` (the v0.17.0 publish/pre-accept) — not measured. `PCR1` is
unchanged (same node/go/AL2 base digests and Debian snapshot as v0.17.0), so
only `PCR0`/`PCR2` move: the signature of a source-only change.

Attested by CI: download that run's `PCR.json` and
`gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`. As with the
recent releases, reproducibility was not independently re-confirmed — the
measurement was built once, by CI.

`accepted_pcr0` carries `fbaeb209` (incoming) and `f2a9a354` (outgoing) for the
rollover; **prune `f2a9a354` once the swap is verified.**

| Field | Value |
|---|---|
| Source commit | `7663c60` |
| PCR0 | `fbaeb2092ba1c88d011fe4f000e5512e4696f89bdf65b3b2cfee311ed5dc8f65e4d08cc0e55da425f04bbeac95f89751` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `c090b98a92f38f2e663144a1cea3b7795dd65daead0f9727a820d886bf8fd5d11f474307378064a6a35cf571e3bc49ba` |

## v0.17.0 (2026-09-10) — billing hardening: settle id, output cap, settle on stream error

Built from `b978b9b` by CI run
[34467563296](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/34467563296).
One measured-`src` change since v0.16.0, `server.mjs` only (#161), from the
2026-09-10 security review of the billing path:

- **Enclave-minted settlement id.** The settle idempotency key was the
  *client's* `x-request-id`: reuse one header value and every request after
  the first was served and never billed (proved live on prod). The enclave now
  mints `settle_id` per request and sends it alongside the client id; hp
  (horse-power #907) claims on `settle_id` and keeps the client id on the
  metadata row. An older hp ignores the field and behaves as before.
- **Output cap from hp.** authorize now returns `max_tokens_cap` — the output
  the caller's balance can still pay for after the input — and the enclave
  applies `max_tokens = min(requested, cap)` (and `max_completion_tokens`)
  before the payload snapshot, so every upstream body carries it. Closes the
  "balance > $0 was the only check" hole behind HORSE-POWER-2E. Absent from an
  older hp → no cap.
- **Settle on stream error.** `upRes.on('error')` skipped settlement entirely;
  it now settles exactly once from whichever of `end`/`error` fires first,
  carrying whatever usage / generation id the stream had reported.

Every other commit in the `02c57da..b978b9b` range touches `scripts/`, the
`README`, or `attestation/` — none of it measured. `PCR1` is unchanged (same
node/go/AL2 base digests and Debian snapshot as v0.16.0), so only `PCR0`/`PCR2`
move: the signature of a source-only change. The enclave suite (331/331) passes.

Cutover run 34470424951 (11:16Z, KMS grant → swap → verify → smoke test), fleet
refresh 34470575999. Attested by CI: download the build run's `PCR.json` and
`gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`. As with the
recent releases, reproducibility was not independently re-confirmed.

`accepted_pcr0` was pruned to exactly `f2a9a354` at publish; the outgoing
`d1c7cd7b` (v0.16.0) and the never-pruned `a8b1794c` (v0.15.0) are gone from
both the accept-list and the CMK.

| Field | Value |
|---|---|
| Source commit | `b978b9b` |
| PCR0 | `f2a9a3547ccfb14951802e8ee7188605300571f7534dd4ea16b10933b2293c93f988b722fec9f7478e5ae1abfbd184c0` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `69b7a3177d5688d7a61b8098a6f16b7a1fd5a7555eee5edf14a74c04b60dcada9e29f8f94436f22a41b5744be9e2b4ee` |

## v0.16.0 (2026-09-09) — cache-mark cap: slice(-0) edge fix

Built from `02c57da` by CI run
[34403106583](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/34403106583).
One measured-`src` change since v0.15.0, a mirror of merged horse-power PR #904:

- **#158** — fix a latent bug in the cache-mark cap (#151). When four or more
  system-block marks already fill the 4-breakpoint budget, the tail count is
  zero and `turnMarked.slice(-0)` read as `slice(0)` — the *whole* array — so
  every turn mark was re-admitted, shipping >4 breakpoints and drawing the exact
  Anthropic 400 the cap exists to prevent. The tail count is now guarded to zero
  explicitly. Reproduced: 4 system + 2 turn marks kept 6 before, 4 after. The
  common opencode over-marking case (0 system + N turn) was always handled
  correctly and is unchanged.

Every other commit in the `20f6c93..02c57da` range touches `scripts/`, the
`README`, or `attestation/` — none of it measured. `PCR1` is unchanged (same
node/go/AL2 base digests and Debian snapshot as v0.15.0), so only `PCR0`/`PCR2`
move: the signature of a source-only change. The `anthropic` translator suite
(37/37) passes with the new 4+-system-marks regression test.

Attested by CI: download that run's `PCR.json` and
`gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`. As with the
recent releases, reproducibility was not independently re-confirmed — the
measurement was built once, by CI.

`accepted_pcr0` carries `d1c7cd7b` (incoming) and `a8b1794c` (outgoing) for the
rollover; **prune `a8b1794c` once the swap is verified.**

| Field | Value |
|---|---|
| Source commit | `02c57da` |
| PCR0 | `d1c7cd7b2ac30b5a37e214634961c98d49e885d36e1543e75b1065d09086f82d62feeac55197953df5e58d3f28c93936` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `25e7d3129d16a6355bda3c350c6910c1ea1bd2c8966c7c0b3563b2b80f7e2a6f6ea9dce2851b5aa1fab56651cb298467` |

## v0.15.0 (2026-09-09) — Tier 1 direct-route fixes (cache-mark cap, safety_settings)

Built from `20f6c93` by CI run
[34304564139](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/34304564139).
Two measured-`src` changes since v0.14.0, both mirrors of merged horse-power
PRs closing direct-route fallbacks found in the 2026-09-08 routing audit:

- **#151** — cap caller `cache_control` marks at Anthropic's 4-block limit
  (system-block first, then the most recent turns) and carry system-message
  marks onto their translated `system` block. opencode marks more than 4 chat
  messages, which was a guaranteed 400 (311 sonnet-5 schema failures/day) that
  fell the request back to OpenRouter.
- **#152** — pass Gemini `safety_settings` through to Vertex. The compat
  surface accepts and honors the top-level array (live-probed 2026-09-08), so
  forwarding it direct reproduces the OpenRouter/Google result instead of
  over-filtering; ~$82/day of Gemini traffic bailed on it before.

Every other commit in the `f031069..20f6c93` range touches workflow files,
`scripts/fleet`, or the cert-renewal path — none of it measured. `PCR1` is
unchanged (same node/go/AL2 base digests and Debian snapshot as v0.14.0),
so only `PCR0`/`PCR2` move: the signature of a source-only change. Enclave
suite 329/329.

Attested by CI: download that run's `PCR.json` and
`gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`. As with the
recent releases, reproducibility was not independently re-confirmed — the
measurement was built once, by CI.

`accepted_pcr0` carries `a8b1794c` (incoming) and `ad76f6e6` (outgoing) for the
rollover; **prune `ad76f6e6` once the swap is verified.**

| Field | Value |
|---|---|
| Source commit | `20f6c93` |
| PCR0 | `a8b1794ccd9d7612c03bfa69736020168ccc8b144b0cce37a72a8f482ba4b59ed3e90f1289c4d4a302e9fb9a5a067057` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `a774f86fb563f36107fa8f0fe0b287f847ce3d47b7665eb8f4a556a6bde3862201c5c800f01d620a0173f706cac4ae14` |

## v0.14.0 (2026-09-08) — certificate renewal for a fleet (DNS-01 from CI, key in-enclave)

Built from `f031069`. Behind the load balancer a TLS-ALPN-01 validating
handshake lands on a random box, so in-enclave renewal cannot work for a
fleet. Now: exactly one box is the **renewal authority**; in `dns01-ci` mode it
hands CI a CSR over a fresh in-enclave key (`POST /acme/csr`), CI proves the
names with a DNS record (the GoDaddy token never enters the enclave) and
brings the chain back (`POST /acme/install`); the enclave installs only a chain
that is **for its pending key, covers every name, and ends at ISRG Root X1/X2**,
then seals and saves it to S3 for the fleet. Both routes are 404 unless this
box is the authority, in `dns01-ci` mode, and the bearer token matches.
Non-authority boxes never order and never write the store.

Rehearsed against Let's Encrypt staging end to end (run 34276712978): CSR →
`_acme-challenge` TXT visible at every authoritative nameserver → both names
validated → chain verified against the CSR → discarded. `/health` gains
`acme_renewal`. Also in this measurement: the cluster's worker→primary RPC.

`PCR1` unchanged. Enclave suite 328/328 on Node 22.

| Field | Value |
|---|---|
| Source commit | `f031069` |
| PCR0 | `ad76f6e6c34477e9ccd08c6882b24919bd7d00d86c1463b0b42fcc2dd742ee71f7d4dd55dea6c75f6c7232e4484b8a45` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `1316e0e0f487747a0189a0a5c4a5644b68cb17fec3a7358a4d460a52bb6147529066302b8e3972a218d9a1750d2daeeb` |

## v0.13.1 (2026-09-08) — inbound listen backlog

Built from `dc0157c`. Both inbound forwarders (host `nginx → :8443 → vsock`,
enclave `vsock → node`) ran with socat's default listen backlog of **5**; a
burst of 24 simultaneous connections overflowed it and reset one. Now
`backlog=1024` on both. A per-box ceiling the whole cluster shared, found by
the two-worker sweep. `PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `dc0157c` |
| PCR0 | `081e082a479139ac3765f1d9598f80d48c93716ca765e6ab7129997dd1777817057f2541d39c773431d45cbd0aa89ce8` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `2c3dafadd9f267114bd20344af6b8b9a59f14dc2cbbf9da3073fce73cd5931a24fcf76a7ef964855ca506a24f594770d` |

## v0.13.0 (2026-09-08) — the enclave runs a cluster

Built from `fd1a688`. **Scaling step 5 (#52): N Node workers behind one identity.**

The enclave was one event loop, so a bigger instance changed nothing. Now
the PRIMARY owns everything single-writer — unsealing the store, the EHBP
identity, ACME orders and store saves, the host's credential pushes — and
hands state to WORKERS over IPC, all inside this one measured image. Workers
only serve, on the cluster-shared port. A TLS-ALPN-01 validating handshake
lands on whichever worker the kernel picks, so an order waits until every
worker acknowledges the challenge certificate; active challenges and issued
certificates are part of worker state, so a replacement worker comes back
complete.

**Off by default.** `enclave_workers` in the init blob (cutover input
`workers`) unset or `1` is one process, exactly as before. The cutover also
takes `cpus` / `memory_mib` for the enclave itself.

Proven in production on today's 2-vCPU box with `workers=2` (cutover run
34239084553), 20 fresh connections:

```
10 × worker 1   hpke_identity=store   key ea2cb8a9…
10 × worker 2   hpke_identity=store   key ea2cb8a9…      (same key as v0.12.0 boot 1)
```

`/health` gains `hpke_public_key`, `workers`, `worker`, `pid`. `PCR1`
unchanged. Enclave suite 318/318 on Node 22, including a real two-worker
cluster of the server that SIGKILLs a worker and requires the replacement to
present the same key.

| Field | Value |
|---|---|
| Source commit | `fd1a688` |
| PCR0 | `872a6397ef77fb243a9b609c9a57fdeed19351461be38bf265b707e0b8767bc406fff881156ba266d529fd2c35f71058` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `223499a0b13ec7ca75ad825b200589b9064c9249575a656b9b610b08a5fa7e35d7ecdadaf60cd713e6023bb1b10ed3cf` |

## v0.12.0 (2026-09-08) — the EHBP identity survives a restart

Built from `4d19900`. **The first scaling rotation (#52).**

The HPKE keypair browsers seal their request bodies to was generated per
process and forgotten, so every restart — and any second box — rotated it
underneath clients that attest on one connection and seal on the next. It now
rides in the KMS-sealed certificate store (#83 machinery): unsealed at boot
when the store holds one, generated and persisted **exactly once** when it does
not, and reported on `/health`:

| `hpke_identity` | Meaning |
|---|---|
| `store` | unsealed from the store — the only steady-state answer |
| `generated` | the store held none; persisted this boot (`hpke_identity_persisted`) |
| `rejected` | the store holds an identity this image could not load; served on a fresh key, **never overwritten** — needs a human |

`rejected` is the fail-closed rule from the ACME-directory no-op applied to the
identity: an authenticated-but-unloadable value is evidence of a fault, not
material to rotate.

The proof, across two boots on this measurement:

```
boot 1  hpke_identity=generated  hpke_identity_persisted=true   public_key=ea2cb8a91027ef5205d8d6987d6a6563b6e3bd3488b0fcbb8d1b9116001e4367
boot 2  hpke_identity=store      hpke_identity_persisted=true   public_key=ea2cb8a91027ef5205d8d6987d6a6563b6e3bd3488b0fcbb8d1b9116001e4367   (identical)
```

Also in this release, not measured: `scripts/check-live-attestation.mjs` runs
in the drift workflow — the client's chain walked from outside (nonce'd
attestation verified against the pinned Nitro root; signed PCR0 vs published;
signed `user_data` vs the SPKI on the attestation's own connection; advertised
HPKE key vs the signed one; `hpke_identity` must be `store`).

`PCR1` unchanged. Enclave suite 310/310 on Node 22.

| Field | Value |
|---|---|
| Source commit | `4d19900` |
| PCR0 | `51c6c7cc49df82a112e444de6e1e48eff6b77c8d91735419ea7b72e339f57de0c882bd7f2add49f729044c2a8416b089` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `058d9fe0e4597031ec76a1e4162b27b0e7004bc8a5fd5f5b5df4db2bf8fbd0e130b9be15f7bb89c1a6ec207857db4879` |

## v0.11.0 (2026-09-07) — TLS terminates inside the enclave

Built from `e09d822`. **The release the TLS epic (#52) existed to reach.**

`enclave.ppq.ai` now terminates TLS **in the enclave**, with a browser-trusted
Let's Encrypt certificate (SAN covering both hostnames) whose private key was
generated in the enclave and has never left it. nginx prereads SNI and forwards
bytes; it holds no key for either name and cannot read the stream.

The check that matters, and that could not have passed before:

```
served   SPKI sha256      = 273b23f41531b8ff067e052c89188e3a4b99a0850fb2020e0c41f620501240ba
attested cert_spki_sha256 = 273b23f41531b8ff067e052c89188e3a4b99a0850fb2020e0c41f620501240ba
```

Until now the attestation committed to the enclave's certificate while nginx
terminated with a different one, so a TLS-binding check against this hostname
failed by construction. `curl` without `-k` returns `200 verify=0`, and
`client/verify-receipt.mjs --host enclave.ppq.ai` passes every check.

**Client-side crypto is no longer required for host-blindness on this path** —
the adoption barrier the epic was written to remove. EHBP remains the browser's
answer and is not redundant: a page cannot read its own TLS peer certificate.

Also in this measurement:

- **`/health` reports the SERVED certificate** — issuer, expiry and a `staging`
  flag per name. `acme_store: "ok"` means sealing works, never that the intended
  certificate is installed, and that gap hid a silent no-op earlier the same day.
- **SAN certificates** — one order covering both hostnames, against a
  duplicate-certificate limit scoped to the registered domain.
- **Receipts signed with the key the attestation commits to** (#112).
- **An unrecorded ACME directory fails closed**, after a compatibility shortcut
  that accepted "unknown" grandfathered in the very staging certificate a
  production flip was meant to replace.

`PCR1` unchanged. Enclave suite 302/302 on Node 22.

| Field | Value |
|---|---|
| Source commit | `e09d822` |
| PCR0 | `f2d49c19d40cf8fa786ed6b1259604c01769d85582047e98e614ca74f3aab4374bffc335da35d208bc39fa7c168df22f` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `55ea50807b97b0019b7c91badd9fcdbab0371d611155f18454680054c19c9f52a5a4ed6a05c885784fff6e68adcb928c` |

## v0.10.1 (2026-09-06) — the sealed store actually works

Built from `8609f70`. **First successful attestation-gated `GenerateDataKey` in
this system's history**: `/health` reports `acme_store: "ok"`, meaning the
enclave sealed a payload under the CMK and unsealed it again, with KMS releasing
the data key only against a matching PCR0.

v0.10.0 shipped the store and it did not work. Two bugs, both the same mistake —
this module's kmstool invocation diverging from `boot.sh`'s, which decrypts four
provider secrets in production on every boot and is the reference that works:

- **A conditionally-omitted `--aws-session-token`.** kmstool *requires* it
  (`"--aws-session-token must be set"`, `exit(1)`) and then dereferences it
  unconditionally. So `genkey` died at the argument check before any KMS call.
  The code comment had the requirement backwards. This is why `decrypt` worked
  and `genkey` did not, from the same enclave with the same credentials.
- **A `--key-id` on the unseal.** kmstool forwards `key_id` *and*
  `encryption_algorithm` straight to `aws_kms_decrypt_blocking`; sending one
  without the other failed every unseal. `boot.sh` sends neither, and a
  symmetric CMK needs neither.

Neither was caught by a test, because the tests substituted the KMS backend
wholesale and never inspected the command line. The argv is now built by
exported `genkeyArgs`/`decryptArgs` and asserted directly.

Also required, and separately real: the host role's `kms-and-logs` inline policy
granted `kms:Decrypt` only. `kms:GenerateDataKey` was added — necessary, but not
sufficient on its own.

`PCR1` unchanged, bases identical to v0.10.0. Enclave suite 286/286 on Node 22.

CI-attested: run
[34050972467](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/34050972467).

| Field | Value |
|---|---|
| Source commit | `8609f70` |
| PCR0 | `3838dc9ba469e991140035a5ae1b80015024bac838d5e6dc06fdf48ccdc350d701c4deef55f9a021173f8cbe1a1c0e34` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |

## v0.10.0 (2026-09-06) — the enclave keeps its certificate

Built from `369725c` (#96 + #97). **Two rotations' worth of change in one
image**, deliberately: a cutover drains attestation coverage for roughly 45
minutes, so the cost is per-rotation, not per-change.

- **Sealed certificate store (#83)** — the gate for in-enclave TLS. The enclave
  has no disk, so an ACME certificate died with every restart, and Let's
  Encrypt allows five duplicate certificates per week. Now the certificate is
  sealed under the attestation-gated CMK, kept by the parent, and reloaded on
  the next boot. A confidential VM can keep a plain cache directory because SEV
  puts the disk inside the trust boundary; Nitro has no storage inside the
  boundary, so the cache lives on the parent and is sealed on the way out. An
  in-memory cache persists nothing and has exactly the gap this closes.

  The enclave **cannot encrypt**: `kmstool_enclave_cli` offers `decrypt`,
  `genkey` and `genrandom` and no `encrypt`. So sealing is envelope encryption
  via `genkey`, and unsealing the wrapped data key is the attestation-gated
  step. Ships INERT — without `acme_store_key_id` nothing runs and `/health`
  reports `acme_store: "absent"`, which is what this release does.

- **`Access-Control-Expose-Headers` now set by the enclave** (#52 phase 3
  prerequisite). nginx supplies it today; retiring nginx without this would
  break every browser client, and no Node test could catch it because Node
  ignores CORS entirely.

- **`is_online` parity with horse-power** (#8). Settle tested `plugins` alone,
  so Auto mode — which declares the `openrouter:web_search` tool, and is the
  default for a user who never touched the setting — was recorded as offline.

- **kmstool sources pinned to commits, not tags** (#20, git half). A tag is a
  moveable pointer; upstream could retarget one and this stage would build
  different code under the same PCR0. All 12 clones now assert the commit they
  land on. `yum` and the rustup installer remain unpinned.

`PCR1` unchanged, and every base image byte-identical to v0.9.0 — only PCR0 and
PCR2 moved, the expected signature. Tenth consecutive zero-downtime rotation.
Enclave suite 274/274 on Node 22.

CI-attested: run
[34025466099](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/34025466099);
`gh attestation verify` passed.

| Field | Value |
|---|---|
| Source commit | `369725c` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `f08283e20b932f7c3d8e045daa4c264ed4380b13d43831f779332b461667c6a4e7cc8026dd2da46cdd5056f1ec88cf37` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `82500d5529faacb33d5803fe53c3f426fdde9719e7520870b9c46f91d0f0ab501d9780aa0388d70a951ca1a625e74141` |

## v0.9.0 (2026-09-04) — the routing receipt becomes usable

Built from `2e1ffc7` (#90).

The receipt has been correct and unforgeable since #58, and **no user had ever
seen one**. Nothing in the web app read it, the README did not mention it, and
there was no verification tooling -- so the anti-fraud property existed only for
someone willing to hand-write a COSE parser. Evidence nobody can reach is not
evidence.

- `client/verify-receipt.mjs` walks all four links rather than asserting any:
  fetch `/attestation`, hash the certificate SPKI, require that hash to appear
  INSIDE the NSM-signed document, then verify the receipt signature against it.
  The third step is load-bearing -- without it a host could hand you any key and
  sign anything with it. The script also flips the `upstream` field and shows the
  signature breaking, so tamper-detection is demonstrated rather than claimed.
- A README section stating the property AND its limits: not the PCR0 pin, and on
  an OpenRouter route the guarantee stops at OpenRouter's door.
- `upstream_model` was **null on every OpenRouter receipt** -- the route where it
  matters most, because hp rewrites `payload.model` there (auto-router selection,
  aliases, variant suffixes) and that rewrite is otherwise invisible to the
  client. Now read from the transformed payload: the receipt states what was
  SENT, and the gap between that and what was asked is what it exists to expose.

Verified on the live enclave after cutover:

```
route                     = openrouter
upstream                  = openrouter.ai
requested_model           = openai/gpt-4o-mini
upstream_model            = openai/gpt-4o-mini   <- was null
upstream_selects_provider = true
```

Ninth consecutive zero-downtime rotation. Enclave suite 241/241 on Node 22.

CI-attested: run
[33884607307](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33884607307);
`gh attestation verify` passed.

`PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `2e1ffc7` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `8cf2351ebaf6a4d6e226a74b351bab17bb31fea980da763f045b9ff88c887b1639ba653cde3f8eb3d5a3e68a1c0fab69` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `ba999af94218b5666df54e5f8afd4c2fcd512311a77fa2879991db93c8a41784b4bd9c8b172fa1fa05464d594c4ef136` |

## v0.8.0 (2026-09-04) — /health reports each secret's delivery path

Built from `fd644a9` (#86) -- the commit the build ran at, not main's tip, which
moved on with #88 before this was published.

Closes #85, and immediately proved the thing #11 could previously only argue
from source.

`boot.sh` prefers an attestation-gated KMS decrypt and falls back to the
plaintext init channel. The fallback is correct -- a key problem must never cost
users their answers -- but it made a working decrypt and a silently failed one
indistinguishable from outside. The path was announced only via `log()`, which
writes to the enclave console, and reading that console requires `--debug-mode`,
which zeroes every PCR and so can never run in production.

`/health` now carries `key_sources`. The first response after this cutover:

```json
{"openrouter":"init-plaintext","fireworks":"init-plaintext",
 "anthropic":"init-plaintext","vertex":"init-plaintext"}
```

Every provider secret arrives ungated. The attestation-gated KMS path has never
run in production -- previously an inference from the cutover sending only
`*_PLAINTEXT`, now a single `curl`.

Five values rather than three: `init-plaintext-after-kms-failure` is kept
distinct from `init-plaintext` because it IS the silent failure, and an unset
marker reports `unknown` rather than `absent` so an un-instrumented boot cannot
read as an all-clear. Branch names only -- no key material, no lengths, since
the endpoint is public. A diagnostic rather than an attested claim: nginx can
still rewrite it, the same reason receipts ride inside the sealed body (#58).

**Rotation note.** This was the first cutover to exercise #84's KMS allow-list
steps. The grant worked; the prune's guard fired on a stale read (`GetKeyPolicy`
is eventually consistent) and was skipped, leaving a retired measurement able to
decrypt. The drift check caught it -- `CMK allows 3, expected at most 2` -- and
#88 fixed the read. Second eventually-consistent API to produce a wrong decision
today; the first was GitHub's search index (#78).

Eighth consecutive zero-downtime rotation. Enclave suite 241/241 on Node 22;
the five `boot.sh` branch tests execute the real fragment lifted from `boot.sh`
with `kmstool` stubbed, and were mutation-tested in both directions.

CI-attested: run
[33880110261](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33880110261);
`gh attestation verify` passed.

`PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `fd644a9` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `62c945ec3fecf1848cad18f5df4f252ad31a60de7b21b4926ef1acf122b094cfa447ad0a84848ef558d1ef1018781dff` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `ba999af94218b5666df54e5f8afd4c2fcd512311a77fa2879991db93c8a41784b4bd9c8b172fa1fa05464d594c4ef136` |

## v0.7.0 (2026-09-04) — in-enclave ACME (dormant), phase 1 of #52

Built from `0aab7e9` (#57).

The enclave can now obtain its own browser-trusted certificate: a hand-rolled
ACME client on `node:crypto` with **zero dependencies**, validating over
TLS-ALPN-01 -- a challenge answered inside the TLS handshake on port 443, so it
needs no port 80, no DNS credentials in the enclave, and no host cooperation
beyond forwarding bytes. The private key is generated inside the enclave and
never leaves it, which is the whole point: today nginx on the parent holds the
`enclave.ppq.ai` key and terminates the browser's TLS, so host-blindness rests
entirely on the EHBP seal and client-side encryption is mandatory.

**This ships DORMANT on production and changes no serving behaviour.** An order
starts only behind `ACME_DOMAIN`, which the cutover workflow never sets, and the
directory defaults to Let's Encrypt *staging* regardless. Turning it on for real
waits on #52 phase 2's sealed certificate store, and that ordering is not
caution for its own sake: production allows five duplicate certificates per week
per registered domain, so without a sealed store every enclave restart would
spend a slot -- and there have been seven restarts in three days. The failure
mode is being locked out of our own TLS with a week-long fuse.

Proven end-to-end on the dev enclave against LE staging: 7 seconds from account
registration to issued certificate, after which the attested SPKI equalled the
served SPKI.

Also closes phase 4 of #52 ahead of schedule. `connectionSpki()` derives the
SPKI per connection instead of once at boot -- the trap is that
TLS 1.3 resumption never calls `GetCertificate`, so a stale process-global makes
`/attestation` commit to a certificate the client never saw. Underneath it sat a
second bug worth recording: `getCertificate().pubkey` is SPKI DER for RSA but the
raw uncompressed point for EC, and ACME issues P-256 -- so a local reproduction
using RSA passed and hid it. The fix goes through `cert.raw` and `X509Certificate`.

Seventh consecutive zero-downtime rotation. Pre-accepted (#81), convergence
confirmed, #50's guard passed.

CI-attested: run
[33869112491](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33869112491);
`gh attestation verify` passed and the artifact was read back after publication.
Enclave suite **230/230** on Node 22 against the integrated tree before merge.

`PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `0aab7e9` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `fded2125bc9be5f3832ace6ef865ac7b4af7fe1414e9faec29c8809c95a9031ebbca45cd2a53f88acd007562876ae39b` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `ba999af94218b5666df54e5f8afd4c2fcd512311a77fa2879991db93c8a41784b4bd9c8b172fa1fa05464d594c4ef136` |

## v0.6.1 (2026-09-04) — message-level cache_control, x-ppq-intent forwarding

Built from `b34fc98` (#70, #29).

Two measured changes batched into one rotation, because a cutover costs the
same whether it carries one line or two features.

**#70** admits message-level `cache_control` on the direct path. opencode 1.18
stamps cache breakpoints on chat messages; the direct-path allowlist did not
know the field, so every such request bailed to OpenRouter. The allowlist is
not paranoia -- Fireworks 400s on unknown message members -- so the fix admits
the documented `{type:'ephemeral'}` shape only and keeps bailing, with the
field named, on anything else. Projection keeps it for anthropic rows and
strips it elsewhere.

Worth recording that the volume was overstated when this was queued: the PR
extrapolated ~$800/day from 28 bails in the first 15 minutes of the Anthropic
Coverage flip. Measured over a full day it is **332 bails carrying ~$95**, and
since a bail still serves the request through OpenRouter, the loss is the
direct-vs-reseller spread rather than the $95. The fix is still right -- a
client's own position-tuned breakpoints beat our heuristics -- but it was not
the emergency the number implied.

**#29** forwards `x-ppq-intent` to hp's `/enclave/authorize`, one line, inert
until hp and the frontend ship their halves (hp#818: conversation titling
currently sends the opening exchange to a PayPerQ server, including for
conversations the enclave served precisely so PayPerQ could not read them).
The enclave forwards this header without acting on it; hp's caps are the
security boundary, not the header.

Sixth consecutive zero-downtime rotation. Pre-accepted (#79), convergence
confirmed across sampled instances, #50's guard passed.

CI-attested: run
[33859518141](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33859518141);
the run's `PCR.json` artifact was downloaded and read back to confirm the value
below is the one the attestation covers. Enclave suite 202/202 on Node 22
against the integrated tree before either PR merged.

`PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `b34fc98` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `bbe8390b60690ae0fd82717da233eade8140ce810d39f1bc07c61ea68cddbd3eaf5939b9b2a783831b092affbc36303d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `ba999af94218b5666df54e5f8afd4c2fcd512311a77fa2879991db93c8a41784b4bd9c8b172fa1fa05464d594c4ef136` |

## v0.6.0 (2026-09-04) — Anthropic coverage build; image gate, translator residues

Built from `750a4c7` (#71), which carries #60's measured content unchanged.
#60's own build (`546aa9a`, run 33795899570) is the one that died on the full
disk; the rebuild ran after #71 landed, so the tree that was measured is
`750a4c7`. Reproduce against that commit -- `546aa9a` names the change, not the
tree the EIF was built from.

**This release was late, and the delay is the story.** #60 changed measured
paths on 2026-09-03 and its build died because the box had filled its 30GB root
volume (42MB free; ~24GB of reclaimable Docker images and build cache). The
workflow ran `build-enclave.sh 2>&1 | tail -40`, and a pipeline's exit status is
the LAST command's -- `tail`, always 0 -- so SSM reported Success, the build step
went green, and the failure surfaced one step later as a JSON parse error on a
`PCR.json` that was never written. Production stayed a release behind for ~12
hours behind two green-looking steps.

What noticed was the scheduled drift check (#54), red three runs running. Both
holes are now closed in #71: the build re-raises its own exit code, and the
drift check reads the box's disk usage -- a full disk does not merely break the
next build, it means there is no working path to an emergency rollback.

Fifth consecutive zero-downtime rotation. Pre-accepted (#72), convergence
confirmed across sampled instances, #50's guard passed.

CI-attested: run
[33855974811](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33855974811);
`gh attestation verify` passed, and the run's `PCR.json` artifact was
re-downloaded and re-read after publication to confirm the value in this table
is the one the attestation covers. Reproducibility not
independently re-confirmed -- built once, by CI.

`PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `750a4c7` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `0c568446e046d0883ebb71d3c1a1f7e8f475e17f775887cb4814a1ef4d99c78761ef86c0e3dd005835c11969f38e7439` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `ba999af94218b5666df54e5f8afd4c2fcd512311a77fa2879991db93c8a41784b4bd9c8b172fa1fa05464d594c4ef136` |

## v0.5.9 (2026-09-03) — signed routing receipts

Built from `82043e0` (#67). Routing receipts are now SIGNED, so they are
trustworthy through an untrusted hop and remain checkable after the fact.
Previously a receipt was only trustworthy inside the EHBP seal, which meant
the web app could rely on it and a plain HTTPS client could not -- nginx
terminates TLS on the public path and could rewrite the body.

NO ATTESTATION FORMAT CHANGE was required. The document already commits to
`user_data = SHA-256(TLS cert SPKI)`, and that keypair is generated in-enclave
by boot.sh and never leaves, so signing with the TLS private key reuses an
existing attested commitment. `/attestation` now also returns `cert_spki_der`
so a browser -- which cannot read a TLS peer certificate -- can obtain the key
to verify against. Serving it is safe because the client must hash it and match
`user_data` inside the NSM-signed document first.

The whole four-step chain was verified against PRODUCTION on this measurement,
not against test keys:

```
step 1  attestation fetched, doc bytes = 4536, cert_spki_der present
step 2  SHA-256(served SPKI) == attestation cert_spki_sha256
step 3  that raw hash is present inside the NSM-SIGNED COSE document
step 4  live receipt signature verifies against the attested key   -> True
        same receipt with api.anthropic.com -> api.fireworks.ai    -> False
```

The negative control is the point: rewriting where the receipt says the request
went breaks the signature.

Fourth consecutive zero-downtime rotation. Pre-accepted (#68), convergence
confirmed, #50's guard passed.

CI-attested: run
[33778501895](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33778501895);
`gh attestation verify` passed before this row was written. Reproducibility not
independently re-confirmed -- built once, by CI.

`PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `82043e0` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `e9e4a23d8503d86e90d43e762984141699c55d7b3af8b492e4ddb60d44a9c48c2fd178fd41a8e9c50b396c3e31a6701a` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `266028cbc71cb272f80261cb88c0bb299c9b16ad8cfcf04afa9a7b6094523e87c5722fd0949a6898c9edfce5d10bcfb0` |

## v0.5.8 (2026-09-03) — family-level upstream binding

Built from `67e23a0` (#63). The enclave now REFUSES an upstream the published
map does not permit for the requested model's vendor namespace. `UPSTREAM_PORTS`
already stopped horse-power naming an arbitrary host, but nothing stopped it
pairing `anthropic/*` with `api.fireworks.ai` -- an expensive model on a cheap
provider, invisible to attestation because hp chooses the upstream and carries
no measurement.

Fail-safe: a violating candidate is skipped, never fatal. OpenRouter is
permitted for every family and terminal in every list, so the answer is still
served. Refusals are recorded in the routing receipt and reported through the
content-free error channel.

Verified live after the swap that the map is NOT over-strict -- its failure
mode is silently pushing legitimate traffic onto the OpenRouter margin, which
costs money and raises no error. v0.5.7's receipts were the instrument:

```
anthropic/claude-opus-4.8   route=direct      upstream=api.anthropic.com
google/gemini-3.8-flash     route=direct      upstream=aiplatform.googleapis.com
moonshotai/kimi-k3          route=direct      upstream=api.fireworks.ai
openai/gpt-5.6-luna         route=openrouter  (no candidate offered, not refused)
```

No `upstream_not_bound_to_family` in any receipt, and prod settle data shows
Anthropic, Google and Fireworks all still serving directly after the swap.

Third consecutive zero-downtime rotation. Pre-accepted (#64), convergence
confirmed across sampled instances before the swap, #50's guard passed. Enclave
capture over the window containing both of today's rotations was 1.87%, the
highest of the preceding five 4-hour buckets -- no dip.

CI-attested: run
[33775844182](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33775844182);
`gh attestation verify` passed before this row was written. Reproducibility not
independently re-confirmed -- built once, by CI.

`PCR1` unchanged.

| Field | Value |
|---|---|
| Source commit | `67e23a0` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `3a0d5424a5cd0807158768445f9aaca216bd948a0a7b371e87a34105a7365e3ab3b1f1f57a9fe71bb0ec677e1129defd` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `f1f9ce1140b521e36ca308605bddebd98340f5104191f63660abd412e4cc8dd7d1586a6250001a6f70970c1dda795680` |

## v0.5.7 (2026-09-03) — attested routing receipts

Built from `8a3a291` (#59). The enclave now states, from measured code, where
each request actually went: the host its TLS validated against, the model put
on the wire, direct-vs-OpenRouter, and why earlier candidates were skipped.

This matters because attestation alone never covered it. The enclave does not
choose the upstream -- horse-power does at `/enclave/authorize`, and hp carries
no measurement. Before this the enclave told the client nothing at all, and
`directResponseRewriter` actively hides the wire model id behind the public
slug, so a direct Anthropic request was indistinguishable from an OpenRouter
one. The receipt does not PREVENT substitution; it ends its deniability.
Prevention is #58 phase 3.

Verified live on this measurement:

```
: ppq-routing-receipt {"v":1,"requested_model":"anthropic/claude-haiku-4.5",
  "upstream":"api.anthropic.com","upstream_model":"claude-haiku-4-5",
  "route":"direct","provider":"anthropic","upstream_status":200,
  "skipped":[],"failed":[],"upstream_selects_provider":false}
```

Second consecutive zero-downtime rotation. `5766786f` was pre-accepted (#61),
every sampled instance confirmed serving both measurements before the swap
(~3.5 minutes to converge, against 8-plus before the cache-TTL fix), and #50's
guard passed. Nothing fell back.

CI-attested: run
[33772481760](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33772481760).
`gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy` passed before
this row was written. Reproducibility not independently re-confirmed -- built
once, by CI, as with v0.5.4 through v0.5.6.

`PCR1` unchanged, the expected signature of a source-only change.

| Field | Value |
|---|---|
| Source commit | `8a3a291` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `5766786f65ba74b7e812f5bee64d153af61f10925f803236c46b5c26dea25f88fd04c65e4d435650969a4202022f9526` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `6e3aba13c5502e016823b7dec20af90f695cb972349b684fa23915e8da6f1a49fcafb727931674564e47e688e203ecb6` |

## v0.5.6 (2026-09-03) — reasoning canonicalization in eligibility

Built from `e429c62` (#49, mirroring the reasoning canonicalization into
`eligibility.mjs`).

**First cutover that cost nothing.** Every rotation before this one traded
confidentiality coverage for the swap: clients pinned the outgoing measurement,
so they all fell back to the non-attested path until the frontend caught up —
90 percent to 17 percent capture on 2026-08-24, and 35 minutes of it on
2026-09-02. This one listed the incoming measurement in `accepted_pcr0` first
(#53), let clients pick it up, and only then swapped. Both were accepted across
the window and nothing fell back.

That ordering is now enforced rather than remembered: #50 makes the cutover
refuse to swap to a measurement `published-pcr.json` does not already accept.
The check ran and passed on this rotation.

Attested by CI: run
[33718594632](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33718594632)
emitted Sigstore provenance over the `PCR.json` below. Verify it yourself —
download that run's `PCR.json` artifact and run
`gh attestation verify PCR.json --repo PayPerQ/ppq-enclave-proxy`. A tampered
file or the wrong repo both fail to resolve an attestation.

Every build input except `src/` is unchanged from v0.5.5 — same node, go and AL2
base digests, same Debian snapshot. `PCR1` is therefore identical and only
`PCR0`/`PCR2` move, the expected signature of a source-only change.

As with v0.5.4 and v0.5.5, reproducibility was not independently re-confirmed:
this measurement was built once, by CI. Rebuilding from `e429c62` should yield
the same `PCR0`; that is an expectation here, not a verified result.

| Field | Value |
|---|---|
| Source commit | `e429c62` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `b0d2d76c68250b3e98a12d7e6e1ea80856b9d2be832282ee8895abfbb0285376b3de9f0badecfed45ba74446895db71d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `3b1f2a89e01197e5faee42140b609b21cc50501e22fdc639d8186088aff51e71ce6c2184eaadf31ba1fba18aae90235b` |

## v0.5.5 (2026-09-03) — Bedrock activation + tool-arg backfill

Built from `45da8a1` (#47 Bedrock activation: cutover creds delivery + refresh
timer, terminal tool-argument backfill in the Responses→chat translator) by CI
run [33701091874](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33701091874).
Every build input except `src/` is unchanged from v0.5.4 — same node, go and
AL2 base digests, same Debian snapshot — so `PCR1` is identical and only
`PCR0`/`PCR2` move, the expected signature of a source-only change.

Deployed by cutover run
[33702309251](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33702309251),
which swapped, initialized, and — for the first time — delivered Bedrock
signing credentials (`bedrockCredsLoaded: true`), then **failed at the smoke
test**: the host's `vsock-proxy 9443 openrouter.ai` died at spawn. Root cause:
every SSM-spawned process lands in `amazon-ssm-agent.service`'s cgroup, whose
`TasksMax=9239` was nearly exhausted by 8 proxies × 1025 threads; during
`run-host.sh`'s retry overlap the first-spawned proxy hit the ceiling
(threadpool `EAGAIN` panic). Fixed by hand over SSM: `TasksMax=32768`
(persistent) + respawned the proxy; smoke then passed and the enclave served
its first production Bedrock request. The frontend pin is completed by this
file — the first re-pin under the published-pcr.json scheme (#45), with
`accepted_pcr0` carrying both measurements for the rollover. **Prune
`e9d01f90…` once the rollover is done.** Hardening follow-up: `run-host.sh`
must verify its proxies survived, and the box's TasksMax wants configuration
management.

| Field | Value |
|---|---|
| Source commit | `45da8a1` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `6854ba1c5e41eebab65fde814b3cff0f48f27dabb2da1764061d16ebd8b101d66d26df1509fd7ebac178702e2ed5c1b4` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `20e33b1e7428c086366dedd7a06031ae5556792c081dae8b47344418f53c1ba2a3faf440dbd119146745149f9327fedd` |

## v0.5.4 (2026-09-02) — Vertex direct upstream

Built from `2271f71` (#39 Vertex direct in the enclave: tunnels, SA-key
provisioning, OAuth minting, reasoning capture).

**First release built by CI rather than by hand.** Every row above was produced
by running `scripts/build-enclave.sh` over SSM manually. The `Enclave build
(PCR0)` workflow had never completed a run — first because the repo had no
Actions secrets at all, then because its SSM waiter gave up after 100 seconds
while the build was still healthy and running (#31, #40). Run
[33664028536](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33664028536)
is the first ever to reach **Publish the result**.

Every build input except `src/` is unchanged from v0.5.3 — same node, go and
AL2 base digests, same Debian snapshot. `PCR1` is therefore identical, and only
`PCR0`/`PCR2` move: the expected signature of a source-only change.

**Reproducibility is not independently re-confirmed for this row.** Rows above
record two clean builds agreeing before publication; this measurement was built
once, by CI. Rebuilding from `2271f71` should yield the same `PCR0` — here that
is an expectation, not a verified result, and it is the one claim this entry
makes less strongly than its predecessors.

Deployed to production by cutover run
[33667863912](https://github.com/PayPerQ/ppq-enclave-proxy/actions/runs/33667863912)
with `skip_repin: true`, so the frontend pin lagged the swap by roughly 35
minutes (18:32Z -> 19:08Z). Clients that verify attestation fell back to the
non-attested path for that window; chat was unaffected. Note also that `main`
moved to `f51c680` (#41) after this build — that commit touches only workflow
files, so the deployed measurement still reflects `main`'s measured content.

| Field | Value |
|---|---|
| Source commit | `2271f71` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `e9d01f90579c62beab6d3d64cebe9a3a136c4901e879a7712c70bd253ddb3304565923968f19b2270285dc0f140881de` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `b8d8e8d4fba6c2a64d2dd91439c6b11602cdcd573da74a0cd12f781b2ee73ae4e80d620eeed09c03a64c35044cadcc95` |

## v0.5.3 (2026-09-01) — Sonnet 5 web-plugin swap, translator guards

**Currently deployed.** Built from `59aeb25` (#32 route Sonnet 5 and `~alias`
Claude ids off the broken web plugin, #33 own-property guards on the Anthropic
translator lookups). Two independent clean builds — separate directories, fresh
clone, `--no-cache` — produced the identical measurements below.

Every build input except `src/` is unchanged from v0.5.2: same node, go and AL2
base digests, same Debian snapshot. `PCR1` is therefore identical and only
`PCR0`/`PCR2` move, which is the expected signature of a source-only change.

#32 is the reason this shipped: `webPluginBreaksModel` matched the `anthropic`
namespace on a substring while `modelHasFastNativeSearch` matched on a prefix,
so a `~anthropic/*` payload was swapped plugin → tool and then straight back.
Both now share `modelNamespace()`. Note the broken-model list **fails open** — a
directive-capable Claude model missing from it keeps the plugin and 400s on
every turn after the first, and turn 1 succeeds either way, so probe a
three-message conversation before assuming a new Claude model is unaffected.

| Field | Value |
|---|---|
| Source commit | `59aeb25` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `8b165ad05ed9c235378c91b12015ea4b6cf56569b693a8ed7da4f6156576a83f356fbf4c1962ffdeb9e5771fbf58974f` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `8e54294521ce493080c253bd9befdcd16b72c4fdbf999f94aa7e241bdcb9c8f234a18e3139c480ce66d46e8056c6b779` |

## v0.5.2 (2026-08-27) — auto-router directive, ZDR direct, error reports, free-model parity

Built from `39fb020` (#25 auto-router allow-list as an `/authorize` directive,
#26 serve `provider.zdr` direct when the row provider is ZDR, #27 build +
cutover workflows, #28 content-free failure reports to horse-power, #30
free-model billing and `tool_choice` strip driven by hp's directive).

**Published retroactively on 2026-09-01, and weaker than every other row here.**
This measurement ran in production from 2026-08-27 until it was replaced by
v0.5.3, but the publish step was missed at the time. The values below are taken
from the build record (`build/PCR.json`) preserved on the build host, not from a
fresh confirming rebuild, and there was no second independent clean build. Treat
it as a historical record of what ran, not as an independently verified
reproducibility claim. Anyone auditing this release should rebuild from
`39fb020` and confirm the `PCR0` matches before relying on it.

`PCR1` matches v0.5.1 and v0.5.3, and the base digests and Debian snapshot are
unchanged across all three, which is consistent with a source-only change.

| Field | Value |
|---|---|
| Source commit | `39fb020` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `002a03a6f9ff8f525c6e09e851442d1aa49eb947c133538d845c7700700daefb08ce810a0e0a9f0fd355f46dacb5e2a8` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `2d70c5603712ce58f61b66b22e7bc2bf3cbfc239f86a806b002c0c9516d77f39ac61b22bbeb3febce120fe51de3e2d72` |

## v0.5.1 (2026-08-20) — adaptive thinking + web-search interlock

Built from `947e1fb` (#22 reasoning_effort → thinking, #23 adaptive-only
thinking shape, neutral `web_search` detection, `plugins`/`data_source` into
`IGNORED_FIELDS`). Two independent clean builds — separate directories, fresh
clone, `--no-cache` — produced the identical measurements below.

Every build input except `src/` is unchanged from v0.5.0: same node, go and AL2
base digests, same Debian snapshot. `PCR1` is therefore identical and only
`PCR0`/`PCR2` move, which is the expected signature of a source-only change.

Two behaviours in this build are coupled and must ship together: `plugins` is
now ignorable, so the enclave itself has to recognise the neutral
`tools:[{type:'web_search'}]` the app emits — otherwise an Auto-mode search
would reach a direct provider that drops the tool and answers with no results
and no error. Both landed in #23.

| Field | Value |
|---|---|
| Source commit | `947e1fb` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `fc23c3b975b4eb8c190d750dc49104124c8a84e7d3d39cd92facb29b8e5727aaa0369e863b696d7218b405ef64c605d4` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `2ba31bd8086d42303498a96a7ef9e08a0e1a58eb93f9ade3dde4ee15796a5582cabe1f43f2ede49b538ecf1320e02613` |

## v0.5.0 (2026-08-19) — direct Anthropic + Bedrock upstreams, kmstool

Built from `1aacd5a` (#17 Bedrock direct, #18 Anthropic direct, #19 AL2 base
digest pin). Two things make this release different from every row above:

1. **First release whose keys are released by attestation-gated KMS.** Earlier
   builds shipped without `kmstool_enclave_cli`, so the running enclave took its
   upstream keys from the init channel in plaintext. This build decrypts them
   in-enclave, gated on the `PCR0` below in the CMK key policy — verified live.
2. **Reproducibility re-confirmed on the new build inputs.** Two independent
   clean builds (separate directories, fresh clone, `--no-cache`) produced the
   identical `PCR0`/`PCR1`/`PCR2` below. Note the EIF *files* differ byte-wise
   between the two builds — that is unmeasured EIF container metadata; the
   measurements are what attestation covers.

Added as part of the cut-over rather than retroactively, unlike v0.4.1.

Caveat worth carrying forward: the `kmstool_enclave_cli` stage still resolves
some inputs at build time that are not immutable (git clones follow *tags*,
rustup is fetched live, and `yum` resolves from live AL2 repos). The digest pin
in #19 closed the last floating `FROM`, but full long-term reproducibility is
tracked in issue #20. Always confirm two clean builds agree before publishing.

| Field | Value |
|---|---|
| Source commit | `1aacd5a` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| AL2 base (kmstool) | `public.ecr.aws/amazonlinux/amazonlinux@sha256:701728f3d079f0ed28ad27368370c8712d09a53d02c6fd89cbf3d8119ef76962` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `4a237681c62aa46938e4aabad4ebff881c7ee40803ef5102cd79a86d43fde44372af6ca6aa6bd957ef8db4c2f5e58bcd` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `6dd40b2df22198c30b3b517fd86a5347340796f503bc3292dd0450218a3c0cc29c47f2a7015c5c4610bb1764340ac1e4` |

## v0.4.1 (2026-08-13) — web-search eligibility port

Built from `dae4701` ("Force OpenRouter for web-search in eligibility") — a
`src/`-only change; every build input (bases, Debian snapshot, deps) is
identical to v0.4.0. This row was added retroactively on 2026-08-14: the build
went live and the client pins moved (`NEXT_PUBLIC_ENCLAVE_PCR0` on Vercel,
`DEFAULT_ENCLAVE_PCR0` in ppq-private-mode-proxy `feat/nitro-enclave-backend`)
without the registry gaining its row, which broke the "published == pinned ==
live" three-way check this file exists for. Measurements below were read from
the LIVE attestation (`/attestation`, 2026-08-14) and the PCR0 cross-checked
against both client pins; reproduce it from source with
`bash scripts/build-enclave.sh` at `dae4701`.

| Field | Value |
|---|---|
| Source commit | `dae4701` |
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `304795d4e499f5e8e5b5b77f5f254f1766bff413318b29a84b022579fcec9cace74df1f71bf9102a8da8eda828510633` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `2960d280884c07125caf5a4584250b9f6a82c313d481b1054dc05f69fa99f3dabab73d0b4c7d66cbf87f34ff1c0c18eb` |

## v0.4.0 (2026-07-15) — REPRODUCIBLE build

First bit-for-bit reproducible release: two independent clean builds produce the
identical PCR0 below. Rebuild it yourself with `bash scripts/build-enclave.sh`
and confirm the match — see [REPRODUCE.md](../REPRODUCE.md). This is what makes
the PCR0 a *verifiable* trust anchor rather than "trust us."

| Field | Value |
|---|---|
| Node base | `node:22-bookworm-slim@sha256:6c74791e557ce11fc957704f6d4fe134a7bc8d6f5ca4403205b2966bd488f6b3` |
| Go base | `golang@sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db` |
| Debian snapshot | `20260701T000000Z` |
| PCR0 | `d08345a22d2f263b4f1a5eff7562dc55914b353306b7a339267b8eff2128230f1e86b5e725b5e540872ad2ebf46cce44` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `593fbc95846ab96449a5df429a8cf4da0f39f95fd25335cb5ccf5b9a58b0a872a4f772c1248ace00312e56a8c7aea5e7` |

Note: the flatten/normalize step preserves `PATH`/`WORKDIR`/`ENTRYPOINT` on the
imported image (an earlier repro build broke boot by dropping `ENV`).

## v0.3.0-poc (2026-07-07) — code-review fixes

Adds: verifier CA-basicConstraints + COSE-alg enforcement, per-request
authorization gate before spending the key, routing synced to current source,
carry-buffer rebrand. Verify with `client/verify.mjs --expect-pcr0 <below>`.

| Field | Value |
|---|---|
| Base image | `node@sha256:53ada149d435c38b14476cb57e4a7da73c15595aba79bd6971b547ceb6d018bf` |
| PCR0 | `429e6143c4c4e0fe1d4cadab3bde5f14838274350751a5ca448aff4031d66cea0bf223e059d16074eb47bd4afac7f6e3` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `51afeef1043f4013ddab3833a880a3f86cb4061edd3d4054e1f0d917658262823559dfb94b52b132e314b6158714dd00` |

## v0.2.0-poc (2026-07-07) — adds hardware attestation

Run in **production mode** (no `--debug-mode`, so PCRs are real, not zeroed).
Verify with the reference client:

```bash
cd client && npm install
node verify.mjs --host <enclave-ip> --port 8443 \
  --expect-pcr0 2d26a439e86597933a4721ae85f84b30de744e922a9f12c5dec4955d0824a2a22f3f12b4f54387fb1ff480bb30f6a5b4 \
  --credit-id <ppq-credit-id>
```

| Field | Value |
|---|---|
| Base image | `node@sha256:813a7480f28fdadac1f7f5c824bcdad435b5bc1322a5968bbbdef8d058f9dff4` |
| PCR0 | `2d26a439e86597933a4721ae85f84b30de744e922a9f12c5dec4955d0824a2a22f3f12b4f54387fb1ff480bb30f6a5b4` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `29f2aaf51dbba870a8b012a62b7704c51d20bf850919bf14f9d40ed17980f212588f2d9c8fb9fee04d7a1ca50df338c9` |

> Reproducibility caveat: the Go attestation helper is fetched at build time
> (`go get github.com/hf/nsm`) without a committed `go.sum`, so a clean-room
> rebuild is not yet byte-identical. Committing `go.sum` + pinning the module
> version is a required step before this PCR0 is used as a production trust
> anchor.

## v0.1.0-poc (2026-07-06)

| Field | Value |
|---|---|
| Base image | `node@sha256:813a7480f28fdadac1f7f5c824bcdad435b5bc1322a5968bbbdef8d058f9dff4` |
| PCR0 | `ff9d11db1da0cd48589676cb5950ae3d86b6cf21ca41ce3832ab3e96a50fa4596c4fa2c33388dc37c66e898643f0ff05` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` |
| PCR2 | `550f9e5093d95c709b357ef1138cb933f147cff9a34ed038929021beb1ad44189b6a890009ea871b60658e1337b7f470` |

> PoC caveat: `PCR1` (kernel/bootstrap) is shared across enclaves built with the
> same nitro-cli; `PCR0` (the full image) and `PCR2` (application) are the
> identity that matters here. This measurement was produced on the reference
> build instance; a clean-room rebuild verification is a follow-up before any
> production trust decision relies on it.
