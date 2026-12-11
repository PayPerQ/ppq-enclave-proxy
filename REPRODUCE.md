# Reproducing the enclave build (verify it yourself)

The privacy guarantee only holds if you can independently confirm that the
running enclave is built from *this* public source and nothing else. This build
is **bit-for-bit reproducible**: rebuild it yourself and you get the exact same
`PCR0` fingerprint that clients pin and that the live enclave attests to. If they
match, the enclave is provably this code — you don't have to trust PayPerQ.

## What's pinned (why it's reproducible)

Every build input is fixed, so the output can't drift over time or across
machines:

- **Base images** — `node`, `golang`, and the Amazon Linux 2 base used by the
  `kmstool_enclave_cli` stage are all pinned by `@sha256` digest (not tags).
  Caveat: two inputs in that stage are not snapshot-pinned the way the runtime
  stage's apt is: its `yum` toolchain packages and the rustup installer script.
  They are the inputs that could drift, so always confirm two clean builds
  agree on `PCR0` before publishing.
- **Go deps** — committed `enclave/attest/go.mod` + `go.sum`, built
  `-mod=readonly` (no network resolution).
- **apt packages** — pinned to a fixed Debian snapshot (`snapshot.debian.org`),
  so `socat/openssl/jq/iproute2/ca-certificates` resolve to identical versions.
- **Node deps** — committed `package-lock.json` (`npm ci`).
- **Determinism pass** — `scripts/build-enclave.sh` strips build-time junk
  (npm/V8 caches, apt/dpkg logs) and flattens the image into a single layer with
  sorted entries, fixed mtimes (`SOURCE_DATE_EPOCH`), and fixed ownership.

**What is measured.** Every path that feeds the image, and so moves `PCR0`:
`enclave/src/`, `enclave/boot.sh`, `enclave/Dockerfile`, `enclave/.dockerignore`,
`enclave/package.json`, `enclave/package-lock.json`, `enclave/attest/`,
`enclave/kmstool/` and `scripts/build-enclave.sh`. The same list is the build
workflow's `paths:` trigger and the `MEASURED` tuple in `scripts/check-drift.py`;
the drift check asserts on every run that the tuple covers every `COPY` source in
the Dockerfile and every trigger path, so the three cannot quietly disagree
(they did until 2026-10: the tuple lacked `attest/`, `kmstool/` and
`build-enclave.sh`, found by an external report).

## How to reproduce

On any Nitro-enabled EC2 instance (`c6i.xlarge` or similar) with Docker +
`nitro-cli` installed:

```bash
git clone https://github.com/PayPerQ/ppq-enclave-proxy
cd ppq-enclave-proxy
git checkout <the-release-tag-or-commit>     # the exact source you're verifying
bash scripts/check-build-context.sh          # a fresh clone passes; see below
bash scripts/build-enclave.sh
cat build/PCR.json   # {node_base, go_base, al2_base, debian_snapshot, PCR0, PCR1, PCR2}
```

## What enters the image, and the clean-tree rule

The Docker build context is `enclave/`, and the Dockerfile `COPY`s exactly
these paths from it: `attest/`, `kmstool/` (one Cargo lockfile), `src/`,
`boot.sh`, `package.json`, `package-lock.json`. `enclave/.dockerignore` is a
whitelist of the same paths, so nothing else in that directory (`test/`,
`node_modules/`, logs) can reach the build at all.

What a `.dockerignore` cannot do is tell a stray file *inside* `src/` or
`attest/` from a committed one, and `git reset --hard` leaves untracked files
alone. So `scripts/check-build-context.sh` refuses to build when any of those
paths holds modified, untracked or ignored files, and `build-enclave.sh` runs
it first. CI runs the same script with `--clean` on the build box right after
pinning the checkout to the commit, and the job fails if the context is still
not identical to the commit. A measurement is therefore always a function of
the published commit alone — on our box and on yours. (`ALLOW_DIRTY_BUILD_CONTEXT=1`
skips the check for local experiments; never publish a PCR0 produced that way.)

Compare the printed `PCR0` against:
- `current.pcr0` in [`attestation/published-pcr.json`](attestation/published-pcr.json),
  the trust anchor every client reads (the web app's `NEXT_PUBLIC_ENCLAVE_PCR0`
  is only a fallback behind it; history is in
  [`attestation/PUBLISHED_PCR.md`](attestation/PUBLISHED_PCR.md)), and
- the live enclave's attestation:
  ```bash
  curl -s "https://enclave.ppq.ai/attestation?nonce=$(openssl rand -hex 16)" | jq -r .attestation_document_b64 \
    | base64 -d > att.bin   # then verify PCR0 with client/verify.mjs or client/browser-verify.mjs
  ```

Both must equal your rebuilt `PCR0`. They will, because the build is
deterministic — I verified two independent clean builds on the same machine
produce identical `PCR0`, and the inputs are pinned so a third-party build
matches too.

## Bumping inputs on purpose

When you *intend* to move to newer packages, bump `DEBIAN_SNAPSHOT` in the
Dockerfile and/or the base-image digests, rebuild, and re-publish the new `PCR0`
(the Enclave release workflow pre-accepts and publishes it in
`attestation/published-pcr.json`, grants it in the KMS key policy, and writes
the history in `attestation/PUBLISHED_PCR.md` from the release notes). Any input change is a deliberate, visible `PCR0` change — never a
silent one.

## Caveat / remaining verification

I verified reproducibility with two independent clean builds **on the same host**
(same `nitro-cli` version). A fully independent audit should also confirm the
same `PCR0` on a **different machine** and, ideally, review the trusted core
(`enclave/src/*.mjs`, `boot.sh`, `attest/`) to confirm it doesn't log or exfiltrate
queries — that source review is what the open + reproducible build *enables*, and
it hasn't been done by a third party yet.
