## v0.99.0 (2026-12-09) — One reasoning directive on the OpenRouter leg, with a budget that fits under the spend cap (#554); the API-key spending-limit backoff is remembered like the balance one (#558)

- A request sent to OpenRouter now carries one reasoning directive. When the caller sends both `reasoning` and `reasoning_effort`, or the enclave has to fit a reasoning budget under the spend cap it applies to `max_tokens`, the two are reconciled into a single directive instead of being forwarded side by side for the upstream to refuse. When no budget fits under the cap, `reasoning_effort` is dropped with it.
- horse-power's `429 api_key_limit_backoff` at authorize (a key over its spending limit that keeps retrying) is treated as `balance_backoff` already is: remembered per credential for the `Retry-After` it names (60 s at most), answered from memory until then, and not reported to `/enclave/error`. No request content is involved; the memory holds a credential fingerprint and a deadline.
- The published record check now refuses a record that stacks pre-accepts (#553, no measured path).
- Built on v0.98.0 (`c50a194`) with #554 and #558. Backend counterpart of #558: PayPerQ/horse-power#1508.

| | |
|---|---|
| PCR0 | `08c88d3265d0e379bbcc83d33b3249f1e213d01e5745d258133636dd4cf0c54155a4f62271cbcb868e5439f3629d7129` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `8f4bee582d7b0bddeb179474fcc8cf42a8722b73b3ca3e92ea2eb04ff5ca0cff0ccc54f78913694fb09d89e56add40c4` |
| Source | `527c263` |
| Build | run 48315554692 |
| Cutover | run 48330822637; fleet refresh 48331306817, Successful (15:02Z–15:34Z) |
| Previous | `5bd5626cdffdb49eee4ea97e9b6b9120c7b82080f8b8faf5c82643e68a73d43ccaae041b49a23d3d60f5a4d374fd8492` (v0.98.0) pruned |
