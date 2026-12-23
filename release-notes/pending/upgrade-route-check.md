---
heading: an Upgrade request gets the route decision an ordinary request gets, and a forwarded handshake carries no body headers
backend: none
privacy: changes
---
- A request that carries upgrade headers now gets the same route decision as one that does not: when its target is one of the routes the enclave serves, or a near-miss spelling of one, the enclave answers `404` itself and the request is not forwarded to horse-power. Before, every Upgrade other than `/ws/transcribe` was forwarded. None of the enclave's routes is upgradable. Nothing new leaves the enclave: horse-power receives fewer requests than before.
- An Upgrade to any other path (`/ws/voice`, …) is proxied as before. The handshake the enclave forwards for it is sent without a body and no longer repeats the client's `content-length`, `expect` or `trailer`; its `Connection` header is `Upgrade`, written by the enclave, instead of the client's value. `Upgrade` and the `Sec-WebSocket-*` headers pass as the client sent them.
- `/ws/transcribe` is served, refused or proxied exactly as before. The control session the enclave opens to horse-power for it no longer repeats the client's `content-length`, `expect` or `trailer` either.
