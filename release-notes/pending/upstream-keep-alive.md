---
heading: idle upstream connections are kept for 45 seconds
backend: none
privacy: no change
---
- Requests to upstream providers go on a dedicated keep-alive agent that keeps an idle connection for 45 seconds; Node's default agent kept one for 5. More requests skip the TCP and TLS handshake.
- A request written onto a pooled connection the upstream had already closed is sent once more on a fresh connection, instead of counting as an upstream failure. Only for a connection reset within one second of sending, when no response had started and the enclave did not cancel the request itself.
- The private relay still opens its own connection per request; calls to the settle host are unchanged.
