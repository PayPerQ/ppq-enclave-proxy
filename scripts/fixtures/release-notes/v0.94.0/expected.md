## v0.94.0 (2026-12-03) — Respan's gateway as an upstream for Claude models (#535); broader moderation refusal message (#540)

- **A new upstream, `respan`** (#535): Respan's gateway to Anthropic's Messages API at `gateway.respan.ai`, with its own key, tried ahead of Anthropic first-party when horse-power offers it for an `anthropic/*` model. Anthropic direct and OpenRouter stay behind it. It is on the list of providers that receive plaintext (README, threat model).
- **Bindings.** A `respan` candidate is accepted only on that host, with that key, on the Messages wire, and with a wire id that names Anthropic as the upstream (`anthropic/claude-…`); the gateway chooses the upstream for a bare id, so a bare id is refused. `anthropic/*` models may reach the gateway as provider `respan` only, and no other model family may.
- **`disable_log: true`** is added to every request body sent to Respan, on `/v1/chat/completions` and `/v1/messages`.
- Routing receipts and traces name `respan` and `gateway.respan.ai` when it serves. New optional key `/ppq-enclave/respan-key(-ciphertext)`, reported on `/health` as `key_sources.respan`; new tunnel on vsock 9463.
- **Moderation refusal message** (#540): the text returned with `moderation_blocked` no longer names the provider or the pre-check. Status and code are unchanged.
- Built on v0.93.0 (`cc3d271`) with #535 and #540. Inert for Respan until horse-power offers the candidate (its `RESPAN_DIRECT_ENABLED`, off in production).

| | |
|---|---|
| PCR0 | `e12cb545a890e4535042e27b4c9e5f8e08ee47fe3a1d7ecfdb1a768cc66cb869553cb96df3bd7370a3bb19fa26fa7ce8` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `0a79893c720877a1bcd631dfd4f35ec94fd96cdde483fb7c549dd33eb2aafd6594fc32c36a3392e75b7ea3b24d06af0b` |
| Source | `80f9eee` |
| Build | run 47122687343 |
| Cutover | run 47133943968; fleet refresh 47134744684, Successful (15:07Z–15:34Z) |
| Previous | `fa3087e5637a43c5ab9958cbb43e599d3fcef5ed7468227544bb52668402d4da106f3ebf6d432e8ead97836620fc2778` (v0.93.0) pruned |
