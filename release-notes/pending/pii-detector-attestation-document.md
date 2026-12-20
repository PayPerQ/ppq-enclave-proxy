---
heading: the PII detector is verified from the attestation document it serves, with `@tinfoilsh/verifier` 2.1.0
backend: none
privacy: changes
---
- `pii_redaction: true` works again: the hosted detector's current SEV-SNP report is one the 1.x verifier cannot parse, so every such request ended in 503 `pii_redaction_unavailable`. Nothing was sent unredacted; the request failed closed.
- The detector's attestation is now the document it serves at `/.well-known/tinfoil-attestation` for a fresh 32-byte nonce, fetched through the detector's own tunnel and verified in the enclave by `@tinfoilsh/verifier` 2.1.0 (installed as `tinfoil-verifier-v2`) against the pinned config repo `tinfoilsh/confidential-pii-cpu`. **The attestation service `atc.tinfoil.sh` is no longer contacted for the detector**; the only thing the new request carries is the nonce. No request content is involved.
- The text is sealed to the X25519 HPKE key the verified document endorses, as before; a document that endorses no key in that format is refused. A failed fetch or verification still fails the request closed.
- `private/*` chat, speech and `/private/attestation` keep the 1.1.11 verifier and the ATC bundle. `@noble/curves` and `@noble/hashes` stay at 2.2.0 for every existing dependency (`overrides`); the new verifier carries its own 2.5.1.
