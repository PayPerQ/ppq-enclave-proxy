---
heading: a request for no reasoning is served at the lowest effort the upstream accepts when the model cannot turn reasoning off
backend: Backend counterpart: PayPerQ/horse-power#1642.
privacy: changes
---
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
