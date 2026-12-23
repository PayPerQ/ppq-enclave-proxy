// Stands in for `tinfoil-verifier-v2` (@tinfoilsh/verifier 2.x) inside the
// server child process of the PII integration tests (loaded through
// fakeVerifierRegister.mjs; never part of src/ or the enclave image). A fake
// document is JSON: { nonce, repo, digest, measurement, hpkePublicKey,
// tlsPublicKeyFingerprint? }. It
// keeps the three rules the tests exercise: the document answers the caller's
// nonce, its provenance is for the pinned repo, and the release's measurement
// (`digest`) equals the enclave's.
export const KEY_X25519_HPKE_V1_FORMAT = 'https://tinfoil.sh/key/x25519-hpke/v1';
export const NONCE_SIZE = 32;

export class Verifier {
  static async create() {
    return new Verifier();
  }

  async verifyV3(document, nonce, pin) {
    const doc = JSON.parse(Buffer.from(document).toString('utf8'));
    if (doc.nonce !== Buffer.from(nonce).toString('hex')) throw new Error('document answers another nonce');
    if (doc.repo !== pin?.repo) throw new Error('provenance is for another repo');
    if (doc.measurement !== doc.digest) throw new Error('measurement mismatch');
    return {
      verifiedFacts: {
        hpkePublicKey: doc.hpkePublicKey,
        hpkePublicKeyFormat: doc.hpkePublicKeyFormat ?? KEY_X25519_HPKE_V1_FORMAT,
        ...(doc.tlsPublicKeyFingerprint ? { tlsPublicKeyFP: doc.tlsPublicKeyFingerprint } : {}),
      },
      toJSON: () => ({ verified_facts: { enclave_measurement: { platform: 'sev-snp', launch: doc.measurement } } }),
    };
  }
}
