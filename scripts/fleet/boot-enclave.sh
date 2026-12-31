#!/usr/bin/env bash
# Boot the enclave on this host with no operator and no CI (#52 scaling, step 3).
#
# This is the cutover workflow's "Swap the running enclave", "Send the init
# blob" and "Deliver Bedrock signing credentials" steps, run by the box itself
# under its instance role, so that a machine started from the AMI -- by an
# autoscaling group, by a reboot, by a replacement -- comes up serving without
# anyone doing anything. Installed as the systemd oneshot ppq-enclave.service.
#
# Inputs, none of them baked into the image:
#   SSM /ppq-enclave/fleet-config  sizing + ACME settings (plain JSON, not secret)
#   SSM /ppq-enclave/*             provider keys (SecureString) + KMS ciphertexts
#   S3  ppq-enclave-sealed-store   the sealed certificate + EHBP identity blob
#
# The EIF is the one the AMI was baked with; a new measurement reaches a fleet
# box through a new AMI (instance refresh), never by rebuilding on the box.
set -euo pipefail
REGION="${REGION:-us-east-1}"
log() { echo "[boot-enclave] $*"; logger -t boot-enclave "$*"; }

CFG=$(aws ssm get-parameter --name /ppq-enclave/fleet-config --region "$REGION" --query Parameter.Value --output text)
cfg() { printf '%s' "$CFG" | jq -r --arg k "$1" '.[$k] // empty'; }
CHECKOUT="$(cfg checkout)"; CHECKOUT="${CHECKOUT:-/home/ec2-user/ppq-enclave-proxy}"
EIF="${EIF:-$CHECKOUT/build/ppq-enclave-proxy.eif}"
[ -s "$EIF" ] || { log "no EIF at $EIF"; exit 1; }
ENCLAVE_CID="$(cfg enclave_cid)"; ENCLAVE_CID="${ENCLAVE_CID:-16}"

# The allocator pool must fit what fleet-config asks for. It is baked into the
# AMI; asserting here turns a mismatch into a clear log line, not a run-enclave
# error twenty lines later.
POOL_CPUS=$(awk '/^cpu_count:/{print $2}' /etc/nitro_enclaves/allocator.yaml)
POOL_MEM=$(awk '/^memory_mib:/{print $2}' /etc/nitro_enclaves/allocator.yaml)
[ "${POOL_CPUS:-0}" -ge "$(cfg cpus)" ] && [ "${POOL_MEM:-0}" -ge "$(cfg memory_mib)" ] \
  || { log "allocator pool ${POOL_CPUS}vCPU/${POOL_MEM}MiB < fleet-config $(cfg cpus)/$(cfg memory_mib)"; exit 1; }

# The api arm (plan W2): fleet-config `inbound_pp_socket` (/run/ppq/pp.sock)
# starts the host-side forwarder behind nginx's :8445 arm, and
# `passthrough_host` (backend.ppq.ai) lets the enclave proxy the routes it does
# not serve. Both empty = both off, which is how a box behaves until the api
# NLB and the arm exist (scripts/fleet/create-api-nlb.sh, install-pp-arm.sh).
log "starting enclave: $(cfg cpus) vCPU, $(cfg memory_mib) MiB, workers=$(cfg workers), pp_socket=$(cfg inbound_pp_socket), passthrough=$(cfg passthrough_host)"
# Single writer (#52 step 3): only the renewal authority publishes the sealed
# store to S3. A fleet box still PULLS it at boot (send-init.sh reads
# STORE_S3_PULL, which this does not touch); it must never push, or an older
# local copy could overwrite the authority's renewal. STORE_S3 is run-host.sh's
# publish switch only (#173).
[ "$(cfg acme_renewal_authority)" = "1" ] || export STORE_S3=""
cd "$CHECKOUT"
# run-host.sh occasionally dies on a socat race before the enclave is up; the
# cutover retries once, so do the same.
host_ok=0
for attempt in 1 2; do
  if HOME=/root NITRO_CLI_ARTIFACTS=/home/ec2-user/nitro-artifacts \
     ENCLAVE_CPUS="$(cfg cpus)" ENCLAVE_MEMORY_MIB="$(cfg memory_mib)" \
     SETTLE_HOST="$(cfg settle_host)" REGION="$REGION" ENCLAVE_CID="$ENCLAVE_CID" EIF="$EIF" \
     INBOUND_PP_SOCKET="$(cfg inbound_pp_socket)" \
     bash scripts/run-host.sh; then host_ok=1; break; fi
  log "run-host.sh failed (attempt $attempt)"; sleep 5
done
# Without this, a host restart where BOTH attempts failed could still find the
# previous enclave RUNNING below and carry on with missing tunnels (#173).
[ "$host_ok" = 1 ] || { log "run-host.sh failed twice; not continuing"; exit 1; }
for i in $(seq 1 30); do
  nitro-cli describe-enclaves | grep -q '"State": "RUNNING"' && break; sleep 2
done
nitro-cli describe-enclaves | grep -q '"State": "RUNNING"' || { log "enclave did not reach RUNNING"; exit 1; }

p() { aws ssm get-parameter --name "/ppq-enclave/$1" --with-decryption --region "$REGION" --query Parameter.Value --output text; }
log "sending init blob"
export OPENROUTER_KEY_CIPHERTEXT="$(p openrouter-key-ciphertext)" OPENROUTER_KEY_PLAINTEXT="$(p openrouter-key)" \
  VERTEX_SA_KEY_CIPHERTEXT="$(p vertex-sa-key-ciphertext)" VERTEX_SA_KEY_PLAINTEXT="$(p vertex-sa-key)" \
  ANTHROPIC_KEY_CIPHERTEXT="$(p anthropic-key-ciphertext)" ANTHROPIC_KEY_PLAINTEXT="$(p anthropic-key)" \
  FIREWORKS_KEY_CIPHERTEXT="$(p fireworks-key-ciphertext)" FIREWORKS_KEY_PLAINTEXT="$(p fireworks-key)" \
  TINFOIL_KEY_CIPHERTEXT="$(p tinfoil-key-ciphertext 2>/dev/null || true)" TINFOIL_KEY_PLAINTEXT="$(p tinfoil-key 2>/dev/null || true)" \
  VENICE_KEY_CIPHERTEXT="$(p venice-key-ciphertext 2>/dev/null || true)" VENICE_KEY_PLAINTEXT="$(p venice-key 2>/dev/null || true)" \
  FOUNDRY_KEY_CIPHERTEXT="$(p foundry-key-ciphertext 2>/dev/null || true)" FOUNDRY_KEY_PLAINTEXT="$(p foundry-key 2>/dev/null || true)" \
  OPENAI_KEY_CIPHERTEXT="$(p openai-key-ciphertext 2>/dev/null || true)" OPENAI_KEY_PLAINTEXT="$(p openai-key 2>/dev/null || true)" \
  DEEPGRAM_KEY_CIPHERTEXT="$(p deepgram-key-ciphertext 2>/dev/null || true)" DEEPGRAM_KEY_PLAINTEXT="$(p deepgram-key 2>/dev/null || true)" \
  ELEVENLABS_KEY_CIPHERTEXT="$(p elevenlabs-key-ciphertext 2>/dev/null || true)" ELEVENLABS_KEY_PLAINTEXT="$(p elevenlabs-key 2>/dev/null || true)" \
  ABLITERATION_KEY_CIPHERTEXT="$(p abliteration-key-ciphertext 2>/dev/null || true)" ABLITERATION_KEY_PLAINTEXT="$(p abliteration-key 2>/dev/null || true)" \
  RESPAN_KEY_CIPHERTEXT="$(p respan-key-ciphertext 2>/dev/null || true)" RESPAN_KEY_PLAINTEXT="$(p respan-key 2>/dev/null || true)" \
  OPENAI_MODERATION_KEY_CIPHERTEXT="$(p openai-moderation-key-ciphertext 2>/dev/null || true)" OPENAI_MODERATION_KEY_PLAINTEXT="$(p openai-moderation-key 2>/dev/null || true)" \
  ENCLAVE_SETTLE_SECRET="$(p settle-secret)" SAFETY_IDENTIFIER_SECRET="$(p safety-identifier)" \
  ACME_STORE_KEY_ID="$(cfg acme_store_key_id)" ACME_DOMAIN="$(cfg acme_domain)" ACME_DIRECTORY="$(cfg acme_directory)" \
  ENCLAVE_WORKERS="$(cfg workers)" SETTLE_HOST="$(cfg settle_host)" REGION="$REGION" ENCLAVE_CID="$ENCLAVE_CID" \
  PASSTHROUGH_HOST="$(cfg passthrough_host)" \
  TRANSCRIBE_IN_ENCLAVE="$(cfg transcribe_in_enclave)" \
  CLIENT_KEEP_ALIVE_SECONDS="$(cfg client_keep_alive_seconds)" \
  ACME_RENEWAL_MODE="$(cfg acme_renewal_mode)" ACME_RENEWAL_AUTHORITY="$(cfg acme_renewal_authority)" \
  ACME_CI_TOKEN="$(p acme-ci-token 2>/dev/null || true)"
bash scripts/send-init.sh

# The creds listener only exists once server.mjs has finished its boot-time
# KMS work; a push before that is silently lost until the timer's next tick
# (20 min of Bedrock falling back to OpenRouter). So: healthy FIRST, then
# deliver.
healthy=0
for i in $(seq 1 45); do
  curl -sk --max-time 5 https://127.0.0.1:8443/health | grep -q '"status":"ok"' && { healthy=1; break; }
  sleep 2
done
[ "$healthy" = 1 ] || { log "enclave started but /health did not answer within 90s"; exit 1; }
log "enclave healthy"

log "installing the Bedrock credential refresh timer"
install -m 644 scripts/systemd/ppq-bedrock-creds.service scripts/systemd/ppq-bedrock-creds.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now ppq-bedrock-creds.timer
systemctl start ppq-bedrock-creds.service || log "first creds delivery failed; the timer retries"
for i in $(seq 1 10); do
  curl -sk --max-time 5 https://127.0.0.1:8443/health | grep -q '"bedrockCredsLoaded":true' && { log "bedrock creds loaded"; exit 0; }
  sleep 2
done
log "bedrock creds not confirmed within 20s; the timer retries (Bedrock falls back to OpenRouter meanwhile)"
exit 0
