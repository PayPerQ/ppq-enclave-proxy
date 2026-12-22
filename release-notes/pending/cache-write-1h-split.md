---
heading: the settle reports the one-hour share of a prompt-cache write
backend: Backend counterpart: PayPerQ/horse-power#1713.
privacy: no change
---
- Claude upstreams report cache-write tokens split by cache lifetime (five minutes or one hour). The settle sent only the total; it now also sends `cache_write_1h_tokens`, the one-hour share, when the upstream reports the split.
- Read on the Messages dialect and on chat completions. A token count only; nothing about request or response content is added to the settle.
