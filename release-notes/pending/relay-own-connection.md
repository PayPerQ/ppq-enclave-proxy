---
heading: a sealed relay request is sent to the private router on its own connection
backend: none
privacy: no change
---
- `POST /private/v1/chat/completions` (and `/private/chat/completions`): the sealed request is now sent to the private router on a connection opened for that request, used by no other request and closed when the response ends. Before, it travelled on the kept-alive connection the enclave's other calls to the router use. The request now carries `Connection: close`; its body, its other headers and its recipient are unchanged, and each relay request pays one TLS handshake to the router.
- The enclave's own calls to the router (`private/*` models on `/v1/chat/completions`, speech, the attestation document and `/private/.well-known/hpke-keys`) keep their shared keep-alive connections.
