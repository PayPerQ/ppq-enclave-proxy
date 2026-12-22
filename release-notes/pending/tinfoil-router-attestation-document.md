---
heading: Tinfoil's model router is verified from the attestation document it serves; `/private/.well-known/tinfoil-attestation` relays that document to clients
backend: Backend counterpart: PayPerQ/horse-power serves the same relay route on its own `/private` mount.
privacy: changes
---
- `private/*` chat on `/v1/chat/completions`, private text-to-speech and the realtime speech socket now attest Tinfoil's router from the document it serves at `/.well-known/tinfoil-attestation` for a fresh 32-byte nonce, fetched through the router's own tunnel and verified in the enclave by `@tinfoilsh/verifier` 2.1.0 against the pinned config repo `tinfoilsh/confidential-model-router`. **`atc.tinfoil.sh` is no longer contacted before any of these requests**; the only thing the new request carries is the nonce. No request content is involved.
- Bodies are sealed to the X25519 HPKE key the verified document endorses and the speech socket is pinned to the TLS key it endorses, as before. A failed fetch or verification still fails the request; there is no fallback.
- New route `GET /private/.well-known/tinfoil-attestation?nonce=<64 hex>[&enclave=inference.tinfoil.sh]`: the pinned router's document for the caller's nonce, relayed unchanged and never cached. It is what a Tinfoil SDK 2.x client fetches (`attestationRelay`) before sealing, and the client verifies it itself. Any other `enclave` value or a malformed nonce is refused with 400 before anything is forwarded; at most 8 relays run at once. Unauthenticated, like `/private/attestation`: **the router receives the caller's nonce and nothing else about the caller.**
- `GET|POST /private/attestation` is unchanged and still relays the older bundle from `atc.tinfoil.sh` for clients that verify that format; the enclave itself no longer trusts or verifies it.
- The speech socket's `ready` message keeps `tinfoil.tls_public_key`. `tinfoil.bundle` is now the relayed older bundle and is present only when the certificate it names carries that same TLS key; it is omitted when `atc.tinfoil.sh` does not answer within 3 seconds.
- `@tinfoilsh/verifier` 1.1.11 is removed from the image.
