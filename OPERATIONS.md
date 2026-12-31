# Operating the enclave fleet

The runbook half of what used to be the README: how the boxes, load
balancers, nginx arms and certificates are put together and kept running.
None of this changes the privacy claim; [README.md](README.md) states the
claim and how to verify it, and this file is for whoever has to keep the
thing serving.

## Hosts and ports

Every box runs the same image. On each box:

| Port | Listener | Carries |
|---|---|---|
| `:443` (nginx, `ssl_preread`) | SNI split: `enclave.ppq.ai` → socat → vsock `:8443` | the web app's chat path; bare ClientHello into the enclave |
| `:8445` (nginx, `proxy_protocol on`) | socat on `/run/ppq/pp.sock` → vsock `:8445` | the `api.ppq.ai` path; a PROXY v1 header, then the ClientHello |
| `127.0.0.1:8444` (nginx, host TLS) | the **rollback arm** | nothing, unless the map in `nginx-sni-split.conf` is flipped |
| `:8443` host forwarder | reachable from one operator IP | `client/verify.mjs` against the enclave's own server name |

Nothing on the host holds a key for any public name. The two nginx arms
forward TCP; socat bridges to vsock; TLS ends in the enclave.

### The api arm (`:8445`, PROXY protocol)

`api.ppq.ai` needs the client's address (horse-power rate-limits, geo-blocks
and logs by it), and nothing on the path can put it in an HTTP header because
nothing on the path sees HTTP. So the api path is a second port end to end:
its own NLB with client-IP preservation **on** → nginx `:8445` with
`proxy_protocol on` → socat on the unix socket `/run/ppq/pp.sock` → vsock
`:8445` → `proxyListener.mjs`, which reads exactly the header's bytes and hands
the connection, ClientHello still buffered, to the same TLS server that serves
`:8443`.

nginx writes the v1 text line, and that is the only header the enclave
receives on this path. The api NLB preserves client IPs at the TCP level and
does **not** have `proxy_protocol_v2` enabled on its target group, because the
nginx arm does not parse an inbound header and would forward it as a second
one. The enclave also parses v2, for a future no-nginx variant.

**Trust.** A PROXY header is an unauthenticated claim. The unix socket that
feeds the forwarder is owned `root:nginx`, mode 660, in a 750 directory, so
among the box's *legitimate* services only root and nginx's workers write to
it (a loopback TCP port would be open to every local user). That is where the
guarantee stops: the forwarder's own hop is a plain `VSOCK-CONNECT` to the
enclave's `:8445`, vsock carries no peer identity below the CID that every
parent process shares, and AF_VSOCK has no per-process filter, so **any local
process on the parent can reach that port and assert an address**
(GHSA-rf8h-3wff-jgrg). The address is therefore vouched for by the parent
host as a whole, not by nginx in particular; the README says exactly that
("asserted by the host ... its integrity rests on the host"), and the threat
model already grants the parent every client IP. Accepted as operator-level:
a principal who can run code on a parent instance can already see every
address, drop traffic, or connect to the plain `:8443` tunnel where no address
is carried at all (horse-power then falls back to the fleet's egress IP).
Forging a header adds the power to name a *specific* address in everything
horse-power derives from the client IP: the rate-limit key, the geo-block
lookup and the log attribution. Of those, only the specific address is new;
evading the geo-block is already possible through the plain tunnel, which
yields a US egress address without forging anything. There is no cheap closure: nginx's stream
module emits PROXY v1 only (no TLV for an HMAC), and a secret-bearing
replacement for the socat forwarder would run as root on the same host the
attacker already holds. `/health` reports `proxy_protocol: true` on an enclave
listening this way.

**Installing it.** `scripts/install-pp-arm.sh` puts the arm on a box, inside
production's existing `stream {}` block (`nginx-pp-arm-server.conf`) or as its
own block on a box that has none, such as the dev box (`nginx-pp-arm.conf`).
`--uninstall` reverses it. It is applied to the build host, so the next AMI
carries it. `scripts/pp-forwarder.sh` is the host-side socat; `run-host.sh`
starts it when `inbound_pp_socket` is set.

**Runtime switches** live in SSM `/ppq-enclave/fleet-config` and are read by
both `scripts/fleet/boot-enclave.sh` and the cutover workflow, so the fleet
and the build host cannot disagree:

| Key | Value | Effect |
|---|---|---|
| `inbound_pp_socket` | `/run/ppq/pp.sock` | `run-host.sh` starts the forwarder |
| `settle_host` | `backend.ppq.ai` | horse-power for authorize/settle; must be a name in `enclave/src/hpHosts.mjs` or the enclave refuses it |
| `passthrough_host` | `backend.ppq.ai` | arms the transparent proxy in the init blob; same allowlist |
| `transcribe_in_enclave` | `1` (unset until horse-power's metered session is deployed) | `/ws/transcribe` is served in the enclave instead of proxied; needs `passthrough_host` and the settle secret. Sessions are refused, not proxied, if horse-power does not take the metered session. `/health` reports it as `transcribe.in_enclave` |
| `acme_domain` | `enclave-direct.ppq.ai,enclave.ppq.ai,api.ppq.ai` | the names on the certificate |
| `client_keep_alive_seconds` | unset (the enclave's default, 60) | seconds an idle client connection is kept; clamped to 5..240 in the enclave. `/health` reports it as `connections.keep_alive_seconds` |

Both switches empty means the arm is installed but dark, which is how a box
behaves until a flip is being prepared.

### The 443 arm

`enclave.ppq.ai` keeps its NLB with client-IP preservation **off**, its nginx
arm with no `proxy_protocol`, and its bare ClientHello into `:8443`.
`proxy_protocol` is per nginx server block, not per SNI, which is why the api
path is a different port rather than a flag. Preservation is off because of a
documented AWS failure mode (a hairpin duplicates the 4-tuple and the
connection stalls); the write-up is in `scripts/fleet/create-nlb.sh`.

### The rollback arm (`127.0.0.1:8444`)

nginx keeps a host-terminated server with the old certbot certificate for
`enclave.ppq.ai`. One map line in `scripts/nginx-sni-split.conf` and a reload
put the public name back on it. It is the emergency exit if in-enclave TLS
ever has to be backed out; while it is in use the privacy property does not
hold, and the drift check reports it (served SPKI ≠ attested SPKI).

**Its certificate expires on 2026-10-13.** After that the exit serves an
expired certificate and is not a usable rollback. Either renew it with certbot
before then or accept that the rollback is a rebuild.

### Outbound tunnels and their worker counts

Each upstream host has one `vsock-proxy` on the box, started by
`scripts/run-host.sh` (the `PROXIES` list). A proxy's worker count is the
number of connections it forwards **at the same time**; a request past it
waits for a free worker. Request-path tunnels get `VSOCK_WORKERS` (1024),
control-plane tunnels `CONTROL_WORKERS` (64).

Every worker is a thread, and all of them count against the `TasksMax` of the
cgroup that ran the script: 18,761 on a c6i.2xlarge, 9,248 on a c6i.xlarge.
`run-host.sh` adds the list up before it touches anything and refuses to start
when the cgroup cannot hold it (#173), so running out is a failed cutover, not
a silent one. With sixteen request-path tunnels at 1024 the c6i.2xlarge budget
is nearly spent, so a new tunnel should be sized to what it will carry rather
than given 1024 by default.

**The Abliteration AI tunnel (`api.abliteration.ai`, vsock 9462) has 256
workers, not 1024.** That was chosen when the provider capped an account at 32
requests in flight, so 256 is far above what the account can use. It becomes
the limit if that cap is raised a long way. The symptoms would be
`abliteration/*` requests that are slow to start under load while the provider
itself is healthy, with no errors in the enclave: the wait is in the host
proxy, which the enclave cannot see. To raise it, change the number on the
`9462` line of `scripts/run-host.sh` and run a cutover; check the thread budget
above first, since each added worker is one more task.

**The Respan tunnel (`gateway.respan.ai`, vsock 9463) also starts at 256
workers.** Unlike Abliteration AI it can carry a large share of traffic: every
Claude request horse-power offers it first. 256 is sized for a partial
rollout. Before Respan takes most Claude traffic, compare its in-flight
requests at peak with 256 and raise the number on the `9463` line of
`scripts/run-host.sh` (the Anthropic tunnel, which carried that traffic before,
has 1024). The symptom of too few is the same: Claude requests slow to start
with a healthy provider and no enclave errors.

## Load balancers

| NLB | Target group | Port | Client IP | Health check |
|---|---|---|---|---|
| `ppq-enclave` (`enclave.ppq.ai`) | `ppq-enclave-tls` | 8443 | preservation off | TCP |
| `ppq-api` (`api.ppq.ai`) | created by `create-api-nlb.sh` | 8445 | preservation on, PROXY v2 off | HTTPS `/health` on 8445, so the whole arm is what is checked |

`scripts/fleet/create-api-nlb.sh` creates the api NLB and target group.
Attaching the group to the autoscaling group is a separate, opt-in step
(`ATTACH_ASG=1 bash scripts/fleet/create-api-nlb.sh`) that registers every
instance the ASG currently has and attaches only once all of them are healthy
on 8445, refusing otherwise. The ASG's health check is ELB, an instance is
unhealthy when **any** attached group says so, and a box whose AMI lacks the
arm fails this group's check, so attaching too early makes the ASG replace
every box about every six minutes (observed 2026-09-18). Detach before any
refresh onto an AMI without the arm.

The api NLB carries roughly 95% of new connections; `enclave.ppq.ai` the
rest.

## Autoscaling

The group is `ppq-enclave-fleet`. `scripts/fleet/configure-autoscaling.sh`
applies the policy and records why: it scales on TCP connections per healthy
box across **both** load balancers, target 400 (150 until 2026-12-31, before boxes kept idle connections for 60 s). Until 2026-09-24 it scaled on
the `enclave.ppq.ai` balancer's total alone, which was about 5% of the traffic
and, being a total, never fell as boxes were added, so the fleet could only
sit at its minimum or ratchet to its maximum.

Boxes launch only in the five zones that offer `c6i.2xlarge` (`us-east-1e`
does not). A box being removed drains for 300 s, past the pass-through's 240 s
wait, which makes each replacement in a refresh take roughly ten minutes.

The group's minimum and maximum are set in the console, not in this repo.

Still to do: scale on each box's own open-stream count (`/health` reports it
per worker, so it needs a per-box total), hold a terminating box until its
streams finish, and ship host journals to CloudWatch Logs (the host role can
already write to `/ppq-enclave/*` log groups).

## Scaling alerts

`scripts/fleet/configure-scaling-alerts.sh` creates an EventBridge rule and a
small Lambda (`scripts/fleet/scaling-alerts/index.mjs`) that posts one line to
the enclave alerts Slack channel for every scale-out, scale-in, health-check
replacement and failed launch or termination. The webhook lives in SSM under
`/ppq-ops/`, which the untrusted hosts cannot read once
`scope-host-parameter-access.sh` has confined each host role to its own path.
Instance-refresh rolls that succeed stay silent, because every release rolls
the fleet on purpose and its workflow reports it. Store the webhook, then run
`configure-scaling-alerts.sh --test` once.

## Certificates

### The enclave's certificate

One certificate, three names: `enclave-direct.ppq.ai`, `enclave.ppq.ai`,
`api.ppq.ai`. The private key was generated in an enclave and is distributed
only inside the sealed store blob. Renewal runs from CI
(`.github/workflows/enclave-renew-cert.yml`, daily at 06:40 UTC) against the
build host, which is the single renewal authority:

1. CI asks the authority enclave for a fresh key and CSR (`POST /acme/csr`).
2. CI proves control of the names to Let's Encrypt over DNS-01 with the
   GoDaddy token (`scripts/renew-cert-dns01.mjs`, `scripts/lib/dns01.mjs`).
3. CI hands the issued chain back (`POST /acme/install`); the enclave verifies
   it against the pinned ISRG roots (`enclave/src/trustRoots.mjs`) before
   installing it and re-sealing the store.
4. The fleet is rolled so every box boots from the new blob.

The two ACME endpoints answer 404 unless `ACME_RENEWAL_MODE` is `dns01-ci`,
the box is the authority, and the CI token matches.

### The Azure standby's certificate

When `api.ppq.ai` terminates on the enclave, the App Service `ppq-backend-us`
stays behind it as the hot standby for the name, and its App Service managed
certificate stops renewing, since Azure re-validates the hostname through the
CNAME that now points elsewhere. The enclave's certificate cannot be handed
over (its key never leaves the enclave, and Azure must hold the key to
terminate TLS). So `.github/workflows/azure-api-cert.yml`
(`scripts/renew-azure-cert-dns01.mjs`) orders a Let's Encrypt certificate for
`api.ppq.ai` alone, with its own key generated on the runner and discarded
after the run, proves the name over the same DNS-01 flow, verifies the chain
against the same pinned roots, and uploads it as a PFX bound to the app's
hostname over OIDC (`Website Contributor` on the one resource group, no stored
Azure credential). Without the three `AZURE_*` secrets a production run is
skipped with a notice rather than failing.

The two renewal jobs share one concurrency group (`acme-dns01-godaddy`), so
they never touch `_acme-challenge` records at once. The drift check reads the
certificate the standby serves (SNI `api.ppq.ai`, by the app's own hostname,
independent of where the public name points) and treats fewer than 20 days
remaining as drift.

## Releasing an image

Every change under the measured paths (the `paths:` filter of
`enclave-build.yml`, mirrored by `MEASURED` in `scripts/check-drift.py`) is a
new measurement. Releasing one is a single run:

1. Merge the code. Its pull request carries a note in `release-notes/pending/`
   ([format](release-notes/README.md)), written by the agent that made the
   change: the Claude Code hook in `.claude/settings.json` blocks its
   `git push` until it does, and the `release-note` check fails a pull
   request without one. The build runs on the merge.
2. Optionally, Actions → **Enclave release** → Run workflow, on `main`, with
   `dry_run` ticked. It changes nothing; its summary is the preview of the
   entry the release will write (notes marked `privacy: changes`, and pull
   requests whose note is missing or invalid, are flagged).
3. Actions → **Enclave release** → Run workflow, on `main`, without
   `dry_run`. That is the release: there is no approval step. Anyone with
   write access to the repository can start one; GitHub lets no one else
   start or re-run a workflow.

Everything after the start is automatic: plan, pre-accept, the wait for
clients, cutover, fleet refresh and publish, about forty minutes. The
`production-enclave` environment has no required reviewer, only its branch
policy (`main`), which keeps a run from another branch away from its
secrets. The sequence is in the README's
[Rotation](README.md#rotation-how-a-new-image-reaches-production) table; the
operational notes are:

- The release **refuses to start** while the newest enclave change is still
  building or its build failed: the build host holds one image, the latest,
  and releasing an older one would leave merged code out.
- It swaps to a copy of the build it measured itself
  (`/var/lib/ppq-enclave/eif/<pcr0>.eif`, `scripts/host-eif.sh`), so a merge
  that rebuilds during a release cannot change what is swapped or baked.
- It swaps only once `ppq.ai/api/enclave-pin` answers `origin: published`
  with the new measurement in `accepted` several times in a row, at least six
  minutes after the pre-accept reached main, and gives up after twenty
  minutes. A stale or `env` answer never counts.
- If it fails or is cancelled **before the swap**, it withdraws its own
  pre-accept (the commit's `Enclave-Release-Run:` trailer), unless the host
  is already running it or cannot be read; the summary says which.
- If it stops **after the swap** (smoke test, re-pin), open that same run and
  use **Re-run failed jobs**, after fixing the cause. The re-run keeps the
  run's plan, so it finishes the measurement it swapped to, and every step is
  safe to repeat: the staged copy is reused, an already-listed measurement is
  not pre-accepted twice, the release identity replaces its earlier upload.
  Do **not** start a new release instead: it picks the newest build, which
  may be a later merge, and refuses to pre-accept that while this
  measurement is still pending.
- A green release run has dispatched the fleet refresh; if the dispatch
  fails the run fails and its summary says how to finish: run **Enclave fleet
  refresh** on `main` with `cutover_run` set to that run's id. That is only
  for a cutover that succeeded (it recorded the release identity); a cutover
  that failed after the swap is finished by re-running it, as above. The refresh
  publishes what that run recorded (its `release-identity` artifact) and
  fails, rather than passing quietly, when a pending measurement cannot be
  published (no fleet rolled, no matching release run). By hand with
  `cutover_run` empty it finds the release run that recorded the running
  measurement.
- **One pending measurement at a time.** The release refuses to pre-accept
  while another measurement is pending, so it never stacks; the rest of this
  note is why, and what a hand edit must respect. The record may hold `current` plus
  one other entry, never more, and `accepted_pcr0` must list `current`.
  Deployed web clients (PPQdotAI `utils/app/enclavePin.ts`) read only the
  first two `accepted_pcr0` entries (`MAX_ACCEPTED_PINS = 2`) and, if
  `current` is not among them, refuse the whole record as self-inconsistent.
  The list is newest first with `current` last, so a second pre-accept merged
  before the first is published, `[new2, new1, current]`, is read as
  `[new2, new1]` and refused. `/api/enclave-pin` goes through the same
  function and is refused too, which leaves each tab with the single
  measurement inlined at its build: no rollover overlap, and `pin_mismatch`
  for every tab whose build-time pin is not what the fleet runs, whichever
  build that is. This happened on 2026-11-23/24 (up to five entries),
  2026-11-26 and 2026-11-30. The verifier (`utils/crypto/nitroVerify.mjs`,
  `MAX_ACCEPTED_PCR0 = 2`) cuts the list to two again.
  PayPerQ/PPQdotAI#3321 raises the web client's bound to 8 and stops the
  refusal, but the limit stays: tabs loaded before that fix keep the old
  behaviour until they reload, and the npm proxy (`current.pcr0` only) and
  the reference clients under `client/` pin one measurement and never honour
  a wider list.
  Instead of stacking, either
  - **publish first**: finish the rotation in flight (run the release or the
    fleet refresh again so it publishes), then release the next one; or
  - **swap the pending entry** (a hand edit): if the pending build has NOT
    been cut over to, replace it in the same PR so the list is
    `[incoming, current]` (as #541 did). Never swap out an entry the fleet is
    running.

  Hand edits of the record are for emergencies only: the `release-note`
  check refuses a pull request that edits `attestation/published-pcr.json`
  unless it carries the `manual-record-edit` label. Check before opening it:
  `python3 scripts/check-drift.py --record-only`
  (reads the file only, no AWS). The `Published record check` workflow runs
  the same on every pull request that touches the record and fails a stacked
  one. For a deliberate exception pass `--allow-stacked` locally and put the
  `allow-stacked-accept-list` label on the pull request; both turn the
  refusal into a warning. The override does not quiet the six-hourly drift
  check, which reports any stacked record as drift whatever the fleet is
  running, and it does not cover a record whose `accepted_pcr0` omits
  `current`.
- After the swap it delivers Bedrock credentials, verifies the measurement,
  prunes the KMS allow-list to {running, previous}, and smoke-tests before
  dispatching the fleet refresh.
- The fleet refresh refuses to bake an AMI if the EIF on disk differs from the
  running enclave (after restoring it from the release's staged copy if a
  build replaced it), or if the host does not run the release's measurement,
  and discards the AMI if the EIF or the running enclave changed while it was
  taken. It rolls the group with `MaxHealthyPercentage` 150.
- The publish runs right after the fleet has rolled, because the npm proxy
  pins `current.pcr0` only: between cutover and publish its Nitro path for
  non-private models fails closed.
- Rotating `PCR0` invalidates every open browser tab's pin until it reloads;
  the web app accepts the previous measurement during a rollover, so keep the
  outgoing entry in `accepted_pcr0` until the fleet has rolled, then prune it.

## Bedrock credentials

Short-lived STS credentials for the Bedrock direct path are delivered by the
host over the persistent vsock `:7001` channel (`scripts/send-creds.sh`), on a
systemd timer every **20 minutes** (`scripts/systemd/ppq-bedrock-creds.timer`).
They are KMS-enveloped under the attestation-gated CMK when possible and
plaintext otherwise; an expiration is required either way. The cluster primary
relays each blob and every worker decrypts and applies it itself.

## The dev enclave

A second Nitro host with its own hostname (`enclave-dev.ppq.ai`) and no access
to any production secret, for changes to `boot.sh` and the handshake path that
unit tests cannot exercise. See [DEV-ENCLAVE.md](DEV-ENCLAVE.md). Stop it when
you are done; it bills by the hour.
