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
| Cutover | run 47100421151; fleet refresh 47100761904, Successful (11:56Z–12:26Z) |
| Previous | `e1ed90b20c1cda1dfdbad4f52b567bdffc25bdce1831e8c7569e45e5aacd261dc97c99b7947433f2fabdda3ae30c5fa3` (v0.92.0) pruned |
