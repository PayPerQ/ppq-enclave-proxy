## v0.97.0 (2026-12-04) — Tool results on `/v1/messages` may carry an image, a PDF or a tool reference (#548); title requests are served from an allow-list of the body (#550)

- `/v1/messages`: an image, a PDF or a tool reference inside a tool result is admitted on Anthropic's wire (#548).
- A chat-completions request carrying `x-ppq-intent: title` is rebuilt before measure and authorize: the model as named, the text of system, user and assistant messages, an integer `max_tokens` between 1 and 32, and `stream` when it is literally `true`. Every other member of the body is discarded. Authorize carries `title_rebuilt: true` for such a request, and `pii_redaction: true` on one is a 400.
- `x-ppq-intent` reaches `/enclave/authorize` from chat completions only. The Messages, Responses, count-tokens, decisions, speech and private-relay routes no longer forward it.
- Built on v0.96.0 (`d09a3c0`) with #548 and #550. Backend counterpart of #550: PayPerQ/horse-power#1493.

| | |
|---|---|
| PCR0 | `70d4ee7a36d0295d081f85fe36821b74d97f65b8ee9a3b8d3c7ce5b744602f7f945d9dd00689066957cbad3a47d3c40d` |
| PCR1 | `4b4d5b3661b3efc12920900c80e126e4ce783c522de6c02a2a5bf7af3a2b9327b86776f188e4be1c1c404a129dbda493` (unchanged) |
| PCR2 | `44b4f7c7655a2ed09580ada750a96ea13bceeb29ec074ce3849d24c2037f0b4ba1c986e272febeef88ffb7c97d44a311` |
| Source | `54219a4` |
| Build | run 47353451258 |
| Cutover | run 47355446053; fleet refresh 47358159058, Successful (14:59Z–15:20Z) |
| Previous | `8e04a2a0bc7b55b54389cb3dd4c80643f3435b2330152de8bfb9cb36b79598c2433621c016c976ec4081f7523b784b1a` (v0.96.0) pruned |
