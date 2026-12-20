// Module resolve hook: `@tinfoilsh/verifier` -> fakeTinfoilVerifier.mjs,
// `tinfoil-verifier-v2` -> fakeTinfoilVerifierV3.mjs.
const FAKE = new URL('./fakeTinfoilVerifier.mjs', import.meta.url).href;
const FAKE_V3 = new URL('./fakeTinfoilVerifierV3.mjs', import.meta.url).href;

export async function resolve(specifier, context, next) {
  if (specifier === '@tinfoilsh/verifier') return { url: FAKE, shortCircuit: true };
  if (specifier === 'tinfoil-verifier-v2') return { url: FAKE_V3, shortCircuit: true };
  return next(specifier, context);
}
