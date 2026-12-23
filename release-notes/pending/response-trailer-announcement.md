---
heading: response trailers are announced only to a client that can receive them
backend: none
privacy: no change
---
- On the routes the enclave proxies to horse-power, a response's `Trailer` header is relayed only to an HTTP/1.1 client, and not on `HEAD` or on a response with no body or a declared `content-length`. Every other client receives the same response without that header.
- `/private/v1/chat/completions` and `/private/chat/completions` announce the `X-Tinfoil-Usage-Metrics` trailer to HTTP/1.1 clients only. Any other client receives the sealed stream without it, and the request settles as usual.
