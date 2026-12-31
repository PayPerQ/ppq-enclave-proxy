#!/bin/sh
# PPQ Enclave Proxy — in-enclave entrypoint (PID 1 inside the Nitro Enclave).
#
# Responsibilities, in order:
#   1. Bring up loopback.
#   2. Open the in-enclave ends of the vsock tunnels (inbound + outbound).
#   3. Receive a one-shot init blob from the parent over vsock (config + either
#      the OpenRouter key ciphertext for in-enclave KMS decrypt, or, for the PoC
#      fallback, the key itself).
#   4. Obtain the OpenRouter API key:
#        - preferred: kmstool_enclave_cli Decrypt (KMS releases the key ONLY to
#          an attestation doc whose PCR0 matches the published image).
#        - fallback: key delivered in the init blob (documented, non-gated).
#   5. Generate an ephemeral self-signed TLS cert (terminates client TLS here).
#   6. exec the Node proxy.
#
# HOST_CID is always 3 for the parent instance.
set -eu

HOST_CID=3
INBOUND_VSOCK_PORT=8443
# Second inbound port for the api.ppq.ai path: every connection starts with a
# PROXY protocol header naming the client (v1 text from nginx, v2 binary from
# the api NLB; the enclave accepts both). The
# 443 path (enclave.ppq.ai) stays on 8443 with no header; see README "PROXY
# protocol on the api port".
INBOUND_PP_VSOCK_PORT=8445
OR_VSOCK_PORT=9443
SETTLE_VSOCK_PORT=9444
FIREWORKS_VSOCK_PORT=9445
BEDROCK_USE2_VSOCK_PORT=9446
BEDROCK_USE1_VSOCK_PORT=9447
# us-west-2: the only mantle region serving GPT-6 Astra (2026-09-10). Appended
# past the existing allocations so no running tunnel changes port.
BEDROCK_USW2_VSOCK_PORT=9453
ANTHROPIC_VSOCK_PORT=9448
VENICE_VSOCK_PORT=9454
# Fireworks on Microsoft Foundry (Azure). Appended past Tinfoil's 9455/9456.
FOUNDRY_VSOCK_PORT=9457
# OpenAI first-party (horse-power #1156). Appended past the PII detector's 9458.
OPENAI_VSOCK_PORT=9459
# Text-to-speech providers (#397): Deepgram Aura and ElevenLabs. Voxtral
# rides Tinfoil's 9456. Appended past OpenAI's 9459.
DEEPGRAM_VSOCK_PORT=9460
ELEVENLABS_VSOCK_PORT=9461
# Abliteration AI direct (horse-power #1371). Appended past ElevenLabs' 9461.
ABLITERATION_VSOCK_PORT=9462
# Respan gateway (horse-power #1462). Appended past Abliteration's 9462.
RESPAN_VSOCK_PORT=9463
VERTEX_VSOCK_PORT=9449
GOOGLE_OAUTH_VSOCK_PORT=9450
# ACME directories for in-enclave certificate issuance (#52). Staging first;
# production is a separate port so pointing at it is a deliberate act rather
# than a config typo -- production allows 5 duplicate certificates per week and
# a burn cannot be undone.
TINFOIL_VSOCK_PORT=9456
TINFOIL_ATC_VSOCK_PORT=9455
# PII detector (Tinfoil-hosted pii-filter): only requests that opt into
# pii_redaction reach it. The hostname is a measured constant in
# pii/detector.mjs (HOSTED_DETECTOR_HOST), never read from the init blob.
PII_DETECTOR_VSOCK_PORT=9458
ACME_STAGING_VSOCK_PORT=9451
ACME_PROD_VSOCK_PORT=9452
KMS_VSOCK_PORT=8000
# Sealed-store save channel: enclave -> parent, carrying already-sealed bytes.
STORE_VSOCK_PORT=7002
INIT_VSOCK_PORT=7000
CREDS_VSOCK_PORT=7001

log() { echo "{\"t\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"boot\":\"$*\"}"; }

log "bringing up loopback"
ip addr add 127.0.0.1/8 dev lo 2>/dev/null || true
ip link set dev lo up 2>/dev/null || true

# --- Outbound tunnels: in-enclave TCP listener -> host vsock -> real dest ------
# OpenRouter: connect to 127.0.0.1:9443 in-enclave -> host vsock-proxy -> openrouter.ai:443
socat TCP4-LISTEN:${OR_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${OR_VSOCK_PORT} &
# Settlement: 127.0.0.1:9444 -> host vsock-proxy -> <horse-power host>:443
socat TCP4-LISTEN:${SETTLE_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${SETTLE_VSOCK_PORT} &
# Fireworks direct (Phase 1b): 127.0.0.1:9445 -> host vsock-proxy -> api.fireworks.ai:443.
# Harmless if the host has no proxy on 9445 / no Fireworks key is provisioned —
# the connector just skips the direct candidate and uses OpenRouter.
socat TCP4-LISTEN:${FIREWORKS_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${FIREWORKS_VSOCK_PORT} &
# Bedrock direct (Phase 2): one tunnel per REGIONAL host (vsock-proxy pins one
# destination per port). Both regions are pre-provisioned so adding the second
# never costs another PCR0 bump; unused tunnels are harmless, same as above.
socat TCP4-LISTEN:${BEDROCK_USE2_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${BEDROCK_USE2_VSOCK_PORT} &
socat TCP4-LISTEN:${BEDROCK_USE1_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${BEDROCK_USE1_VSOCK_PORT} &
socat TCP4-LISTEN:${BEDROCK_USW2_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${BEDROCK_USW2_VSOCK_PORT} &
# Anthropic direct: 127.0.0.1:9448 -> host vsock-proxy -> api.anthropic.com:443.
# Harmless if the host has no proxy on 9448 / no Anthropic key is provisioned —
# the connector just skips the direct candidate and uses OpenRouter.
socat TCP4-LISTEN:${ANTHROPIC_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${ANTHROPIC_VSOCK_PORT} &
# Venice direct: 127.0.0.1:9454 -> host vsock-proxy -> api.venice.ai:443.
# Harmless if the host has no proxy on 9454 / no Venice key is provisioned —
# the connector skips the candidate and the request falls back (where it 400s:
# OpenRouter cannot serve venice/* ids, which is the whole reason this exists).
socat TCP4-LISTEN:${VENICE_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${VENICE_VSOCK_PORT} &
# Fireworks on Foundry: 127.0.0.1:9457 -> host vsock-proxy -> ppq-foundry.services.ai.azure.com:443.
# Harmless if the host has no proxy on 9457 / no Foundry key is provisioned —
# the connector skips the candidate and the next one (Fireworks direct, then
# OpenRouter) serves the same model.
socat TCP4-LISTEN:${FOUNDRY_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${FOUNDRY_VSOCK_PORT} &
# Abliteration AI direct: 127.0.0.1:9462 -> host vsock-proxy -> api.abliteration.ai:443.
# Harmless if the host has no proxy on 9462 / no key is provisioned: the
# connector skips the candidate and the abliteration/* request is refused
# (no other upstream serves those ids, directOnly.mjs).
socat TCP4-LISTEN:${ABLITERATION_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${ABLITERATION_VSOCK_PORT} &
# Respan gateway: 127.0.0.1:9463 -> host vsock-proxy -> gateway.respan.ai:443.
# Harmless if the host has no proxy on 9463 / no key is provisioned: the
# connector skips the candidate and the next one (Anthropic direct, then
# OpenRouter) serves the same model.
socat TCP4-LISTEN:${RESPAN_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${RESPAN_VSOCK_PORT} &
# OpenAI first-party: 127.0.0.1:9459 -> host vsock-proxy -> api.openai.com:443.
# Harmless if the host has no proxy on 9459 / no OpenAI key is provisioned —
# the connector skips the candidate and OpenRouter serves the same model (on
# the same key, as BYOK).
socat TCP4-LISTEN:${OPENAI_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${OPENAI_VSOCK_PORT} &
# Text-to-speech (#397): 127.0.0.1:9460 -> api.deepgram.com:443 and
# 127.0.0.1:9461 -> api.elevenlabs.io:443. Harmless if the host runs no proxy
# there / no key is provisioned: a speech request for that provider is
# refused (503), nothing else is affected.
socat TCP4-LISTEN:${DEEPGRAM_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${DEEPGRAM_VSOCK_PORT} &
socat TCP4-LISTEN:${ELEVENLABS_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${ELEVENLABS_VSOCK_PORT} &
# Vertex direct (Phase 5): TWO tunnels — inference AND Google's token
# endpoint (the SA key mints short-lived OAuth tokens in-enclave; only the
# minted token ever goes on the wire, and only to Google). Harmless when the
# host runs no proxy on these ports / no SA key is provisioned — the
# connector skips the vertex candidate and uses OpenRouter.
socat TCP4-LISTEN:${VERTEX_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${VERTEX_VSOCK_PORT} &
socat TCP4-LISTEN:${GOOGLE_OAUTH_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${GOOGLE_OAUTH_VSOCK_PORT} &
# Tinfoil (#210): the confidential router every private/* request is relayed
# to or sealed for, and its attestation service (control plane: one bundle
# fetch per attestation TTL). 127.0.0.1:9456/9455 -> host vsock-proxy.
socat TCP4-LISTEN:${TINFOIL_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${TINFOIL_VSOCK_PORT} &
socat TCP4-LISTEN:${TINFOIL_ATC_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${TINFOIL_ATC_VSOCK_PORT} &
# PII detector: 127.0.0.1:9458 -> host vsock-proxy -> the hosted pii-filter.
# Harmless when the host runs no proxy there: a pii_redaction request then
# fails closed (503) and nothing else is affected.
socat TCP4-LISTEN:${PII_DETECTOR_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${PII_DETECTOR_VSOCK_PORT} &
# ACME: 127.0.0.1:9451/9452 -> host vsock-proxy -> Let's Encrypt staging/prod.
# Harmless when the host has no proxy on these ports -- the order simply fails
# and the shadow hostname keeps its self-signed certificate.
socat TCP4-LISTEN:${ACME_STAGING_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${ACME_STAGING_VSOCK_PORT} &
socat TCP4-LISTEN:${ACME_PROD_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${ACME_PROD_VSOCK_PORT} &
# KMS: 127.0.0.1:8000 -> host vsock-proxy -> kms.<region>.amazonaws.com:443
socat TCP4-LISTEN:${KMS_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${KMS_VSOCK_PORT} &

# Sealed-store save channel. Same shape as the KMS bridge: node connects to
# loopback, the parent's vsock listener writes the bytes to a file. Nothing
# sensitive crosses it -- the payload is sealed before it is handed over.
socat TCP4-LISTEN:${STORE_VSOCK_PORT},reuseaddr,fork,bind=127.0.0.1 \
      VSOCK-CONNECT:${HOST_CID}:${STORE_VSOCK_PORT} &
# Bedrock creds refresh channel (Phase 2): the HOST connects INTO the enclave
# on vsock:7001 with a fresh STS creds blob (~30min timer; scripts/send-creds.sh);
# forward each connection to the Node listener on loopback. Unlike init (one-shot)
# this listener persists — STS creds expire and a running Node process cannot
# receive new env, so re-delivery has to be a live channel.
socat VSOCK-LISTEN:${CREDS_VSOCK_PORT},reuseaddr,fork \
      TCP4-CONNECT:127.0.0.1:${CREDS_VSOCK_PORT} &

# --- Receive init blob from parent (one-shot) ---------------------------------
log "waiting for init blob on vsock:${INIT_VSOCK_PORT}"
socat -u VSOCK-LISTEN:${INIT_VSOCK_PORT} OPEN:/tmp/init.json,creat,trunc
log "init blob received"

REGION=$(jq -r '.region // "us-east-1"' /tmp/init.json)
SETTLE_HOST=$(jq -r '.settle_host // ""' /tmp/init.json)
# Host horse-power is addressed by for proxied (non-chat) routes; empty = 404.
PASSTHROUGH_HOST=$(jq -r '.passthrough_host // ""' /tmp/init.json)
# "1" serves /ws/transcribe inside the enclave (src/transcribe.mjs); anything
# else leaves it proxied to horse-power, as every other Upgrade is.
TRANSCRIBE_IN_ENCLAVE=$(jq -r '.transcribe_in_enclave // ""' /tmp/init.json)
# The parent's EC2 instance id, stamped on request traces as `enclave.box` so
# support can tell one box from the fleet. Empty = the field is omitted.
ENCLAVE_BOX_ID=$(jq -r '.box_id // ""' /tmp/init.json)
ENCLAVE_SETTLE_SECRET=$(jq -r '.settle_secret // ""' /tmp/init.json)
SAFETY_IDENTIFIER_SECRET=$(jq -r '.safety_secret // ""' /tmp/init.json)
KEY_CIPHERTEXT=$(jq -r '.openrouter_key_ciphertext // ""' /tmp/init.json)
KEY_PLAINTEXT=$(jq -r '.openrouter_key_plaintext // ""' /tmp/init.json)
FW_KEY_CIPHERTEXT=$(jq -r '.fireworks_key_ciphertext // ""' /tmp/init.json)
FW_KEY_PLAINTEXT=$(jq -r '.fireworks_key_plaintext // ""' /tmp/init.json)
ANTH_KEY_CIPHERTEXT=$(jq -r '.anthropic_key_ciphertext // ""' /tmp/init.json)
ANTH_KEY_PLAINTEXT=$(jq -r '.anthropic_key_plaintext // ""' /tmp/init.json)
VENICE_KEY_CIPHERTEXT=$(jq -r '.venice_key_ciphertext // ""' /tmp/init.json)
VENICE_KEY_PLAINTEXT_IN=$(jq -r '.venice_key_plaintext // ""' /tmp/init.json)
FOUNDRY_KEY_CIPHERTEXT=$(jq -r '.foundry_key_ciphertext // ""' /tmp/init.json)
FOUNDRY_KEY_PLAINTEXT_IN=$(jq -r '.foundry_key_plaintext // ""' /tmp/init.json)
OPENAI_KEY_CIPHERTEXT=$(jq -r '.openai_key_ciphertext // ""' /tmp/init.json)
OPENAI_KEY_PLAINTEXT_IN=$(jq -r '.openai_key_plaintext // ""' /tmp/init.json)
DEEPGRAM_KEY_CIPHERTEXT=$(jq -r '.deepgram_key_ciphertext // ""' /tmp/init.json)
DEEPGRAM_KEY_PLAINTEXT_IN=$(jq -r '.deepgram_key_plaintext // ""' /tmp/init.json)
ELEVENLABS_KEY_CIPHERTEXT=$(jq -r '.elevenlabs_key_ciphertext // ""' /tmp/init.json)
ELEVENLABS_KEY_PLAINTEXT_IN=$(jq -r '.elevenlabs_key_plaintext // ""' /tmp/init.json)
ABLITERATION_KEY_CIPHERTEXT=$(jq -r '.abliteration_key_ciphertext // ""' /tmp/init.json)
ABLITERATION_KEY_PLAINTEXT_IN=$(jq -r '.abliteration_key_plaintext // ""' /tmp/init.json)
RESPAN_KEY_CIPHERTEXT=$(jq -r '.respan_key_ciphertext // ""' /tmp/init.json)
RESPAN_KEY_PLAINTEXT_IN=$(jq -r '.respan_key_plaintext // ""' /tmp/init.json)
OPENAI_MODERATION_KEY_CIPHERTEXT=$(jq -r '.openai_moderation_key_ciphertext // ""' /tmp/init.json)
OPENAI_MODERATION_KEY_PLAINTEXT_IN=$(jq -r '.openai_moderation_key_plaintext // ""' /tmp/init.json)
VERTEX_SA_CIPHERTEXT=$(jq -r '.vertex_sa_key_ciphertext // ""' /tmp/init.json)
TINFOIL_KEY_CIPHERTEXT=$(jq -r '.tinfoil_key_ciphertext // ""' /tmp/init.json)
TINFOIL_KEY_PLAINTEXT=$(jq -r '.tinfoil_key_plaintext // ""' /tmp/init.json)
VERTEX_SA_PLAINTEXT=$(jq -r '.vertex_sa_key_plaintext // ""' /tmp/init.json)
# In-enclave certificate issuance (#52). Absent => no order is attempted and
# the shadow hostname keeps its self-signed certificate.
ACME_DOMAIN=$(jq -r '.acme_domain // ""' /tmp/init.json)
ACME_DIRECTORY=$(jq -r '.acme_directory // ""' /tmp/init.json)
ACME_EMAIL=$(jq -r '.acme_email // ""' /tmp/init.json)
# Sealed ACME store (#83). ABSENT MEANS INERT: without a CMK id the store
# self-test and, later, the cert cache do nothing at all, so this image can
# ship and be measured before anything depends on it.
# PINNED: the id is accepted only if it names a key baked into acmeStore.mjs
# (STORE_KEY_IDS); any other value leaves the store inert and /health reports
# `acme_store: failed:key-not-pinned`. The parent chooses whether the store
# runs, never which key opens it (Oct 17-19 security reports).
ACME_STORE_KEY_ID=$(jq -r '.acme_store_key_id // ""' /tmp/init.json)
# The sealed blob the parent persisted from a previous boot, if any.
ACME_STORE_BLOB=$(jq -c '.acme_store // empty' /tmp/init.json)
# In-enclave cluster size (#52 scaling). Absent or 1 = one process, exactly
# the behaviour before this existed; set with the instance size that has the
# cores for it. Read by server.mjs; see clusterProto.mjs.
ENCLAVE_WORKERS=$(jq -r '.enclave_workers // "1"' /tmp/init.json)
# PII detector timeout in ms; empty = the enclave default (60 s).
PII_DETECTOR_TIMEOUT_MS=$(jq -r '.pii_detector_timeout_ms // ""' /tmp/init.json)
# Seconds an idle client connection is kept; empty = the enclave default
# (60 s). Clamped in connectionPolicy.mjs.
CLIENT_KEEP_ALIVE_SECONDS=$(jq -r '.client_keep_alive_seconds // ""' /tmp/init.json)
# Certificate renewal in a fleet (#52 DNS-01): exactly one box is the
# authority; in dns01-ci mode CI proves the domain and brings the certificate
# to the authority's /acme/install, with the token below. Defaults are the
# single-box behaviour this image had before.
ACME_RENEWAL_MODE=$(jq -r '.acme_renewal_mode // "alpn"' /tmp/init.json)
ACME_RENEWAL_AUTHORITY=$(jq -r '.acme_renewal_authority // "1"' /tmp/init.json)
ACME_CI_TOKEN=$(jq -r '.acme_ci_token // ""' /tmp/init.json)
AWS_ACCESS_KEY_ID=$(jq -r '.aws_access_key_id // ""' /tmp/init.json)
AWS_SECRET_ACCESS_KEY=$(jq -r '.aws_secret_access_key // ""' /tmp/init.json)
AWS_SESSION_TOKEN=$(jq -r '.aws_session_token // ""' /tmp/init.json)

# Which delivery path actually produced each secret, surfaced on /health (#85).
#
# WHY: boot.sh announces the path with log(), but log() writes to the enclave
# console, and reading that needs --debug-mode, which zeroes every PCR and so
# can never run in production. The result was that the plaintext fallback --
# correct behaviour, since a key problem must never cost users their answers --
# was indistinguishable from a working KMS decrypt. That is precisely how the
# CMK allow-list rotted to two dead measurements unnoticed (#11).
#
# `init-plaintext-after-kms-failure` is kept separate from `init-plaintext` on
# purpose: it is the silent-failure case, the one worth alerting on. Collapsing
# the two would hide exactly the event this exists to expose.
fallback_source() {  # $1 = the marker set so far
  if [ "$1" = "kms-failed" ]; then
    echo "init-plaintext-after-kms-failure"
  else
    echo "init-plaintext"
  fi
}

OPENROUTER_API_KEY=""
OPENROUTER_KEY_SOURCE="absent"
if [ -n "$KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting OpenRouter key via attestation-gated KMS"
  OPENROUTER_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "KMS decrypt FAILED: $(cat /tmp/kms.err)"; OPENROUTER_API_KEY=""; }
  if [ -n "$OPENROUTER_API_KEY" ]; then
    OPENROUTER_KEY_SOURCE="kms"
  else
    OPENROUTER_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$OPENROUTER_API_KEY" ] && [ -n "$KEY_PLAINTEXT" ]; then
  log "using init-channel OpenRouter key (fallback, not attestation-gated)"
  OPENROUTER_API_KEY="$KEY_PLAINTEXT"
  OPENROUTER_KEY_SOURCE=$(fallback_source "$OPENROUTER_KEY_SOURCE")
fi

# Fireworks direct key (Phase 1b) — OPTIONAL. Same KMS-gated/plaintext delivery
# as OpenRouter. When absent, FIREWORKS_API_KEY stays empty and the connector
# routes everything through OpenRouter (the direct candidate is skipped).
FIREWORKS_API_KEY=""
FIREWORKS_KEY_SOURCE="absent"
if [ -n "$FW_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Fireworks key via attestation-gated KMS"
  FIREWORKS_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$FW_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Fireworks KMS decrypt FAILED: $(cat /tmp/kms.err)"; FIREWORKS_API_KEY=""; }
  if [ -n "$FIREWORKS_API_KEY" ]; then
    FIREWORKS_KEY_SOURCE="kms"
  else
    FIREWORKS_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$FIREWORKS_API_KEY" ] && [ -n "$FW_KEY_PLAINTEXT" ]; then
  log "using init-channel Fireworks key (fallback, not attestation-gated)"
  FIREWORKS_API_KEY="$FW_KEY_PLAINTEXT"
  FIREWORKS_KEY_SOURCE=$(fallback_source "$FIREWORKS_KEY_SOURCE")
fi

# Anthropic direct key — OPTIONAL. Same KMS-gated/plaintext delivery as the
# other bearer keys. When absent, ANTHROPIC_API_KEY stays empty and the
# connector skips the direct candidate.
ANTHROPIC_API_KEY=""
ANTHROPIC_KEY_SOURCE="absent"
if [ -n "$ANTH_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Anthropic key via attestation-gated KMS"
  ANTHROPIC_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$ANTH_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Anthropic KMS decrypt FAILED: $(cat /tmp/kms.err)"; ANTHROPIC_API_KEY=""; }
  if [ -n "$ANTHROPIC_API_KEY" ]; then
    ANTHROPIC_KEY_SOURCE="kms"
  else
    ANTHROPIC_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$ANTHROPIC_API_KEY" ] && [ -n "$ANTH_KEY_PLAINTEXT" ]; then
  log "using init-channel Anthropic key (fallback, not attestation-gated)"
  ANTHROPIC_API_KEY="$ANTH_KEY_PLAINTEXT"
  ANTHROPIC_KEY_SOURCE=$(fallback_source "$ANTHROPIC_KEY_SOURCE")
fi

# Venice direct key — OPTIONAL. Same KMS-gated/plaintext delivery as the other
# bearer keys. When absent, VENICE_API_KEY stays empty and the connector skips
# the direct candidate.
VENICE_API_KEY=""
VENICE_KEY_SOURCE="absent"
if [ -n "$VENICE_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Venice key via attestation-gated KMS"
  VENICE_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$VENICE_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Venice KMS decrypt FAILED: $(cat /tmp/kms.err)"; VENICE_API_KEY=""; }
  if [ -n "$VENICE_API_KEY" ]; then
    VENICE_KEY_SOURCE="kms"
  else
    VENICE_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$VENICE_API_KEY" ] && [ -n "$VENICE_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel Venice key (fallback, not attestation-gated)"
  VENICE_API_KEY="$VENICE_KEY_PLAINTEXT_IN"
  VENICE_KEY_SOURCE=$(fallback_source "$VENICE_KEY_SOURCE")
fi

# Fireworks-on-Foundry (Azure) key — OPTIONAL. Same KMS-gated/plaintext
# delivery as the other bearer keys (Foundry accepts the account key as a
# plain Bearer token). When absent, FOUNDRY_API_KEY stays empty and the
# connector skips the candidate.
FOUNDRY_API_KEY=""
FOUNDRY_KEY_SOURCE="absent"
if [ -n "$FOUNDRY_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Foundry key via attestation-gated KMS"
  FOUNDRY_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$FOUNDRY_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Foundry KMS decrypt FAILED: $(cat /tmp/kms.err)"; FOUNDRY_API_KEY=""; }
  if [ -n "$FOUNDRY_API_KEY" ]; then
    FOUNDRY_KEY_SOURCE="kms"
  else
    FOUNDRY_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$FOUNDRY_API_KEY" ] && [ -n "$FOUNDRY_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel Foundry key (fallback, not attestation-gated)"
  FOUNDRY_API_KEY="$FOUNDRY_KEY_PLAINTEXT_IN"
  FOUNDRY_KEY_SOURCE=$(fallback_source "$FOUNDRY_KEY_SOURCE")
fi

# Abliteration AI key (horse-power #1371) — OPTIONAL. Same KMS-gated/plaintext
# delivery as the other bearer keys. When absent, ABLITERATION_API_KEY stays
# empty and the connector skips the candidate.
ABLITERATION_API_KEY=""
ABLITERATION_KEY_SOURCE="absent"
if [ -n "$ABLITERATION_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Abliteration key via attestation-gated KMS"
  ABLITERATION_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$ABLITERATION_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Abliteration KMS decrypt FAILED: $(cat /tmp/kms.err)"; ABLITERATION_API_KEY=""; }
  if [ -n "$ABLITERATION_API_KEY" ]; then
    ABLITERATION_KEY_SOURCE="kms"
  else
    ABLITERATION_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$ABLITERATION_API_KEY" ] && [ -n "$ABLITERATION_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel Abliteration key (fallback, not attestation-gated)"
  ABLITERATION_API_KEY="$ABLITERATION_KEY_PLAINTEXT_IN"
  ABLITERATION_KEY_SOURCE=$(fallback_source "$ABLITERATION_KEY_SOURCE")
fi

# Respan gateway key (horse-power #1462) — OPTIONAL. Same KMS-gated/plaintext
# delivery as the other bearer keys. When absent, RESPAN_API_KEY stays
# empty and the connector skips the candidate.
RESPAN_API_KEY=""
RESPAN_KEY_SOURCE="absent"
if [ -n "$RESPAN_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Respan key via attestation-gated KMS"
  RESPAN_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$RESPAN_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Respan KMS decrypt FAILED: $(cat /tmp/kms.err)"; RESPAN_API_KEY=""; }
  if [ -n "$RESPAN_API_KEY" ]; then
    RESPAN_KEY_SOURCE="kms"
  else
    RESPAN_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$RESPAN_API_KEY" ] && [ -n "$RESPAN_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel Respan key (fallback, not attestation-gated)"
  RESPAN_API_KEY="$RESPAN_KEY_PLAINTEXT_IN"
  RESPAN_KEY_SOURCE=$(fallback_source "$RESPAN_KEY_SOURCE")
fi

# OpenAI moderation key (horse-power ADR 0005) — OPTIONAL. A key of its own,
# restricted to the moderation endpoint, separate from the inference key
# above. Same KMS-gated/plaintext delivery as the other bearer keys. When
# absent, a moderation policy from hp reports `unavailable` and the request
# goes ahead unscreened.
OPENAI_MODERATION_API_KEY=""
OPENAI_MODERATION_KEY_SOURCE="absent"
if [ -n "$OPENAI_MODERATION_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting OpenAI moderation key via attestation-gated KMS"
  OPENAI_MODERATION_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$OPENAI_MODERATION_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "OpenAI moderation KMS decrypt FAILED: $(cat /tmp/kms.err)"; OPENAI_MODERATION_API_KEY=""; }
  if [ -n "$OPENAI_MODERATION_API_KEY" ]; then
    OPENAI_MODERATION_KEY_SOURCE="kms"
  else
    OPENAI_MODERATION_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$OPENAI_MODERATION_API_KEY" ] && [ -n "$OPENAI_MODERATION_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel OpenAI moderation key (fallback, not attestation-gated)"
  OPENAI_MODERATION_API_KEY="$OPENAI_MODERATION_KEY_PLAINTEXT_IN"
  OPENAI_MODERATION_KEY_SOURCE=$(fallback_source "$OPENAI_MODERATION_KEY_SOURCE")
fi

# OpenAI first-party key (horse-power #1156) — OPTIONAL. Same KMS-gated/
# plaintext delivery as the other bearer keys. When absent, OPENAI_API_KEY
# stays empty and the connector skips the candidate (OpenRouter serves).
OPENAI_API_KEY=""
OPENAI_KEY_SOURCE="absent"
if [ -n "$OPENAI_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting OpenAI key via attestation-gated KMS"
  OPENAI_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$OPENAI_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "OpenAI KMS decrypt FAILED: $(cat /tmp/kms.err)"; OPENAI_API_KEY=""; }
  if [ -n "$OPENAI_API_KEY" ]; then
    OPENAI_KEY_SOURCE="kms"
  else
    OPENAI_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$OPENAI_API_KEY" ] && [ -n "$OPENAI_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel OpenAI key (fallback, not attestation-gated)"
  OPENAI_API_KEY="$OPENAI_KEY_PLAINTEXT_IN"
  OPENAI_KEY_SOURCE=$(fallback_source "$OPENAI_KEY_SOURCE")
fi

# Deepgram key (#397, text-to-speech) — OPTIONAL. Same KMS-gated/plaintext
# delivery as the other bearer keys. When absent, DEEPGRAM_API_KEY stays empty
# and a speech request for this provider is refused (there is no fallback).
DEEPGRAM_API_KEY=""
DEEPGRAM_KEY_SOURCE="absent"
if [ -n "$DEEPGRAM_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Deepgram key via attestation-gated KMS"
  DEEPGRAM_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$DEEPGRAM_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Deepgram KMS decrypt FAILED: $(cat /tmp/kms.err)"; DEEPGRAM_API_KEY=""; }
  if [ -n "$DEEPGRAM_API_KEY" ]; then
    DEEPGRAM_KEY_SOURCE="kms"
  else
    DEEPGRAM_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$DEEPGRAM_API_KEY" ] && [ -n "$DEEPGRAM_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel Deepgram key (fallback, not attestation-gated)"
  DEEPGRAM_API_KEY="$DEEPGRAM_KEY_PLAINTEXT_IN"
  DEEPGRAM_KEY_SOURCE=$(fallback_source "$DEEPGRAM_KEY_SOURCE")
fi

# ElevenLabs key (#397, text-to-speech) — OPTIONAL. Same KMS-gated/plaintext
# delivery as the other bearer keys. When absent, ELEVENLABS_API_KEY stays empty
# and a speech request for this provider is refused (there is no fallback).
ELEVENLABS_API_KEY=""
ELEVENLABS_KEY_SOURCE="absent"
if [ -n "$ELEVENLABS_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting ElevenLabs key via attestation-gated KMS"
  ELEVENLABS_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$ELEVENLABS_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "ElevenLabs KMS decrypt FAILED: $(cat /tmp/kms.err)"; ELEVENLABS_API_KEY=""; }
  if [ -n "$ELEVENLABS_API_KEY" ]; then
    ELEVENLABS_KEY_SOURCE="kms"
  else
    ELEVENLABS_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$ELEVENLABS_API_KEY" ] && [ -n "$ELEVENLABS_KEY_PLAINTEXT_IN" ]; then
  log "using init-channel ElevenLabs key (fallback, not attestation-gated)"
  ELEVENLABS_API_KEY="$ELEVENLABS_KEY_PLAINTEXT_IN"
  ELEVENLABS_KEY_SOURCE=$(fallback_source "$ELEVENLABS_KEY_SOURCE")
fi


# Tinfoil key (#210) — OPTIONAL. Same KMS-gated/plaintext delivery as the other
# bearer keys. When absent, TINFOIL_API_KEY stays empty: the private relay
# answers 503 and a private/* chat request is refused — never routed elsewhere.
TINFOIL_API_KEY=""
TINFOIL_KEY_SOURCE="absent"
if [ -n "$TINFOIL_KEY_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Tinfoil key via attestation-gated KMS"
  TINFOIL_API_KEY=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$TINFOIL_KEY_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //' | base64 -d) \
    || { log "Tinfoil KMS decrypt FAILED: $(cat /tmp/kms.err)"; TINFOIL_API_KEY=""; }
  if [ -n "$TINFOIL_API_KEY" ]; then
    TINFOIL_KEY_SOURCE="kms"
  else
    TINFOIL_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$TINFOIL_API_KEY" ] && [ -n "$TINFOIL_KEY_PLAINTEXT" ]; then
  log "using init-channel Tinfoil key (fallback, not attestation-gated)"
  TINFOIL_API_KEY="$TINFOIL_KEY_PLAINTEXT"
  TINFOIL_KEY_SOURCE=$(fallback_source "$TINFOIL_KEY_SOURCE")
fi

# Vertex service-account key (Phase 5) — OPTIONAL. The env value the minter
# reads is BASE64 of the SA key JSON (horse-power's VERTEX_SA_KEY_JSON
# encoding). The CIPHERTEXT encrypts the RAW JSON — the natural
# `aws kms encrypt --plaintext fileb://key.json`, same as the bearer keys —
# and kmstool's own base64 output IS therefore already the env encoding, so
# unlike the bearer-key blocks there is NO `base64 -d` here (CodeRabbit,
# this PR: adding one would double-decode and silently skip every vertex
# candidate). The PLAINTEXT fallback field is the only place base64 is made
# by hand. When absent, VERTEX_SA_KEY_JSON stays empty and the connector
# skips the vertex candidate.
VERTEX_SA_KEY_JSON=""
VERTEX_KEY_SOURCE="absent"
if [ -n "$VERTEX_SA_CIPHERTEXT" ] && command -v kmstool_enclave_cli >/dev/null 2>&1; then
  log "decrypting Vertex SA key via attestation-gated KMS"
  VERTEX_SA_KEY_JSON=$(kmstool_enclave_cli decrypt \
      --region "$REGION" \
      --proxy-port ${KMS_VSOCK_PORT} \
      --aws-access-key-id "$AWS_ACCESS_KEY_ID" \
      --aws-secret-access-key "$AWS_SECRET_ACCESS_KEY" \
      --aws-session-token "$AWS_SESSION_TOKEN" \
      --ciphertext "$VERTEX_SA_CIPHERTEXT" 2>/tmp/kms.err \
      | sed 's/^PLAINTEXT: //') \
    || { log "Vertex SA KMS decrypt FAILED: $(cat /tmp/kms.err)"; VERTEX_SA_KEY_JSON=""; }
  if [ -n "$VERTEX_SA_KEY_JSON" ]; then
    VERTEX_KEY_SOURCE="kms"
  else
    VERTEX_KEY_SOURCE="kms-failed"
  fi
fi
if [ -z "$VERTEX_SA_KEY_JSON" ] && [ -n "$VERTEX_SA_PLAINTEXT" ]; then
  log "using init-channel Vertex SA key (fallback, not attestation-gated)"
  VERTEX_SA_KEY_JSON="$VERTEX_SA_PLAINTEXT"
  VERTEX_KEY_SOURCE=$(fallback_source "$VERTEX_KEY_SOURCE")
fi

# Bedrock signing creds (Phase 2) — OPTIONAL. The blob may carry a first creds
# delivery (KMS-enveloped ciphertext + the parent creds kmstool needs, or the
# plaintext fallback fields) so the first boot serves Bedrock before the host's
# first refresh tick. Node owns the decrypt/refresh (bedrockCreds.mjs) because
# these creds EXPIRE and boot.sh cannot re-export env into a running process —
# hand it the raw subset and let it apply the same logic the 7001 channel uses.
BEDROCK_INIT_JSON=$(jq -c '{bedrock_creds_ciphertext, bedrock_access_key_id,
  bedrock_secret_access_key, bedrock_session_token, bedrock_expiration,
  aws_access_key_id, aws_secret_access_key, aws_session_token, region}
  | with_entries(select(.value != null and .value != ""))' /tmp/init.json)
# Gate on the KEYS, not a substring of the serialized JSON — the subset also
# carries aws_* parent creds whose VALUES could contain the byte sequence
# "bedrock" (they ride along for every ciphertext mode, bedrock or not).
if ! printf '%s' "$BEDROCK_INIT_JSON" | jq -e 'keys | any(startswith("bedrock"))' >/dev/null 2>&1; then
  BEDROCK_INIT_JSON="" # no bedrock fields delivered — stay inert
fi
rm -f /tmp/init.json

# --- Ephemeral TLS cert (client TLS terminates inside the enclave) ------------
# P-256, the same key type ACME issues. With an RSA boot key the process held
# one certificate of each type, and a TLS 1.2 client that prefers ECDHE-RSA was
# served the self-signed one for api.ppq.ai even after the ACME certificate was
# installed (#195). One key type means no cipher family can pick a different
# certificate than the one SNI and the default context intend.
mkdir -p /app/tls
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout /app/tls/key.pem -out /app/tls/cert.pem \
  -days 365 -subj "/CN=ppq-enclave-proxy" >/dev/null 2>&1
log "generated ephemeral TLS cert"

export OPENROUTER_KEY_SOURCE FIREWORKS_KEY_SOURCE ANTHROPIC_KEY_SOURCE VERTEX_KEY_SOURCE VENICE_KEY_SOURCE TINFOIL_KEY_SOURCE FOUNDRY_KEY_SOURCE OPENAI_KEY_SOURCE DEEPGRAM_KEY_SOURCE ELEVENLABS_KEY_SOURCE ABLITERATION_KEY_SOURCE OPENAI_MODERATION_KEY_SOURCE RESPAN_KEY_SOURCE
export OPENROUTER_API_KEY SETTLE_HOST ENCLAVE_SETTLE_SECRET SAFETY_IDENTIFIER_SECRET
export PASSTHROUGH_HOST
export TRANSCRIBE_IN_ENCLAVE
export ENCLAVE_BOX_ID
export FIREWORKS_API_KEY
export ANTHROPIC_API_KEY
export VENICE_API_KEY
export FOUNDRY_API_KEY
export OPENAI_API_KEY
export DEEPGRAM_API_KEY
export ELEVENLABS_API_KEY
export ABLITERATION_API_KEY
export RESPAN_API_KEY
export OPENAI_MODERATION_API_KEY
export VERTEX_SA_KEY_JSON
export TINFOIL_API_KEY
export BEDROCK_INIT_JSON
export INBOUND_PORT=${INBOUND_VSOCK_PORT}
export PP_PORT=${INBOUND_PP_VSOCK_PORT}
export OR_PORT=${OR_VSOCK_PORT}
export SETTLE_PORT=${SETTLE_VSOCK_PORT}
export FIREWORKS_PORT=${FIREWORKS_VSOCK_PORT}
export BEDROCK_USE2_PORT=${BEDROCK_USE2_VSOCK_PORT}
export BEDROCK_USE1_PORT=${BEDROCK_USE1_VSOCK_PORT}
export BEDROCK_USW2_PORT=${BEDROCK_USW2_VSOCK_PORT}
export ANTHROPIC_PORT=${ANTHROPIC_VSOCK_PORT}
export VENICE_PORT=${VENICE_VSOCK_PORT}
export FOUNDRY_PORT=${FOUNDRY_VSOCK_PORT}
export OPENAI_PORT=${OPENAI_VSOCK_PORT}
export DEEPGRAM_PORT=${DEEPGRAM_VSOCK_PORT}
export ELEVENLABS_PORT=${ELEVENLABS_VSOCK_PORT}
export ABLITERATION_PORT=${ABLITERATION_VSOCK_PORT}
export RESPAN_PORT=${RESPAN_VSOCK_PORT}
export VERTEX_PORT=${VERTEX_VSOCK_PORT}
export GOOGLE_OAUTH_PORT=${GOOGLE_OAUTH_VSOCK_PORT}
export TINFOIL_PORT=${TINFOIL_VSOCK_PORT}
export TINFOIL_ATC_PORT=${TINFOIL_ATC_VSOCK_PORT}
# The detector reuses the KMS-gated TINFOIL_API_KEY above; no key of its own.
export PII_DETECTOR_PORT=${PII_DETECTOR_VSOCK_PORT}
export PII_DETECTOR_TIMEOUT_MS
export CLIENT_KEEP_ALIVE_SECONDS
export ACME_DOMAIN ACME_DIRECTORY ACME_EMAIL
# KMS access for the Node process. boot.sh does its own decrypts in shell, but
# the sealed store must seal at ACME-issue time, which is after this script has
# exec'd into node — so the credentials have to travel.
#
# THESE EXPIRE. They are the parent's instance-role credentials, roughly six
# hours. That is why the store's renewal decision is made AT BOOT rather than on
# a long-running timer: at boot they are minutes old. With ~7 rotations a week
# against a 90-day certificate there are dozens of chances to renew inside the
# window, so a timer would add a credential-refresh problem to buy nothing.
export ACME_STORE_KEY_ID ACME_STORE_BLOB
export STORE_PORT=${STORE_VSOCK_PORT}
export KMS_REGION="$REGION"
export KMS_AWS_ACCESS_KEY_ID="$AWS_ACCESS_KEY_ID"
export KMS_AWS_SECRET_ACCESS_KEY="$AWS_SECRET_ACCESS_KEY"
export KMS_AWS_SESSION_TOKEN="$AWS_SESSION_TOKEN"
export ACME_STAGING_PORT=${ACME_STAGING_VSOCK_PORT}
export ACME_PROD_PORT=${ACME_PROD_VSOCK_PORT}
export KMS_PORT=${KMS_VSOCK_PORT}
export CREDS_PORT=${CREDS_VSOCK_PORT}
export ENCLAVE_WORKERS
export ACME_RENEWAL_MODE ACME_RENEWAL_AUTHORITY ACME_CI_TOKEN

# --- Inbound tunnel: host vsock -> in-enclave TLS server ----------------------
# The parent forwards raw client TCP (incl. TLS handshake) to vsock:8443; hand it
# to the Node HTTPS server on 127.0.0.1:8443.
# backlog: the same 5-deep default queue exists on this hop; see run-host.sh.
socat VSOCK-LISTEN:${INBOUND_VSOCK_PORT},reuseaddr,fork,backlog=1024 \
      TCP4-CONNECT:127.0.0.1:${INBOUND_VSOCK_PORT} &
# api path: the same, one port over. The bytes carry a PROXY header ahead of
# the ClientHello; Node's proxyListener.mjs strips it and hands the rest to the
# same TLS server. Unconditional like the block above: a listener with no
# traffic is harmless, and the host only feeds it when INBOUND_PP_SOCKET is
# set (run-host.sh).
socat VSOCK-LISTEN:${INBOUND_PP_VSOCK_PORT},reuseaddr,fork,backlog=1024 \
      TCP4-CONNECT:127.0.0.1:${INBOUND_PP_VSOCK_PORT} &

log "starting node proxy (key_loaded=$([ -n "$OPENROUTER_API_KEY" ] && echo yes || echo no))"
exec node /app/src/server.mjs
