# Working in this repository

This repository is the source of a public, reproducibly built enclave image.
Anything that ends up in the image changes its measurement (PCR0), which
clients pin. Those paths are the `paths:` list in
`.github/workflows/enclave-build.yml`: mainly `enclave/src/`,
`enclave/boot.sh`, `enclave/Dockerfile`, `enclave/package*.json`,
`enclave/attest/`, `enclave/kmstool/` and `scripts/build-enclave.sh`.

## Release notes (required for enclave code)

If your change touches any of those paths, add a release note in the same pull
request:

1. `node scripts/release-note.mjs new <short-name>`
2. Replace the TODO lines in `release-notes/pending/<short-name>.md`. Format,
   style and real examples: `release-notes/README.md`.
3. `node scripts/release-note.mjs check` must print `ok`.

If your change alters something an existing note in `release-notes/pending/`
already describes (merged, not released yet), edit that note instead of adding
a second one. Pull requests that change no enclave code need no note.

This is enforced: in Claude Code, a hook (`.claude/settings.json`) runs the
check before every `git push` and blocks the push until the note is there,
and the `release-note` check fails a pull request without one. Both print
what to fix. Write the note, commit it with the change; do not work around
either.

## Never do these

- Do not edit `attestation/published-pcr.json` or add entries to
  `attestation/PUBLISHED_PCR.md`, and do not open "pre-accept" or "publish"
  pull requests, even though the git history is full of them. The
  **Enclave release** workflow does all of that now (see `OPERATIONS.md`,
  "Releasing an image").
- Do not run or dispatch the Enclave release, cutover or fleet refresh
  workflows. A maintainer starts and approves releases.

## Before opening a pull request

- Pull requests target `main`. Rebase on `origin/main` first; it moves often.
- Run the tests you touched:
  - `node --test 'test/**/*.test.mjs'` from `enclave/` (`cluster-smoke.test.mjs`
    may fail locally even on an unchanged `main`)
  - `node --test scripts/release-note.test.mjs scripts/release-run.test.mjs`
  - `python3 -m unittest scripts/test_check_drift.py`
- This repository is public. Never commit secrets, keys, credit ids or user
  data.
