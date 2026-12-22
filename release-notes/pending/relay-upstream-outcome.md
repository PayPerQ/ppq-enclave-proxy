---
heading: `/v1/messages` and `/v1/responses` report how the upstream ended the answer, and Anthropic's refusal category
backend: Backend counterpart: PayPerQ/horse-power#1714. Either side can ship first; horse-power drops `refusal_category` until its change is deployed.
privacy: changes
---
- The settle trace's `upstream_outcome` (the upstream's finish reason, its own stop reason, a block reason, an in-band error code) was reported on chat completions only. It is now reported on `/v1/messages` and `/v1/responses` too, read from the upstream's own frames in the same way.
- A new member, `upstream_outcome.refusal_category`, carries the category Anthropic gives in `stop_details.category` when it refuses a request: one of `cyber`, `bio`, `frontier_llm`, `reasoning_extraction`, `general_harms`, `cryptanalysis`, or `other` for a value not on that list.
- **This adds data to the settle sent to horse-power** for those two routes: fixed words and a three-digit code, as chat completions already sent. No request or response text is read; the explanation Anthropic writes beside the category never leaves the enclave.
