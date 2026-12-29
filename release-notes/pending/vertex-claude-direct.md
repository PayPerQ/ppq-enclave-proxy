---
heading: Claude models may be served by Google Vertex AI directly, behind Anthropic
backend: Backend counterpart: PayPerQ/horse-power#1758.
privacy: changes
---
- A new provider, `vertex-claude`: `anthropic/*` models on Vertex AI's Anthropic publisher endpoint (`aiplatform.googleapis.com`, the global location), with the Google token the enclave already mints for `google/*` models. It is tried where horse-power lists it, on `/v1/chat/completions` and `/v1/messages`, streamed or not. **Google becomes a direct recipient of those requests**; until now a Claude request reached Vertex only through OpenRouter.
- The request is Anthropic's Messages body with the model named in the path instead of the body and `anthropic_version` set by the enclave. On `/v1/messages` the caller's `anthropic-beta` header is forwarded; a request naming a beta the endpoint does not take is not sent there and the next provider serves it (`unsupported_beta` in the trace, with the beta's name). On `/v1/chat/completions` no `anthropic-beta` header is sent, as for Anthropic.
- An `anthropic/*` model may reach the Vertex host only as `vertex-claude`, and a `google/*` model only as `vertex`. The candidate's path must name the candidate's own model on the global location.
- A caller's `provider.order` or `provider.only` naming `google-vertex` counts as this provider for a Claude model; a pin on a Vertex region does not. An `order` of `anthropic` then `google-vertex` counts too: the Anthropic candidate is tried ahead of this one. For every other provider the first entry of an `order` must still name it.
- Token counting (`/v1/messages/count_tokens`) is unchanged and stays on Anthropic.
