#!/usr/bin/env bash
# Send the one-shot init blob to a running enclave over vsock:7000.
#
# Two key-delivery modes:
#   KMS (attestation-gated, preferred):
#       OPENROUTER_KEY_CIPHERTEXT=<base64 KMS ciphertext> ./send-init.sh
#     The parent passes its IMDS role credentials + the ciphertext; the enclave
#     runs kmstool_enclave_cli, and KMS releases the key ONLY if the attestation
#     PCR0 matches the key policy. The parent never sees the plaintext key.
#   Plaintext (PoC fallback, NOT gated):
#       OPENROUTER_KEY_PLAINTEXT=sk-... ./send-init.sh
#
# Env: SETTLE_HOST, ENCLAVE_SETTLE_SECRET, REGION (default us-east-1),
#      PASSTHROUGH_HOST (optional) — Host/SNI for routes the enclave proxies to
#        horse-power instead of serving (api.ppq.ai on the enclave). Empty
#        keeps unknown routes at 404.
#      TRANSCRIBE_IN_ENCLAVE (optional) — "1" serves /ws/transcribe inside the
#        enclave (enclave/src/transcribe.mjs) instead of proxying it. Takes
#        effect only with PASSTHROUGH_HOST and ENCLAVE_SETTLE_SECRET set;
#        without either the route stays proxied. Once it is in effect there
#        is no falling back: a horse-power that does not take the metered
#        control session means every session is refused, not proxied.
#      ENCLAVE_CID (default 16)
#      ACME_STORE_KEY_ID (optional) — CMK for the sealed certificate store
#        (#83). Absent leaves the store inert: the enclave runs no seal/unseal
#        at all and reports acme_store:"absent" on /health. The enclave calls
#        kmstool itself for this, so it needs GenerateDataKey as well as Decrypt
#        on that key, both attestation-gated.
#      SAFETY_IDENTIFIER_SECRET (optional) — must equal horse-power's value so
#        the OpenAI safety identifier (issue #657) matches the cleartext path;
#        if unset, the enclave simply omits the identifier (no-op).
set -euo pipefail

REGION="${REGION:-us-east-1}"
# The sealed certificate the parent persisted from an earlier boot (#83). Read
# from disk by default: forgetting it would silently spend one of Let's
# Encrypt's five weekly duplicates on the next order.
STORE_PATH="${STORE_PATH:-/var/lib/ppq-enclave/acme-store.json}"
# Fleet distribution (#52 scaling, step 3): a box that has never booted, or
# whose local copy is older than what the renewal authority published, takes
# the S3 copy. Newer-wins by S3 LastModified vs the local mtime; a missing
# object or no S3 access simply keeps whatever is local (or nothing, costing
# one order). STORE_S3_PULL="" disables the pull (a dev box, which must never
# read the production store).
#
# NOT STORE_S3: that is run-host.sh's PUBLISH switch, and boot-enclave.sh sets
# it empty on every non-authority fleet box, which must still PULL. One variable
# cannot mean "pull yes, push no" (#173). Until #173 both scripts read
# `${STORE_S3:-…}`, so the empty value was ignored in both directions.
STORE_S3_PULL="${STORE_S3_PULL-s3://ppq-enclave-sealed-store/acme-store.json}"
if [ -z "${ACME_STORE_BLOB:-}" ] && [ -n "$STORE_S3_PULL" ] && command -v aws >/dev/null 2>&1; then
  BUCKET="${STORE_S3_PULL#s3://}"; KEY="${BUCKET#*/}"; BUCKET="${BUCKET%%/*}"
  REMOTE_TS=$(aws s3api head-object --bucket "$BUCKET" --key "$KEY" --region "$REGION" \
    --query LastModified --output text 2>/dev/null || true)
  if [ -n "$REMOTE_TS" ] && [ "$REMOTE_TS" != "None" ]; then
    REMOTE_EPOCH=$(date -d "$REMOTE_TS" +%s 2>/dev/null || echo 0)
    LOCAL_EPOCH=$( [ -s "$STORE_PATH" ] && stat -c %Y "$STORE_PATH" || echo 0 )
    if [ "$REMOTE_EPOCH" -gt "$LOCAL_EPOCH" ]; then
      mkdir -p "$(dirname "$STORE_PATH")"
      if aws s3 cp "$STORE_S3_PULL" "${STORE_PATH}.s3" --region "$REGION" --only-show-errors; then
        mv -f "${STORE_PATH}.s3" "$STORE_PATH"
        echo ">> sealed store: took the S3 copy (newer than local)"
      fi
    fi
  fi
fi
if [ -z "${ACME_STORE_BLOB:-}" ] && [ -s "$STORE_PATH" ]; then
  ACME_STORE_BLOB=$(cat "$STORE_PATH")
fi
ENCLAVE_CID="${ENCLAVE_CID:-16}"
: "${SETTLE_HOST:?set SETTLE_HOST}"
: "${ENCLAVE_SETTLE_SECRET:?set ENCLAVE_SETTLE_SECRET}"

# The enclave accepts only the horse-power names baked into its measured image
# (enclave/src/hpHosts.mjs, Oct 17-19 security reports): any other value leaves
# the arm unset inside the enclave -- authorize 503, nothing settles -- and the
# box serves no chat until re-inited. Refusing here turns that into a fast,
# legible failure on the host instead of a dark enclave. The check reads the
# same file the image was built from; it is a convenience, the enclave is the
# enforcement.
HP_HOSTS_FILE="$(cd "$(dirname "$0")/.." && pwd)/enclave/src/hpHosts.mjs"
hp_host_allowed() {  # $1 = hostname; exact match against the quoted entries of HP_HOSTS
  local h
  # A hostname is letters, digits, dots and hyphens; anything else (a newline
  # above all: grep -F would read a multi-line value as several patterns and
  # let `bogus<LF>backend.ppq.ai` through) is refused before matching.
  case "$1" in *[!A-Za-z0-9.-]*|'') return 1;; esac
  h=$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed 's/\.$//')
  grep -qF "'${h}'," "$HP_HOSTS_FILE"
}
if [ -f "$HP_HOSTS_FILE" ]; then
  hp_host_allowed "$SETTLE_HOST" \
    || { echo "!! SETTLE_HOST=${SETTLE_HOST} is not in enclave/src/hpHosts.mjs; the enclave would refuse it" >&2; exit 1; }
  if [ -n "${PASSTHROUGH_HOST:-}" ]; then
    hp_host_allowed "$PASSTHROUGH_HOST" \
      || { echo "!! PASSTHROUGH_HOST=${PASSTHROUGH_HOST} is not in enclave/src/hpHosts.mjs; the enclave would refuse it" >&2; exit 1; }
  fi
fi

CIPHERTEXT="${OPENROUTER_KEY_CIPHERTEXT:-}"
PLAINTEXT="${OPENROUTER_KEY_PLAINTEXT:-}"
# Fireworks direct key (Phase 1b) — OPTIONAL. Same two delivery modes.
FW_CIPHERTEXT="${FIREWORKS_KEY_CIPHERTEXT:-}"
FW_PLAINTEXT="${FIREWORKS_KEY_PLAINTEXT:-}"
# Anthropic direct key — OPTIONAL. Same two delivery modes.
ANTH_CIPHERTEXT="${ANTHROPIC_KEY_CIPHERTEXT:-}"
ANTH_PLAINTEXT="${ANTHROPIC_KEY_PLAINTEXT:-}"
# Venice direct key — OPTIONAL. Same two delivery modes.
VENICE_CIPHERTEXT="${VENICE_KEY_CIPHERTEXT:-}"
VENICE_PLAINTEXT="${VENICE_KEY_PLAINTEXT:-}"
# Fireworks-on-Foundry (Azure) key — OPTIONAL. Same two delivery modes.
FOUNDRY_CIPHERTEXT="${FOUNDRY_KEY_CIPHERTEXT:-}"
FOUNDRY_PLAINTEXT="${FOUNDRY_KEY_PLAINTEXT:-}"
# OpenAI first-party key (horse-power #1156) — OPTIONAL. Same two delivery modes.
OPENAI_CIPHERTEXT="${OPENAI_KEY_CIPHERTEXT:-}"
OPENAI_PLAINTEXT="${OPENAI_KEY_PLAINTEXT:-}"
# Text-to-speech keys (#397): Deepgram and ElevenLabs — OPTIONAL. Same two delivery modes.
DEEPGRAM_CIPHERTEXT="${DEEPGRAM_KEY_CIPHERTEXT:-}"
DEEPGRAM_PLAINTEXT="${DEEPGRAM_KEY_PLAINTEXT:-}"
ELEVENLABS_CIPHERTEXT="${ELEVENLABS_KEY_CIPHERTEXT:-}"
ELEVENLABS_PLAINTEXT="${ELEVENLABS_KEY_PLAINTEXT:-}"
# Abliteration AI key (horse-power #1371) — OPTIONAL. Same two delivery modes.
ABLITERATION_CIPHERTEXT="${ABLITERATION_KEY_CIPHERTEXT:-}"
ABLITERATION_PLAINTEXT="${ABLITERATION_KEY_PLAINTEXT:-}"
# Respan gateway key (horse-power #1462) — OPTIONAL. Same two delivery modes.
RESPAN_CIPHERTEXT="${RESPAN_KEY_CIPHERTEXT:-}"
RESPAN_PLAINTEXT="${RESPAN_KEY_PLAINTEXT:-}"
# OpenAI moderation key (horse-power ADR 0005) — OPTIONAL. Same two delivery modes.
OPENAI_MODERATION_CIPHERTEXT="${OPENAI_MODERATION_KEY_CIPHERTEXT:-}"
OPENAI_MODERATION_PLAINTEXT="${OPENAI_MODERATION_KEY_PLAINTEXT:-}"
# Vertex SA key (Phase 5) — OPTIONAL. The CIPHERTEXT KMS-encrypts the RAW SA
# key JSON (`aws kms encrypt --plaintext fileb://key.json`, same as the bearer
# keys); the PLAINTEXT fallback carries BASE64 of that JSON (hp's
# VERTEX_SA_KEY_JSON encoding). Do not base64 the file before encrypting —
# boot.sh relies on kmstool's output encoding being the env encoding.
VERTEX_CIPHERTEXT="${VERTEX_SA_KEY_CIPHERTEXT:-}"
VERTEX_PLAINTEXT="${VERTEX_SA_KEY_PLAINTEXT:-}"
# Tinfoil key (#210) — OPTIONAL. Same two delivery modes.
TINFOIL_CIPHERTEXT="${TINFOIL_KEY_CIPHERTEXT:-}"
TINFOIL_PLAINTEXT="${TINFOIL_KEY_PLAINTEXT:-}"
# Bedrock signing creds (Phase 2) — OPTIONAL first delivery so the enclave can
# serve Bedrock before the first send-creds.sh timer tick. Either a KMS
# ciphertext of the creds JSON (attestation-gated; scripts/send-creds.sh builds
# it) or the plaintext triple (fallback, not gated). Refreshes ride vsock:7001.
# BEDROCK_EXPIRATION is REQUIRED with the plaintext triple — the enclave
# rejects expiration-less creds rather than treating them as never-expiring.
BR_CIPHERTEXT="${BEDROCK_CREDS_CIPHERTEXT:-}"
BR_AKID="${BEDROCK_ACCESS_KEY_ID:-}"
BR_SECRET="${BEDROCK_SECRET_ACCESS_KEY:-}"
BR_TOKEN="${BEDROCK_SESSION_TOKEN:-}"
BR_EXPIRATION="${BEDROCK_EXPIRATION:-}"

# One IMDSv2 token, shared by the instance-id lookup and the role-credential
# fetch below. Best-effort with a short timeout: off EC2 (a dev box) IMDS does
# not answer, and that must not stall or abort the send.
TOK=$(curl -s -m 2 -X PUT "http://169.254.169.254/latest/api/token" \
      -H "X-aws-ec2-metadata-token-ttl-seconds: 60" || true)
# The instance id rides the init blob as `box_id` and comes back out on every
# request trace as `enclave.box` (trace.mjs), so support can tell one slow box
# from a slow fleet. Empty when IMDS is unavailable; the enclave then omits it.
BOX_ID=$(curl -s -m 2 -H "X-aws-ec2-metadata-token: $TOK" \
      http://169.254.169.254/latest/meta-data/instance-id || true)

AKID="" ; SECRET="" ; TOKEN=""
if [ -n "$CIPHERTEXT" ] || [ -n "$FW_CIPHERTEXT" ] || [ -n "$BR_CIPHERTEXT" ] || [ -n "$ANTH_CIPHERTEXT" ] || [ -n "$VENICE_CIPHERTEXT" ] || [ -n "$FOUNDRY_CIPHERTEXT" ] || [ -n "$OPENAI_CIPHERTEXT" ] || [ -n "$DEEPGRAM_CIPHERTEXT" ] || [ -n "$ELEVENLABS_CIPHERTEXT" ] || [ -n "$ABLITERATION_CIPHERTEXT" ] || [ -n "$RESPAN_CIPHERTEXT" ] || [ -n "$OPENAI_MODERATION_CIPHERTEXT" ] || [ -n "$VERTEX_CIPHERTEXT" ] || [ -n "$TINFOIL_CIPHERTEXT" ]; then
  echo ">> fetching IMDS role credentials for in-enclave KMS decrypt"
  ROLE=$(curl -s -H "X-aws-ec2-metadata-token: $TOK" \
        http://169.254.169.254/latest/meta-data/iam/security-credentials/)
  CREDS=$(curl -s -H "X-aws-ec2-metadata-token: $TOK" \
        "http://169.254.169.254/latest/meta-data/iam/security-credentials/$ROLE")
  AKID=$(echo "$CREDS" | jq -r '.AccessKeyId')
  SECRET=$(echo "$CREDS" | jq -r '.SecretAccessKey')
  TOKEN=$(echo "$CREDS" | jq -r '.Token')
fi

# Secrets ride the ENVIRONMENT into jq, never `--arg` — /proc/<pid>/cmdline is
# world-readable on Linux, so argument-passed keys would be exposed to any
# local process for the call's duration (CodeRabbit, PR #17).
BLOB=$(BL_REGION="$REGION" BL_SETTLE_HOST="$SETTLE_HOST" \
  BL_PASSTHROUGH_HOST="${PASSTHROUGH_HOST:-}" \
  BL_TRANSCRIBE_IN_ENCLAVE="${TRANSCRIBE_IN_ENCLAVE:-}" \
  BL_BOX_ID="${BOX_ID:-}" \
  BL_SETTLE_SECRET="$ENCLAVE_SETTLE_SECRET" \
  BL_SAFETY_SECRET="${SAFETY_IDENTIFIER_SECRET:-}" \
  BL_OR_CT="$CIPHERTEXT" BL_OR_PT="$PLAINTEXT" \
  BL_FW_CT="$FW_CIPHERTEXT" BL_FW_PT="$FW_PLAINTEXT" \
  BL_ANTH_CT="$ANTH_CIPHERTEXT" BL_ANTH_PT="$ANTH_PLAINTEXT" \
  BL_VENICE_CT="$VENICE_CIPHERTEXT" BL_VENICE_PT="$VENICE_PLAINTEXT" \
  BL_FOUNDRY_CT="$FOUNDRY_CIPHERTEXT" BL_FOUNDRY_PT="$FOUNDRY_PLAINTEXT" \
  BL_OPENAI_CT="$OPENAI_CIPHERTEXT" BL_OPENAI_PT="$OPENAI_PLAINTEXT" \
  BL_DEEPGRAM_CT="$DEEPGRAM_CIPHERTEXT" BL_DEEPGRAM_PT="$DEEPGRAM_PLAINTEXT" \
  BL_ELEVENLABS_CT="$ELEVENLABS_CIPHERTEXT" BL_ELEVENLABS_PT="$ELEVENLABS_PLAINTEXT" \
  BL_ABLITERATION_CT="$ABLITERATION_CIPHERTEXT" BL_ABLITERATION_PT="$ABLITERATION_PLAINTEXT" \
  BL_RESPAN_CT="$RESPAN_CIPHERTEXT" BL_RESPAN_PT="$RESPAN_PLAINTEXT" \
  BL_OAIMOD_CT="$OPENAI_MODERATION_CIPHERTEXT" BL_OAIMOD_PT="$OPENAI_MODERATION_PLAINTEXT" \
  BL_VERTEX_CT="$VERTEX_CIPHERTEXT" BL_VERTEX_PT="$VERTEX_PLAINTEXT" \
  BL_TINFOIL_CT="$TINFOIL_CIPHERTEXT" BL_TINFOIL_PT="$TINFOIL_PLAINTEXT" \
  BL_BR_CT="$BR_CIPHERTEXT" BL_BR_AKID="$BR_AKID" BL_BR_SECRET="$BR_SECRET" \
  BL_BR_TOKEN="$BR_TOKEN" BL_BR_EXP="$BR_EXPIRATION" \
  BL_AKID="$AKID" BL_SECRET="$SECRET" BL_TOKEN="$TOKEN" \
  BL_ACME_STORE_KEY_ID="${ACME_STORE_KEY_ID:-}" \
  BL_ACME_STORE="${ACME_STORE_BLOB:-}" \
  BL_ACME_DOMAIN="${ACME_DOMAIN:-}" BL_ACME_DIRECTORY="${ACME_DIRECTORY:-}" \
  BL_ACME_EMAIL="${ACME_EMAIL:-}" \
  BL_WORKERS="${ENCLAVE_WORKERS:-1}" \
  BL_PII_TIMEOUT="${PII_DETECTOR_TIMEOUT_MS:-}" \
  BL_KEEP_ALIVE="${CLIENT_KEEP_ALIVE_SECONDS:-}" \
  BL_ACME_RENEWAL_MODE="${ACME_RENEWAL_MODE:-alpn}" \
  BL_ACME_RENEWAL_AUTHORITY="${ACME_RENEWAL_AUTHORITY:-1}" \
  BL_ACME_CI_TOKEN="${ACME_CI_TOKEN:-}" \
  jq -n '{region: env.BL_REGION, settle_host: env.BL_SETTLE_HOST,
    passthrough_host: env.BL_PASSTHROUGH_HOST,
    transcribe_in_enclave: env.BL_TRANSCRIBE_IN_ENCLAVE,
    box_id: env.BL_BOX_ID,
    settle_secret: env.BL_SETTLE_SECRET, safety_secret: env.BL_SAFETY_SECRET,
    openrouter_key_ciphertext: env.BL_OR_CT, openrouter_key_plaintext: env.BL_OR_PT,
    fireworks_key_ciphertext: env.BL_FW_CT, fireworks_key_plaintext: env.BL_FW_PT,
    anthropic_key_ciphertext: env.BL_ANTH_CT, anthropic_key_plaintext: env.BL_ANTH_PT,
    venice_key_ciphertext: env.BL_VENICE_CT, venice_key_plaintext: env.BL_VENICE_PT,
    foundry_key_ciphertext: env.BL_FOUNDRY_CT, foundry_key_plaintext: env.BL_FOUNDRY_PT,
    openai_key_ciphertext: env.BL_OPENAI_CT, openai_key_plaintext: env.BL_OPENAI_PT,
    deepgram_key_ciphertext: env.BL_DEEPGRAM_CT, deepgram_key_plaintext: env.BL_DEEPGRAM_PT,
    elevenlabs_key_ciphertext: env.BL_ELEVENLABS_CT, elevenlabs_key_plaintext: env.BL_ELEVENLABS_PT,
    abliteration_key_ciphertext: env.BL_ABLITERATION_CT, abliteration_key_plaintext: env.BL_ABLITERATION_PT,
    respan_key_ciphertext: env.BL_RESPAN_CT, respan_key_plaintext: env.BL_RESPAN_PT,
    openai_moderation_key_ciphertext: env.BL_OAIMOD_CT, openai_moderation_key_plaintext: env.BL_OAIMOD_PT,
    vertex_sa_key_ciphertext: env.BL_VERTEX_CT, vertex_sa_key_plaintext: env.BL_VERTEX_PT,
    tinfoil_key_ciphertext: env.BL_TINFOIL_CT, tinfoil_key_plaintext: env.BL_TINFOIL_PT,
    bedrock_creds_ciphertext: env.BL_BR_CT, bedrock_access_key_id: env.BL_BR_AKID,
    bedrock_secret_access_key: env.BL_BR_SECRET, bedrock_session_token: env.BL_BR_TOKEN,
    bedrock_expiration: env.BL_BR_EXP,
    aws_access_key_id: env.BL_AKID, aws_secret_access_key: env.BL_SECRET,
    aws_session_token: env.BL_TOKEN,
    acme_domain: env.BL_ACME_DOMAIN, acme_directory: env.BL_ACME_DIRECTORY,
    acme_email: env.BL_ACME_EMAIL,
    acme_store_key_id: env.BL_ACME_STORE_KEY_ID,
    enclave_workers: env.BL_WORKERS,
    pii_detector_timeout_ms: env.BL_PII_TIMEOUT,
    client_keep_alive_seconds: env.BL_KEEP_ALIVE,
    acme_renewal_mode: env.BL_ACME_RENEWAL_MODE,
    acme_renewal_authority: env.BL_ACME_RENEWAL_AUTHORITY,
    acme_ci_token: env.BL_ACME_CI_TOKEN,
    acme_store: (env.BL_ACME_STORE | if . == "" then null else fromjson end)}')

echo ">> sending init blob to vsock:${ENCLAVE_CID}:7000"
printf '%s' "$BLOB" | socat -u - VSOCK-CONNECT:${ENCLAVE_CID}:7000
echo ">> sent"
