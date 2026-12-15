---
heading: Fireworks Spot is served as its own provider, `fireworks-spot`, with a first-token deadline
backend: Backend counterpart: PayPerQ/horse-power#1604.
privacy: changes
---
- A candidate with provider `fireworks-spot` is now admitted. It reaches `api.fireworks.ai` with the Fireworks key the enclave already holds, on the chat-completions and `/v1/messages` paths, and only under a Spot router id (`accounts/fireworks/routers/<model>-spot`); a `fireworks-spot` candidate naming any other model is skipped. Spot is Fireworks' best-effort tier of the same models: **the recipient is unchanged**, and a request Spot refuses (`429`, `503` or any other non-2xx) is served by the next candidate, as with every provider.
- A direct candidate may carry `first_token_deadline` from horse-power (`base_ms`, `per_1k_input_tokens_ms`, `per_output_token_ms`, `assumed_output_tokens`, `max_ms`). When it does, and another candidate remains, the enclave cancels the attempt if no response headers have arrived by the deadline (clamped to 1 to 180 seconds) and tries the next candidate. Nothing has reached the caller at that point. An attempt that has started answering is never cancelled or replayed.
- An attempt dropped at its deadline is reported in the settle trace as `route.failed[{provider, class: "deadline"}]`, with no status. No request content is involved: the trace holds the provider name and the class.
- The model id a Spot answer carries (the Standard model id, or the router id on a non-streaming `/v1/messages` answer) is rewritten to the public model slug before the answer leaves the enclave, like every other wire id.
- Requests that carry an image are not sent to a `fireworks-spot` candidate.
