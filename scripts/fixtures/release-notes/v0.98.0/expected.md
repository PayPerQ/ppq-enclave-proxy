## v0.98.0 (2026-12-07) — Lab moderation may screen requests bound for Google's models, using OpenAI's moderation endpoint (#555)

- `MODERATOR_LABS` now lists `google` beside `openai` for the `openai-moderation` moderator. When horse-power turns the Google policy on, the intent-bearing parts of a request bound for a `google/*` model (the open-weight `gemma` family excepted) are sent to OpenAI's moderation endpoint. **This adds a recipient for those requests**: OpenAI would not otherwise see them. The README's Lab moderation section says so. Nothing is screened for Google until horse-power sends a `google` policy; it starts in `observe`, which refuses nothing.
- A request that may reach more than one listed lab (Auto Router, fallback lists) is screened once: a policy in `enforce` is applied before one in `observe`, and among equals horse-power's order decides.
- Built on v0.97.0 (`54219a4`) with #555 alone. Backend counterpart: PayPerQ/horse-power#1513.

| | |
|---|---|
| PCR0 | `5bd5626cdffdb49eee4ea97e9b6b9120c7b82080f8b8faf5c82643e68a73d43ccaae041b49a23d3d60f5a4d374fd8492` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `3d37027fb38a9402ff82009f6bc217ede329c8a1899ec188884da70b5e21546d223ae94edc3d0c9bf587cfdae7455769` |
| Source | `c50a194` |
| Build | run 47866052612 |
| Cutover | run 47869419990; fleet refresh 47869828000, Successful (16:42Z–17:07Z) |
| Previous | `70d4ee7a36d0295d081f85fe36821b74d97f65b8ee9a3b8d3c7ce5b744602f7f945d9dd00689066957cbad3a47d3c40d` (v0.97.0) pruned |
