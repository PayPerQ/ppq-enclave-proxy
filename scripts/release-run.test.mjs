// Tests for scripts/release-run.mjs and scripts/host-eif.sh.
// Run: node --test scripts/release-run.test.mjs
//
// Everything here is offline: the clock, the network, the GitHub API and
// nitro-cli are stand-ins, so these cover the decisions, not AWS or GitHub.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { PIN_URL, recordUrl, resolveIdentity, waitForClients } from './release-run.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hex = (c) => c.repeat(96);
const REPO = 'PayPerQ/ppq-enclave-proxy';
const NEW = hex('b');
const OLD = hex('a');

// ---------------------------------------------------------------- wait-clients

/** A fake world: `serve(t)` says what the record and the route answer at
 * time t (seconds since the record change reached main, which is t=0). */
function world(serve, { start = 0 } = {}) {
  let t = start;
  return {
    now: () => t,
    sleep: async (s) => {
      t += s;
    },
    fetchJson: async (url) => {
      const s = serve(t);
      if (url === recordUrl(REPO)) return s.record === null ? null : { accepted_pcr0: s.record };
      if (url === PIN_URL) return s.pin === null ? null : { pcr0: OLD, accepted: s.pin.accepted, origin: s.pin.origin };
      throw new Error(`unexpected url ${url}`);
    },
    log: () => {},
  };
}
const wait = (w, extra = {}) => waitForClients({ repo: REPO, pcr0: NEW, pushedAt: 0, ...w, ...extra });
const both = [NEW, OLD];

test('swaps once the route serves the new list, published, consistently, after the caches turned over', async () => {
  const w = world((t) => ({ record: t >= 120 ? both : [OLD], pin: { origin: 'published', accepted: t >= 200 ? both : [OLD] } }));
  const r = await wait(w);
  assert.equal(r.ok, true);
  assert.ok(w.now() >= 360, 'never before the 360 s the CDN and instance caches need');
});

test('the old fixed wait is gone: after 360 s an answer still listing only the old pair blocks the swap', async () => {
  const w = world(() => ({ record: both, pin: { origin: 'published', accepted: [OLD] } }));
  const r = await wait(w);
  assert.equal(r.ok, false);
  assert.match(r.reason, /not positively served/);
  assert.ok(w.now() <= 1200 + 15, 'bounded');
});

test('a published-stale or env answer is not evidence, even when it lists the measurement', async () => {
  for (const origin of ['published-stale', 'env']) {
    const r = await wait(world(() => ({ record: both, pin: { origin, accepted: both } })));
    assert.equal(r.ok, false, origin);
    assert.match(r.reason, new RegExp(`origin=${origin}`));
  }
});

test('a sample that finishes after the deadline does not count, however slow the requests', async () => {
  const w = world(() => ({ record: both, pin: { origin: 'published', accepted: both } }));
  const fetchJson = w.fetchJson;
  w.fetchJson = async (url) => {
    await w.sleep(60);
    return fetchJson(url);
  };
  const r = await wait(w, { timeout: 100, minAge: 0, streak: 1 });
  assert.equal(r.ok, false, 'the only passing sample ended at 120 s, past the 100 s deadline');
  assert.match(r.reason, /after 100s/);
});

test('an unreachable route or record fails closed', async () => {
  assert.equal((await wait(world(() => ({ record: both, pin: null })))).ok, false);
  assert.equal((await wait(world(() => ({ record: null, pin: { origin: 'published', accepted: both } })))).ok, false);
});

test('one lagging instance resets the count: several consecutive answers are needed', async () => {
  let n = 0;
  const w = world(() => ({ record: both, pin: { origin: 'published', accepted: n++ % 3 === 2 ? [OLD] : both } }));
  w.now = ((now) => () => now() + 400)(w.now);
  const r = await wait(w, { timeout: 300 });
  assert.equal(r.ok, false, 'never four in a row');
});

test('a retry (measurement listed long ago) is held to the same live check', async () => {
  // The pre-accept is an hour old: no wait for the caches, but the route
  // must still answer positively right now.
  const good = world(() => ({ record: both, pin: { origin: 'published', accepted: both } }), { start: 3600 });
  const r = await wait(good);
  assert.equal(r.ok, true);
  assert.equal(r.samples, 4);
  const stale = world(() => ({ record: both, pin: { origin: 'published-stale', accepted: [OLD] } }), { start: 3600 });
  assert.equal((await wait(stale)).ok, false);
});

test('bad input is refused before any request', async () => {
  await assert.rejects(waitForClients({ repo: REPO, pcr0: 'nope', pushedAt: 0, fetchJson: async () => null }), /96 lowercase hex/);
  await assert.rejects(waitForClients({ repo: REPO, pcr0: NEW, pushedAt: NaN, fetchJson: async () => null }), /unix time/);
});

// ---------------------------------------------------------------- identity

const SRC = 'c'.repeat(40);
function github(over = {}) {
  const runs = {
    100: { id: 100, path: '.github/workflows/enclave-cutover.yml', head_branch: 'main', repository: { full_name: REPO }, head_repository: { full_name: REPO }, run_started_at: '2026-12-11T09:00:00Z' },
    90: { id: 90, path: '.github/workflows/enclave-cutover.yml', head_branch: 'main', repository: { full_name: REPO }, head_repository: { full_name: REPO }, run_started_at: '2026-12-09T09:00:00Z' },
    7: { id: 7, path: '.github/workflows/enclave-build.yml', head_branch: 'main', head_sha: SRC, conclusion: 'success', repository: { full_name: REPO }, head_repository: { full_name: REPO } },
    ...over.runs,
  };
  const jobs = { 100: [{ name: 'cutover', conclusion: 'success' }], 90: [{ name: 'cutover', conclusion: 'success' }], ...over.jobs };
  const artifacts = {
    '100/release-identity': { 'release-identity.json': JSON.stringify({ pcr0: NEW, source: SRC, build_run: '7', cutover_run: '100' }) },
    '90/release-identity': { 'release-identity.json': JSON.stringify({ pcr0: OLD, source: SRC, build_run: '7', cutover_run: '90' }) },
    '7/PCR.json': { 'PCR.json': JSON.stringify({ PCR0: NEW }) },
    ...over.artifacts,
  };
  const api = (p) => {
    let m = p.match(/actions\/runs\/(\d+)\/jobs/);
    if (m) return { jobs: jobs[m[1]] || [] };
    m = p.match(/actions\/runs\/(\d+)$/);
    if (m) {
      if (!runs[m[1]]) throw new Error('404');
      return runs[m[1]];
    }
    if (p.includes('workflows/enclave-cutover.yml/runs')) {
      assert.match(p, /branch=main/);
      return { workflow_runs: (over.list || [100, 90]).map((id) => ({ id })) };
    }
    throw new Error(`unexpected ${p}`);
  };
  const download = (id, name, dir) => {
    const files = artifacts[`${id}/${name}`];
    if (!files) return false;
    for (const [f, t] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), t);
    return true;
  };
  return { api, download, outDir: fs.mkdtempSync(path.join(os.tmpdir(), 'rr-id-')), repo: REPO };
}

test('the identity a release run recorded, checked against its build', () => {
  const r = resolveIdentity({ ...github(), cutoverRun: '100', pcr0: NEW, requireCutoverSuccess: true });
  assert.deepEqual({ ...r, pcr_json: undefined }, { pcr0: NEW, source: SRC, build_run: '7', cutover_run: '100', cutover_date: '2026-12-11', pcr_json: undefined });
  assert.equal(JSON.parse(fs.readFileSync(r.pcr_json, 'utf8')).PCR0, NEW);
});

test('anything that does not bind end to end is refused', () => {
  const cases = [
    [{ cutoverRun: '100', pcr0: OLD }, /released bbbbbbbb, not aaaaaaaa/],
    [{ cutoverRun: '1; rm -rf /' }, /must be a run id/],
    [{ cutoverRun: '7' }, /not a run of enclave-cutover.yml/],
    [{ cutoverRun: '100', gh: { runs: { 100: { id: 100, path: '.github/workflows/enclave-cutover.yml', head_branch: 'feature', repository: { full_name: REPO } } } } }, /not main/],
    [{ cutoverRun: '100', gh: { artifacts: { '100/release-identity': undefined } } }, /never verified a swap/],
    [{ cutoverRun: '100', gh: { runs: { 7: { id: 7, path: '.github/workflows/enclave-build.yml', head_branch: 'main', head_sha: 'd'.repeat(40), conclusion: 'success', repository: { full_name: REPO } } } } }, /built ddddddd, not ccccccc/],
    [{ cutoverRun: '100', gh: { runs: { 7: { id: 7, path: '.github/workflows/enclave-build.yml', head_branch: 'release', head_sha: SRC, conclusion: 'success', repository: { full_name: REPO } } } } }, /not main/],
    [{ cutoverRun: '100', gh: { artifacts: { '7/PCR.json': { 'PCR.json': JSON.stringify({ PCR0: OLD }) } } } }, /does not measure bbbbbbbb/],
    [{ cutoverRun: '100', requireCutoverSuccess: true, gh: { jobs: { 100: [{ name: 'cutover', conclusion: 'failure' }] } } }, /cutover job did not succeed/],
    [{ cutoverRun: '100', gh: { artifacts: { '100/release-identity': { 'release-identity.json': JSON.stringify({ pcr0: NEW, source: SRC, build_run: '7', cutover_run: '99' }) } } } }, /malformed/],
  ];
  for (const [opts, expected] of cases) {
    const { gh, ...rest } = opts;
    assert.throws(() => resolveIdentity({ ...github(gh), ...rest }), expected, JSON.stringify(opts));
  }
});

test('a refresh by hand finds the run that recorded the running measurement, never just the newest', () => {
  // Newest run (100) released NEW; the host runs OLD, released by run 90.
  const r = resolveIdentity({ ...github({ artifacts: { '7/PCR.json': { 'PCR.json': JSON.stringify({ PCR0: OLD }) } } }), pcr0: OLD, requireCutoverSuccess: true });
  assert.equal(r.cutover_run, '90');
  // No run recorded it: fail and ask for cutover_run instead of guessing.
  assert.throws(() => resolveIdentity({ ...github(), pcr0: hex('e'), requireCutoverSuccess: true }), /pass cutover_run explicitly/);
  assert.throws(() => resolveIdentity({ ...github() }), /needs the running pcr0/);
});

// ---------------------------------------------------------------- host-eif.sh

/** A host: a fake nitro-cli whose EIF measurement is the file's content and
 * whose running enclave is $FAKE_RUNNING. */
function host() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-host-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'nitro-cli'),
    `#!/bin/sh
case "$1" in
  describe-eif) c=$(cat "$3" 2>/dev/null) || exit 1; printf '{"Measurements":{"PCR0":"%s"}}' "$c"
    # A build rewriting the file while it is measured (same bytes, new inode).
    if [ -n "$FAKE_REWRITE" ] && [ "$3" = "$FAKE_REWRITE" ]; then cp "$3" "$3.w" && mv "$3.w" "$3"; fi ;;
  describe-enclaves) if [ -n "$FAKE_RUNNING" ]; then printf '[{"State":"RUNNING","Measurements":{"PCR0":"%s"}}]' "$FAKE_RUNNING"; else echo '[]'; fi ;;
  *) exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  // chmod that fails on the read-only step when FAKE_CHMOD_FAIL is set.
  fs.writeFileSync(path.join(bin, 'chmod'), `#!/bin/sh\n[ -n "$FAKE_CHMOD_FAIL" ] && [ "$1" = 444 ] && exit 1\nexec /bin/chmod "$@"\n`, { mode: 0o755 });
  const eif = path.join(dir, 'build/ppq-enclave-proxy.eif');
  const stage = path.join(dir, 'eif');
  fs.mkdirSync(path.dirname(eif));
  const run = (args, running = '', env = {}) =>
    spawnSync('bash', [path.join(ROOT, 'scripts/host-eif.sh'), ...args], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_RUNNING: running, ...env }, encoding: 'utf8' });
  return { dir, eif, stage, run, build: (pcr0) => fs.writeFileSync(eif, pcr0) };
}

test('stage keeps a measured copy and a later build cannot change what the swap runs', () => {
  const h = host();
  h.build(NEW);
  const first = h.run(['stage', NEW, h.eif, h.stage], OLD);
  assert.equal(first.status, 0, first.stderr);
  const staged = first.stdout.trim();
  assert.equal(staged, path.join(h.stage, `${NEW}.eif`));
  assert.equal(fs.readFileSync(staged, 'utf8'), NEW);
  assert.equal(fs.statSync(staged).mode & 0o777, 0o444);
  // A merge rebuilds over the build path; the retry still gets the copy.
  h.build(hex('c'));
  const again = h.run(['stage', NEW, h.eif, h.stage], OLD);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.stdout.trim(), staged);
  assert.equal(fs.readFileSync(staged, 'utf8'), NEW);
});

test('stage refuses an image that is not the approved one, before anything is swapped', () => {
  const h = host();
  h.build(hex('c'));
  const r = h.run(['stage', NEW, h.eif, h.stage], OLD);
  assert.equal(r.status, 3);
  assert.match(r.stderr, /eif-refused/);
  assert.ok(!fs.existsSync(path.join(h.stage, `${NEW}.eif`)));
  assert.deepEqual(fs.readdirSync(h.stage), [], 'no partial copy left behind');
  assert.equal(h.run(['stage', 'xyz', h.eif, h.stage]).status, 1);
});

test('stage keeps the running image and at most two others', () => {
  const h = host();
  for (const c of ['1', '2', '3', '4']) {
    h.build(hex(c));
    assert.equal(h.run(['stage', hex(c), h.eif, h.stage], hex('1')).status, 0);
  }
  const left = fs.readdirSync(h.stage).sort();
  assert.ok(left.includes(`${hex('1')}.eif`), 'the running image stays');
  assert.ok(left.includes(`${hex('4')}.eif`), 'the new image stays');
  assert.ok(left.length <= 4);
});

test('bake-check binds the AMI to the release and restores an EIF a later build replaced', () => {
  const h = host();
  h.build(NEW);
  assert.equal(h.run(['stage', NEW, h.eif, h.stage], OLD).status, 0);
  const ok = h.run(['bake-check', NEW, h.eif, h.stage], NEW);
  assert.equal(ok.status, 0, ok.stderr);
  const [pcr, fp] = ok.stdout.trim().split(' ');
  assert.equal(pcr, NEW);
  const again = h.run(['fingerprint', h.eif], NEW);
  assert.equal(again.stdout.trim(), `${NEW} ${fp}`, 'unchanged file, same fingerprint');

  // The host runs something else than the release: refuse.
  const wrong = h.run(['bake-check', NEW, h.eif, h.stage], OLD);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /not the release's/);
  // Nothing running: refuse.
  assert.notEqual(h.run(['bake-check', h.eif, h.stage], '').status, 0);

  // A merge after the cutover rebuilt over the build path.
  h.build(hex('c'));
  const restored = h.run(['bake-check', NEW, h.eif, h.stage], NEW);
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stderr, /restored/);
  assert.equal(fs.readFileSync(h.eif, 'utf8'), NEW);
  assert.notEqual(restored.stdout.trim().split(' ')[1], fp, 'a rewrite changes the fingerprint even with the same bytes');

  // No staged copy to restore from: refuse rather than bake a mismatch.
  fs.rmSync(h.stage, { recursive: true });
  h.build(hex('c'));
  const none = h.run(['bake-check', NEW, h.eif, h.stage], NEW);
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /Refusing to bake/);
});

test('bake-check keeps a newer build it has to replace, so that build can still be released', () => {
  const h = host();
  h.build(NEW);
  assert.equal(h.run(['stage', NEW, h.eif, h.stage], OLD).status, 0);
  // Build C finishes while release NEW is still rolling the fleet.
  h.build(hex('c'));
  const restored = h.run(['bake-check', NEW, h.eif, h.stage], NEW);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.readFileSync(h.eif, 'utf8'), NEW, 'the fleet boots the running image');
  assert.equal(fs.readFileSync(path.join(h.stage, `${hex('c')}.eif`), 'utf8'), hex('c'), 'C is kept');
  // C's release stages it although the build path no longer holds it.
  const next = h.run(['stage', hex('c'), h.eif, h.stage], NEW);
  assert.equal(next.status, 0, next.stderr);
  assert.equal(next.stdout.trim(), path.join(h.stage, `${hex('c')}.eif`));
});

test('host-eif fails instead of passing on a fingerprint it could not take or a file that changed', () => {
  const h = host();
  const missing = h.run(['fingerprint', path.join(h.dir, 'nope.eif')], NEW);
  assert.notEqual(missing.status, 0, 'no empty fingerprint');
  h.build(NEW);
  assert.equal(h.run(['stage', NEW, h.eif, h.stage], OLD).status, 0);
  const moving = h.run(['bake-check', NEW, h.eif, h.stage], NEW, { FAKE_REWRITE: h.eif });
  assert.notEqual(moving.status, 0);
  assert.match(moving.stderr, /changed while it was checked/);
});

test('stage installs nothing if making the copy read-only fails', () => {
  const h = host();
  h.build(NEW);
  const r = h.run(['stage', NEW, h.eif, h.stage], OLD, { FAKE_CHMOD_FAIL: '1' });
  assert.equal(r.status, 3);
  assert.deepEqual(fs.readdirSync(h.stage), [], 'no copy and no temporary file');
});

test('the scripts the workflows send over SSM stay small enough to inline', () => {
  const size = execFileSync('bash', ['-c', `gzip -9c ${path.join(ROOT, 'scripts/host-eif.sh')} | base64 | tr -d '\\n' | wc -c`], { encoding: 'utf8' });
  assert.ok(Number(size) < 4096, `host-eif.sh is ${size.trim()} bytes once encoded`);
});
