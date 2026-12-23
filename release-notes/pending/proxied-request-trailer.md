---
heading: a proxied request no longer carries a `Trailer` header
backend: none
privacy: changes
---
- On the routes the enclave proxies to horse-power, a request's `Trailer` header is no longer forwarded, on ordinary requests, on Upgrade requests and on the transcription control handshake. One header fewer leaves the enclave and nothing new does. The proxy never relayed request trailers, so the header announced fields that did not follow; a request that sent it without a chunked body was not answered. Response trailers are relayed as before. Routes served in the enclave are not involved.
