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
