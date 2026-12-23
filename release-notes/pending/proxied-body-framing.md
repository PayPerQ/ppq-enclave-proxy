---
heading: a proxied request body keeps its framing on every method
backend: none
privacy: no change
---
- On the routes the enclave proxies to horse-power, a request body is now forwarded with the framing it arrived with on every method: a chunked body is sent `transfer-encoding: chunked`, and a body with a `content-length` keeps that header even when the request's `Connection` header names it. Before, a body on `GET`, `HEAD`, `DELETE` or `OPTIONS` could be forwarded without either. Routes served in the enclave are not involved.
