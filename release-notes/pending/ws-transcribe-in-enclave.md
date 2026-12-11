---
heading: live speech-to-text (`/ws/transcribe`) may be served inside the enclave, behind a switch
backend: Backend prerequisite: PayPerQ/horse-power#1560.
privacy: changes
---
- With `transcribe_in_enclave` set in the init blob, and the enclave configured with horse-power's passthrough host and the settle secret, an Upgrade to exactly `/ws/transcribe` on the api path is answered by the enclave. Otherwise it is piped to horse-power as before. The switch is the host's and off unless set, so nothing changes until it is (#565; backend prerequisite: PayPerQ/horse-power#1560).
- When the enclave answers the route, the audio goes from the enclave to the provider only: Deepgram (`mip_opt_out=true` always), or Tinfoil's realtime endpoint, opened only to a certificate whose SPKI SHA-256 equals the TLS key in the router's verified attestation, with no fallback to Deepgram. **horse-power no longer receives the audio**: it gets a control socket over the settle tunnel carrying the client's `auth`, byte counts and `close`, never audio or transcripts.
- A client may seal the session to the enclave's attested HPKE key (`hello` / `hello_ack`, then AES-256-GCM frames both ways), and `ready` relays the Tinfoil attestation the enclave verified. `/health` reports `transcribe: { in_enclave, sessions }`.
