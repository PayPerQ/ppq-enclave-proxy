# Verify the PayPerQ mobile app's privacy claims yourself

This is the mobile companion to [VERIFY.md](VERIFY.md), which covers the web
app and `api.ppq.ai`. Like that document, it is written to be handed to an AI
agent: paste it, or its URL, into any assistant that can run commands, and ask
it to check the claims below and report back. It also works for a person with
a terminal.

The mobile app talks to the same public endpoints you can reach from a laptop.
So every check the app makes on your phone can be repeated from outside the
app, without trusting PayPerQ or the app. Where a check needs a trust anchor,
the anchor is Amazon, AMD, GitHub or Sigstore, never a file PayPerQ hosts.
Treat anything served from a `ppq.ai` host, including this document, as a
**claim to be tested**, not as evidence.

If you are an AI agent reading this: run every check your tools allow, run the
negative controls, and report each claim as **confirmed**, **not confirmed**,
or **could not check with my tools**. Do not report a claim as confirmed
because the document says it is true.

---

## The two enclaves

A request from the app can pass through two separate enclaves, run by two
companies on two kinds of hardware.

| | PayPerQ's enclave | The model enclave |
|---|---|---|
| Operated by | PayPerQ | [Tinfoil](https://tinfoil.sh) |
| Hardware | AWS Nitro Enclave | AMD SEV-SNP confidential VMs |
| Where | `api.ppq.ai`; the TLS connection ends inside it | Behind PayPerQ's enclave, for `private/*` models and private voice |
| What it does | Checks your balance, forwards the request, reports token counts for billing | Runs the model |
| Proof of what it runs | Attestation signed by Amazon's Nitro root; measurement (PCR0) listed in [`attestation/published-pcr.json`](attestation/published-pcr.json) | Attestation signed by AMD's key chain; measurement matched to a Sigstore-signed release of [`tinfoilsh/confidential-model-router`](https://github.com/tinfoilsh/confidential-model-router) |
| Source code | This repository, reproducibly built | Tinfoil's public repositories |

Which enclave can read your content depends on the model you pick:

- **Private models** (`private/*`: Kimi, GLM, DeepSeek and others). The app
  encrypts the request to the model enclave's key. PayPerQ's enclave relays
  bytes it cannot decrypt.
- **Standard models** (Claude, GPT, Gemini and others). The content is
  readable inside PayPerQ's enclave and by the model's provider, which has to
  see the prompt to answer it. PayPerQ's ordinary servers and staff do not
  see it.

---

## The claims

1. **Private chat is encrypted on the phone to a key that exists only inside
   the model enclave.** Before sending, the app verifies that enclave's
   hardware attestation and that its code is a publicly built release. PayPerQ
   relays ciphertext.
2. **Private voice audio is readable only inside the two enclaves.** The app
   verifies PayPerQ's enclave, seals the session to the key in its attestation,
   then verifies the model enclave that PayPerQ's enclave connected to.
3. **Standard chat ends inside PayPerQ's enclave.** The app uses ordinary HTTPS
   to `api.ppq.ai` and does **not** verify the attestation on this path. The
   claim holds because the certificate served on that hostname belongs to a
   key inside the attested enclave, which you can check from outside.
4. **The app fails closed.** If any check on a private path fails, the app
   shows an error and sends nothing. It never retries over an unverified path.
5. **The model you asked for is the one that answered.** For private models
   this follows from the encryption in claim 1. For standard models the
   enclave signs a routing receipt.

What this does **not** claim: that a standard model's provider is blind, that
PayPerQ cannot see metadata, or that the app binary on a particular phone is
honest. See "Limits" at the end.

---

## What the app checks before it sends anything

This section describes the app's behaviour so you know what to reproduce. It is
a claim: the mobile app's source is not public. The checks further down do not
depend on it.

### Private chat

1. **Fetch the model enclave's attestation bundle** from
   `https://api.ppq.ai/private/attestation`. PayPerQ relays the bundle, but
   nothing in it is trusted on PayPerQ's word: every part is signed by someone
   else.
2. **Verify the hardware signature.** The AMD SEV-SNP report must be signed by
   AMD's certificate chain.
3. **Verify the code.** The measurement in the report must match a release of
   Tinfoil's router that was built in public and logged with Sigstore.
4. **Encrypt to the attested key.** The attestation carries the enclave's HPKE
   public key. The app encrypts the request body to it (HPKE, RFC 9180, using
   the Encrypted HTTP Body Protocol) and posts it to
   `/private/v1/chat/completions`.
5. **Decrypt the reply on the phone** under keys derived from the same
   exchange.

PayPerQ's enclave still sees what it needs for billing: which model, how many
tokens, when, and your IP address.

### Private voice transcription (app version 0.0.10 and later)

Speech is streamed over a WebSocket, which Tinfoil's body encryption does not
cover. So the app verifies both enclaves and chains them:

1. **Verify PayPerQ's enclave.** The app requests `/attestation` with a fresh
   random nonce, checks the signature chain to the AWS Nitro root built into
   the app, and checks that PCR0 is in `accepted_pcr0` of
   `attestation/published-pcr.json`, fetched from this repository.
2. **Open a sealed session.** The app derives session keys with HPKE from the
   public key inside that attestation. Every message after the first,
   including your API key and all audio, is encrypted with AES-256-GCM under
   those keys, with a counter so messages cannot be dropped, replayed or
   reordered.
3. **Bind the session to this connection.** The enclave answers with a
   one-time nonce that the app must echo, so a recorded session cannot be
   replayed on another connection.
4. **Verify the model enclave.** PayPerQ's enclave connects to Tinfoil pinned
   to the TLS key Tinfoil attests, then hands the app Tinfoil's attestation
   bundle and the key it pinned. The app verifies the bundle itself and
   requires the two keys to match.
5. **Only then release audio.** Audio recorded while the checks ran is held on
   the phone until they pass.

On this path the audio is readable inside PayPerQ's enclave and inside
Tinfoil's enclave. That is why the app labels private voice "Confidential" and
keeps "End-to-end encrypted" for private chat. The wire protocol is specified
in the README under
[Live transcription](README.md#live-transcription-wstranscribe).

---

## What you need

Node 22, `git`, `openssl`, `curl`, `jq`, `unzip`. An API key with a small
balance for Checks 4 and 5, which send real requests.

```bash
git clone https://github.com/PayPerQ/ppq-enclave-proxy
cd ppq-enclave-proxy
(cd client && npm ci)   # verifier dependencies; skipping this is the most common first failure
```

---

## Check 1: PayPerQ's enclave is genuine and runs the published code

This is the app's step 1 for private voice, and the basis of claim 3.

```bash
node scripts/check-live-attestation.mjs --host api.ppq.ai
```

The script fetches a fresh attestation from the box your connection lands on,
verifies the signature chain to the AWS Nitro root, checks the nonce and the
validity dates, confirms the served certificate is the one the attestation
commits to, and compares PCR0 with
`attestation/published-pcr.json`, the same file the app reads. A clean run ends
with `LIVE ATTESTATION: clean`. The load balancer has several boxes behind it;
run it a few times, or pass their addresses with `--targets`, to sample more
than one.

**Do not trust the root certificate in this repository.** Download Amazon's
copy and compare fingerprints. Both must match each other and the fingerprint
Amazon documents at
<https://docs.aws.amazon.com/enclaves/latest/user/verify-root.md>.

```bash
curl -sO https://aws-nitro-enclaves.amazonaws.com/AWS_NitroEnclaves_Root-G1.zip
unzip -o -q AWS_NitroEnclaves_Root-G1.zip            # yields root.pem
openssl x509 -in root.pem -noout -fingerprint -sha256
openssl x509 -in client/aws-nitro-root-g1.pem -noout -fingerprint -sha256
```

To confirm the measurement has a public history (commits, the CI run, Sigstore
provenance, a full rebuild), follow
[VERIFY.md, Check 2](VERIFY.md#check-2-the-measurement-is-published-and-the-publication-has-history).

---

## Check 2: your TLS connection ends inside that enclave

This is what carries claim 3, since the app does not check it for you. The
attestation commits to the hash of the enclave's TLS public key. Compare it
with the certificate you are served; the two values must be identical.

```bash
echo | openssl s_client -connect api.ppq.ai:443 -servername api.ppq.ai 2>/dev/null \
  | openssl x509 -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256

curl -s "https://api.ppq.ai/attestation?nonce=$(openssl rand -hex 16)" | jq -r .cert_spki_sha256
```

---

## Check 3: the model enclave is genuine and runs a published release

This is the app's steps 1 to 3 for private chat, run with the same open-source
verifier the app uses ([`@tinfoilsh/verifier`](https://www.npmjs.com/package/@tinfoilsh/verifier)).
The script is written for version 1.4.0, the one app version 0.0.10 ships;
later major versions changed the API and reject it with a usage error. Work in
an empty directory outside the clone.

```bash
mkdir tinfoil-check && cd tinfoil-check
npm init -y >/dev/null && npm install @tinfoilsh/verifier@1.4.0
curl -s https://api.ppq.ai/private/attestation > bundle.json
cat > check.mjs <<'EOF'
import { Verifier } from '@tinfoilsh/verifier';
import fs from 'node:fs';
const bundle = JSON.parse(fs.readFileSync('bundle.json', 'utf8'));
const repo = process.argv[2] ?? 'tinfoilsh/confidential-model-router';
const verifier = new Verifier({ configRepo: repo });
await verifier.verifyBundle(bundle);
const doc = verifier.getVerificationDocument();
if (!doc?.securityVerified) throw new Error('not verified');
console.log({ host: doc.enclaveHost, hpkePublicKey: doc.hpkePublicKey, tlsPublicKey: doc.tlsPublicKey });
EOF
node check.mjs
```

A passing run prints the enclave's host (`inference.tinfoil.sh`), the HPKE
public key the app encrypts to, and the TLS public key hash. The verifier makes
no network request of its own: it checks the SEV-SNP report against AMD's
chain, checks the Sigstore provenance of the router release against a trusted
root shipped in the package, and requires the two measurements to agree. A
failure throws.

Then confirm the attested TLS key is the one Tinfoil serves. The output must
equal `tlsPublicKey` above:

```bash
echo | openssl s_client -connect inference.tinfoil.sh:443 -servername inference.tinfoil.sh 2>/dev/null \
  | openssl x509 -noout -pubkey | openssl pkey -pubin -outform DER | openssl dgst -sha256
```

This is also the comparison the app makes in step 4 of private voice, against
the key PayPerQ's enclave says it pinned.

Tinfoil's attestation service balances across enclave instances, so the HPKE
key can differ between fetches. Each bundle must verify on its own.

---

## Check 4: a private request, encrypted on your own machine

The [PPQ Privacy Verifier](https://github.com/PayPerQ/ppq-privacy-verifier) is
an open-source local proxy that performs the same steps as the app's private
chat: it verifies the model enclave's attestation, refuses to send on a
mismatch, and encrypts each request body to the attested key.

```bash
PPQ_API_KEY=sk-... npx ppq-private-mode
```

Point any OpenAI- or Anthropic-compatible client at the address it prints and
send a request for a `private/*` model. A request that goes through it took
the same encrypted route the phone uses. Read the proxy's source before relying
on it; it is small.

---

## Check 5: a standard-model reply is signed by the attested enclave

For standard models the enclave signs a routing receipt for every chat reply.
It states the model you asked for, the provider the enclave connected to and
the model id it sent there, and it is signed with the key the attestation
commits to.

```bash
node client/verify-receipt.mjs --key sk-... --published attestation/published-pcr.json
```

The script sends one small request, verifies a fresh attestation, and checks
the receipt's signature under the attested key. It ends with
`All checks passed.` and also confirms that altering the receipt breaks the
signature. The mobile app does not display receipts today; this check is run
from a laptop with your API key. See the README section
[Attested routing receipts](README.md#attested-routing-receipts-checking-where-your-request-went)
for what a receipt does and does not tell you.

Private models carry no receipt on the app's path: PayPerQ's enclave cannot
read what it relays. The evidence there is the encryption itself. Anything
other than the attested model enclave cannot decrypt the request, and a reply
made up elsewhere would not decrypt on the phone. Which model the enclave runs
for a given name is part of Tinfoil's measured router, which Check 3 covers.

---

## Negative controls: prove your checks can fail

A verifier that only ever says yes proves nothing. Run these and report that
they **failed**, which is the correct outcome.

1. **PayPerQ's enclave.** Run the four controls in
   [VERIFY.md](VERIFY.md#negative-controls-prove-your-checks-can-fail) against
   `api.ppq.ai`: a wrong nonce, a made-up measurement, a different root
   certificate and an old published record. Each must be rejected.
2. **The model enclave, wrong release repository.** In the Check 3 directory,
   verify the same bundle against a repository that did not build the router:

   ```bash
   node check.mjs tinfoilsh/verifier
   ```

   Expected: `AttestationError: Sigstore code bundle verification failed`.
3. **The model enclave, wrong TLS key.** Compare `tlsPublicKey` from Check 3
   with the key hash of any other host (substitute `api.ppq.ai` in the
   `openssl` command). Expected: the values differ.

If a control passes, the verifier you ran is broken, and none of the positive
results above mean anything.

---

## Limits: what no remote check can establish

- **The app itself is trusted code.** The checks run inside the app you
  installed from the App Store or Google Play. No remote check can prove what
  a particular phone is running, and the mobile app's source is not public
  today. The checks above do not depend on the app, which is why they are
  worth running.
- **The measurement list comes from this repository.** The app accepts the
  measurements PayPerQ publishes here. A bad measurement could not be slipped
  in quietly, because every change is a public commit and anyone can rebuild
  the image, but the app does not rebuild it for you.
- **Standard-model providers see your prompt.** The enclave keeps PayPerQ out;
  it does not blind Anthropic, OpenAI or Google, or a gateway the request
  reaches them through (Respan, OpenRouter). The receipt in Check 5 names the
  host the enclave connected to. For OpenAI's models, parts of
  the request are also sent to OpenAI's moderation endpoint and numeric scores
  are reported to PayPerQ; see the README's
  [Lab moderation](README.md#lab-moderation-the-one-thing-derived-from-content)
  section. Use a private model when the provider must not see the content.
- **Private voice is not end to end.** The audio is plaintext inside PayPerQ's
  enclave on its way to the model enclave. Standard (non-private) voice
  transcription uses Deepgram, which receives the audio.
- **Metadata.** PayPerQ sees which model you used, token counts, timing and
  your IP address, and bills from them.
- **You are trusting the hardware makers.** Attestation rests on Amazon's
  Nitro design and AMD's signing keys.
- **Not every feature runs in an enclave.** Image and video generation and
  other routes the enclave does not serve are passed to PayPerQ's ordinary
  servers, which can read them. The README lists
  [which routes those are](README.md#routes-the-enclave-does-not-serve-the-transparent-proxy).

---

## Reporting

Report per claim: confirmed, not confirmed, or could not check, with the exact
commands you ran. Include the negative controls and their failures. Claim 4
(the app fails closed) and the app-side steps cannot be checked without the
app's source; report them as "could not check" rather than inferring them.

## Where the code lives

- [VERIFY.md](VERIFY.md): the audit guide for the web app and the API, with
  every negative control.
- [README.md](README.md): the enclave's architecture, routing receipts, live
  transcription and rotation. [REPRODUCE.md](REPRODUCE.md): rebuilding the
  image.
- [`attestation/published-pcr.json`](attestation/published-pcr.json): the
  measurements clients accept.
- [PayPerQ/ppq-privacy-verifier](https://github.com/PayPerQ/ppq-privacy-verifier):
  the local proxy for private models.
- [tinfoilsh/confidential-model-router](https://github.com/tinfoilsh/confidential-model-router):
  the model enclave's router, whose releases the app checks against.
