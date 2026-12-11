// Tests for scripts/release-note.mjs. Run: node --test scripts/release-note.test.mjs
//
// The fixtures under scripts/fixtures/release-notes/ are the ten releases
// before this script existed (v0.91.0 to v0.100.0): each PR's note, the run
// data, and the entry the script must produce. They were checked line by line
// against the hand-written entries; the only differences are
//   - facts written after the cutover (v0.93's re-run, v0.94's refused
//     cutover, "at publication", "promoted after this cutover"), which no
//     PR author can know;
//   - merge order where the releaser chose another (v0.97);
//   - the PR number rather than the issue it fixed (v0.92 cites #527, not
//     #526) and per-part PR numbers in the heading (v0.94);
//   - "No backend prerequisite." now that every note answers `backend:`
//     (v0.91, v0.92), and "alone" for a single PR (v0.98).
// A change to the wording rules shows up here as a failing golden test.

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  bumpVersion,
  checkChanges,
  collectRelease,
  hookDecision,
  insertEntry,
  joinRefs,
  latestSource,
  main,
  measuredPatterns,
  ownPreAccept,
  parseNote,
  preAccept,
  publishRecord,
  recordStatus,
  renderEntry,
  validateNote,
  withdraw,
} from './release-note.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The test repositories must not depend on the developer's Git setup: a
// global commit.gpgSign with no key at hand would fail every fixture commit.
// Inherited by every git these tests start, including release-commit.sh's.
Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'commit.gpgSign', GIT_CONFIG_VALUE_0: 'false' });
const FIXTURES = path.join(ROOT, 'scripts/fixtures/release-notes');
const PATTERNS = measuredPatterns(fs.readFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), 'utf8'));
const hex = (c) => c.repeat(96);
const GOOD = `---
heading: title requests are served from an allow-list of the body
backend: Backend counterpart: PayPerQ/horse-power#1493.
privacy: changes
---
- A chat-completions request carrying \`x-ppq-intent: title\` is rebuilt before authorize.
  - nested detail.
`;

// ---------------------------------------------------------------- the enclave file list

test('the enclave file list is the build trigger, and matches check-drift.py MEASURED', () => {
  const drift = fs.readFileSync(path.join(ROOT, 'scripts/check-drift.py'), 'utf8');
  const tuple = drift.match(/^MEASURED = \(\n([\s\S]*?)^\)/m)[1];
  const measured = [...tuple.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...PATTERNS].sort(), [...measured].sort());
});

// ---------------------------------------------------------------- golden entries

for (const version of fs.readdirSync(FIXTURES).filter((d) => d.startsWith('v'))) {
  test(`renders ${version} as recorded`, () => {
    const dir = path.join(FIXTURES, version);
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'));
    const items = data.items.map((i) => ({
      ...i,
      notes: i.notes.map((f) => {
        const text = fs.readFileSync(path.join(dir, f), 'utf8');
        assert.deepEqual(validateNote(`release-notes/pending/${f}`, text), [], `${version}/${f} must be a valid note`);
        return { file: f, ...parseNote(text) };
      }),
    }));
    const { text } = renderEntry({ ...data, items });
    assert.equal(text, fs.readFileSync(path.join(dir, 'expected.md'), 'utf8'));
  });
}

// ---------------------------------------------------------------- notes

test('a complete note is valid', () => {
  assert.deepEqual(validateNote('release-notes/pending/title-requests.md', GOOD), []);
});

test('the template from `new` is rejected until it is filled in', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-new-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(main(['new', 'My Change!'], dir), 0);
  } finally {
    console.log = log;
  }
  const text = fs.readFileSync(path.join(dir, 'release-notes/pending/my-change.md'), 'utf8');
  const errors = validateNote('release-notes/pending/my-change.md', text);
  assert.ok(errors.some((e) => e.includes('heading still holds the TODO')));
  assert.ok(errors.some((e) => e.includes('bullet still holds the TODO')));
});

test('note mistakes are reported with the fix', () => {
  const broken = `---
heading: something changed (#12).
backend: see hp
privacy: maybe
colour: blue
---
Not a bullet.
`;
  const errors = validateNote('release-notes/pending/Bad Name.md', broken);
  for (const expected of ['file name', 'must not end with a period', 'must not include the PR number', 'backend must be', 'privacy must be', 'unknown field "colour"', 'is not a bullet']) {
    assert.ok(errors.some((e) => e.includes(expected)), `expected an error about: ${expected}\n${errors.join('\n')}`);
  }
  assert.ok(validateNote('release-notes/pending/x.md', 'heading: no block\n').some((e) => e.includes('must start with')));
  assert.ok(validateNote('release-notes/pending/x.md', '---\nheading: a\nbackend: none\nprivacy: no change\n---\n').some((e) => e.includes('no bullets')));
});

// ---------------------------------------------------------------- the pull-request check

const ok = (r) => assert.deepEqual(r.errors, []);
const fails = (r, text) => assert.ok(r.errors.some((e) => e.includes(text)), `expected "${text}" in:\n${r.errors.join('\n')}`);

test('enclave code without a note fails, with instructions', () => {
  const r = checkChanges({ changes: [{ status: 'M', file: 'enclave/src/server.mjs' }], notes: {}, patterns: PATTERNS });
  fails(r, 'Release note missing.');
  fails(r, 'node scripts/release-note.mjs new');
});

test('enclave code with a valid note passes', () => {
  const note = 'release-notes/pending/title-requests.md';
  ok(checkChanges({ changes: [{ status: 'M', file: 'enclave/src/server.mjs' }, { status: 'A', file: note }], notes: { [note]: GOOD }, patterns: PATTERNS }));
});

test('editing an existing pending note counts as the note', () => {
  const note = 'release-notes/pending/title-requests.md';
  ok(checkChanges({ changes: [{ status: 'M', file: 'enclave/src/server.mjs' }, { status: 'M', file: note }], notes: { [note]: GOOD }, patterns: PATTERNS }));
});

test('a pull request that changes no enclave code needs no note', () => {
  ok(checkChanges({ changes: [{ status: 'M', file: 'README.md' }, { status: 'M', file: 'scripts/fleet/boot-enclave.sh' }], notes: {}, patterns: PATTERNS }));
});

test('a dependency bump inside the enclave needs a note', () => {
  fails(checkChanges({ changes: [{ status: 'M', file: 'enclave/package-lock.json' }], notes: {}, patterns: PATTERNS }), 'Release note missing.');
});

test('only the notes a change touches are validated, so an old broken one blocks nothing else', () => {
  const broken = '---\nheading: x\n---\n- y\n';
  ok(checkChanges({ changes: [{ status: 'M', file: 'README.md' }], notes: { 'release-notes/pending/old.md': broken }, patterns: PATTERNS }));
  fails(checkChanges({ changes: [{ status: 'M', file: 'release-notes/pending/old.md' }], notes: { 'release-notes/pending/old.md': broken }, patterns: PATTERNS }), 'missing field "backend:"');
});

test('hand edits of the published record fail unless labelled', () => {
  const changes = [{ status: 'M', file: 'attestation/published-pcr.json' }];
  fails(checkChanges({ changes, notes: {}, patterns: PATTERNS }), 'manual-record-edit');
  ok(checkChanges({ changes, notes: {}, patterns: PATTERNS, allowRecordEdit: true }));
  fails(checkChanges({ changes: [{ status: 'M', file: 'attestation/PUBLISHED_PCR.md' }], notes: {}, patterns: PATTERNS, editsHistoryEntries: true }), 'gains or loses a release entry');
  fails(checkChanges({ changes: [{ status: 'D', file: 'attestation/PUBLISHED_PCR.md' }], notes: {}, patterns: PATTERNS }), 'gains or loses a release entry');
  ok(checkChanges({ changes: [{ status: 'D', file: 'attestation/PUBLISHED_PCR.md' }], notes: {}, patterns: PATTERNS, allowRecordEdit: true }));
  // A wording fix inside an entry is fine.
  ok(checkChanges({ changes: [{ status: 'M', file: 'attestation/PUBLISHED_PCR.md' }], notes: {}, patterns: PATTERNS }));
});

test('only .md notes belong in the pending folder', () => {
  fails(checkChanges({ changes: [{ status: 'A', file: 'release-notes/pending/notes.txt' }], notes: {}, patterns: PATTERNS }), 'only .md release notes');
});

// ---------------------------------------------------------------- record and formatting

const record = () => ({
  _comment: ['c'],
  updated: '2026-12-10',
  current: { version: 'v0.100.0', date: '2026-12-10', source_commit: '3547d45', pcr0: hex('a'), pcr1: hex('1'), pcr2: hex('2') },
  accepted_pcr0: [hex('a')],
  provenance: { repo: 'r' },
});

test('pre-accept lists the incoming measurement first, once, and never stacks', () => {
  const r1 = preAccept(record(), hex('b'));
  assert.ok(r1.changed);
  assert.deepEqual(r1.record.accepted_pcr0, [hex('b'), hex('a')]);
  assert.equal(r1.record.updated, '2026-12-10');
  assert.equal(preAccept(r1.record, hex('b')).changed, false);
  assert.throws(() => preAccept(r1.record, hex('c')), /already pending/);
  assert.equal(recordStatus(r1.record, hex('b')), 'pending');
  assert.equal(recordStatus(r1.record, hex('a')), 'current');
  assert.equal(recordStatus(r1.record, hex('c')), 'unknown');
});

test('withdraw removes only a pending measurement', () => {
  const pending = preAccept(record(), hex('b')).record;
  assert.deepEqual(withdraw(pending, hex('b')).record.accepted_pcr0, [hex('a')]);
  assert.equal(withdraw(pending, hex('a')).changed, false);
});

test('publish makes the measurement current, prunes the old one and keeps the key order', () => {
  const out = publishRecord(preAccept(record(), hex('b')).record, { version: 'v0.101.0', date: '2026-12-11', source: 'abcdef0123456', pcr: { PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') } });
  assert.deepEqual(Object.keys(out), ['_comment', 'updated', 'current', 'accepted_pcr0', 'provenance']);
  assert.deepEqual(out.current, { version: 'v0.101.0', date: '2026-12-11', source_commit: 'abcdef0', pcr0: hex('b'), pcr1: hex('1'), pcr2: hex('3') });
  assert.deepEqual(out.accepted_pcr0, [hex('b')]);
});

test('versions, PR lists and insertion follow the existing history', () => {
  assert.equal(bumpVersion('v0.100.0'), 'v0.101.0');
  assert.equal(joinRefs(['#1']), '#1 alone');
  assert.equal(joinRefs(['#1', '#2']), '#1 and #2');
  assert.equal(joinRefs(['#1', '#2', '#3']), '#1, #2 and #3');
  assert.equal(insertEntry('# T\n\nintro\n\n## v1\nold\n', '## v2\nnew\n'), '# T\n\nintro\n\n## v2\nnew\n\n## v1\nold\n');
});

// ---------------------------------------------------------------- against a real git history

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-git-'));
  const g = (...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd: dir, encoding: 'utf8' }).trim();
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  const commit = (message, files) => {
    for (const [f, t] of Object.entries(files)) write(f, t);
    g('add', '-A');
    g('commit', '-q', '-m', message);
    return g('rev-parse', 'HEAD');
  };
  g('init', '-q', '-b', 'main');
  return { dir, g, write, commit };
}

const note = (heading, backend = 'none') => `---\nheading: ${heading}\nbackend: ${backend}\nprivacy: no change\n---\n- ${heading}.\n`;

test('a release collects its notes from git, in merge order, and leaves later ones', () => {
  const { dir, g, commit } = repo();
  const base = commit('base', { 'enclave/src/a.mjs': '1', 'README.md': 'r', 'release-notes/pending/.gitkeep': '' });
  commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  commit('Docs only (#11)', { 'README.md': 'r2' });
  g('checkout', '-q', '-b', 'feature-b');
  commit('work on b', { 'enclave/src/b.mjs': '1', 'release-notes/pending/b.md': note('feature b', 'Backend counterpart: PayPerQ/horse-power#1.') });
  g('checkout', '-q', 'main');
  g('-c', 'user.name=t', 'merge', '-q', '--no-ff', '-m', 'Merge pull request #12 from org/feature-b', '-m', 'Feature B title', 'feature-b');
  commit('Tooling (#13)', { 'release-notes/pending/tooling.md': note('tooling') });
  const source = commit('Feature D (#14)', { 'enclave/src/a.mjs': '3' });
  commit('Feature E (#15)', { 'enclave/src/a.mjs': '4', 'release-notes/pending/e.md': note('feature e') });

  const { items, consumed } = collectRelease({ cwd: dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(items.map((i) => [i.ref, i.measured, i.notes.map((n) => n.file)]), [
    ['#10', true, ['release-notes/pending/a.md']],
    ['#12', true, ['release-notes/pending/b.md']],
    ['#13', false, ['release-notes/pending/tooling.md']],
    ['#14', true, []],
  ]);
  assert.equal(items[1].title, 'Feature B title');
  assert.deepEqual(consumed.sort(), ['release-notes/pending/a.md', 'release-notes/pending/b.md', 'release-notes/pending/tooling.md']);

  const { text } = renderEntry({ record: record(), items, source, pcr: { PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }, date: '2026-12-11', buildRun: '1', run: null });
  assert.match(text, /^## v0\.101\.0 \(2026-12-11\) — Feature a \(#10\); feature b \(#12\); Feature D \(#14\)$/m);
  assert.match(text, /^- Built on v0\.100\.0 \(`3547d45`\) with #10, #12 and #14\. Backend counterpart of #12: PayPerQ\/horse-power#1\.$/m);
  assert.ok(text.indexOf('- tooling.') > text.indexOf('- feature b.'), 'a mention comes after the measured notes');
});

test('the local check fails without a note and passes once it is filled in', () => {
  const { dir, g, commit, write } = repo();
  fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), path.join(dir, '.github/workflows/enclave-build.yml'));
  commit('base', { 'enclave/src/a.mjs': '1', 'release-notes/pending/.gitkeep': '' });
  g('checkout', '-q', '-b', 'change');
  write('enclave/src/a.mjs', '2');
  const quiet = (fn) => {
    const log = console.log;
    console.log = () => {};
    try {
      return fn();
    } finally {
      console.log = log;
    }
  };
  assert.equal(quiet(() => main(['check'], dir)), 1);
  write('release-notes/pending/change.md', note('a changes'));
  assert.equal(quiet(() => main(['check'], dir)), 0);
});

test('publish writes the entry, the record and deletes exactly the consumed notes', () => {
  const { dir, g, commit } = repo();
  fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), path.join(dir, '.github/workflows/enclave-build.yml'));
  const base = commit('base', { 'enclave/src/a.mjs': '1', 'release-notes/pending/.gitkeep': '', 'attestation/PUBLISHED_PCR.md': '# Published\n\nintro\n\n## v0.100.0 (2026-12-10) — old\n' });
  const rec = preAccept({ ...record(), current: { ...record().current, source_commit: base.slice(0, 7) } }, hex('b')).record;
  fs.writeFileSync(path.join(dir, 'attestation/published-pcr.json'), JSON.stringify(rec, null, 2) + '\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'record');
  const source = commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  commit('Feature E (#15)', { 'enclave/src/a.mjs': '3', 'release-notes/pending/e.md': note('feature e') });
  const pcrFile = path.join(dir, 'PCR.json');
  fs.writeFileSync(pcrFile, JSON.stringify({ PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }));
  const log = console.log;
  console.log = () => {};
  let code;
  try {
    code = main(['publish', '--source', source, '--pcr-json', pcrFile, '--build-run', '11', '--cutover-run', '22', '--cutover-date', '2026-12-11', '--refresh-run', '33', '--window-start', '2026-12-11T10:00:00Z', '--window-end', '2026-12-11T10:30:00Z', '--out-message', path.join(dir, 'msg.txt')], dir);
  } finally {
    console.log = log;
  }
  assert.equal(code, 0);
  const history = fs.readFileSync(path.join(dir, 'attestation/PUBLISHED_PCR.md'), 'utf8');
  assert.match(history, /intro\n\n## v0\.101\.0 \(2026-12-11\) — Feature a \(#10\)\n/);
  assert.match(history, /\| Cutover \| run 22; fleet refresh 33, Successful \(10:00Z–10:30Z\) \|/);
  assert.ok(history.indexOf('## v0.101.0') < history.indexOf('## v0.100.0'));
  const out = JSON.parse(fs.readFileSync(path.join(dir, 'attestation/published-pcr.json'), 'utf8'));
  assert.equal(out.current.pcr0, hex('b'));
  assert.deepEqual(out.accepted_pcr0, [hex('b')]);
  assert.ok(!fs.existsSync(path.join(dir, 'release-notes/pending/a.md')), 'the released note is deleted');
  assert.ok(fs.existsSync(path.join(dir, 'release-notes/pending/e.md')), 'a note merged after the release stays');
  assert.equal(fs.readFileSync(path.join(dir, 'msg.txt'), 'utf8').trim(), `Publish PCR0 bbbbbbbb as v0.101.0 and prune aaaaaaaa (#10)`);
});

// ---------------------------------------------------------------- review regressions (#568)

function withBuildWorkflow(r) {
  fs.mkdirSync(path.join(r.dir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), path.join(r.dir, '.github/workflows/enclave-build.yml'));
  return r;
}

const quietly = (fn) => {
  const log = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
  }
};

test('publish changes nothing if it cannot write the commit message, so a retry still can', () => {
  const { dir, g, commit } = repo();
  fs.mkdirSync(path.join(dir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), path.join(dir, '.github/workflows/enclave-build.yml'));
  const base = commit('base', { 'enclave/src/a.mjs': '1', 'attestation/PUBLISHED_PCR.md': '# Published\n\n## v0.100.0 (2026-12-10) — old\n' });
  const rec = preAccept({ ...record(), current: { ...record().current, source_commit: base.slice(0, 7) } }, hex('b')).record;
  fs.writeFileSync(path.join(dir, 'attestation/published-pcr.json'), JSON.stringify(rec, null, 2) + '\n');
  g('add', '-A');
  g('commit', '-q', '-m', 'record');
  const source = commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  const pcrFile = path.join(dir, 'PCR.json');
  fs.writeFileSync(pcrFile, JSON.stringify({ PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }));
  const args = (out) => ['publish', '--source', source, '--pcr-json', pcrFile, '--build-run', '11', '--cutover-run', '22', '--cutover-date', '2026-12-11', '--refresh-run', '33', '--window-start', '2026-12-11T10:00:00Z', '--window-end', '2026-12-11T10:30:00Z', '--out-message', out];
  const quiet = (fn) => {
    const [log, err] = [console.log, console.error];
    console.log = console.error = () => {};
    try {
      return fn();
    } finally {
      [console.log, console.error] = [log, err];
    }
  };
  assert.equal(quiet(() => main(args(path.join(dir, 'missing/msg.txt')), dir)), 1);
  assert.equal(g('status', '--porcelain', '--', 'attestation', 'release-notes'), '', 'nothing published, nothing deleted');
  assert.equal(quiet(() => main(args(path.join(dir, 'msg.txt')), dir)), 0);
  assert.match(fs.readFileSync(path.join(dir, 'msg.txt'), 'utf8'), /^Publish PCR0 bbbbbbbb as v0\.101\.0/);
});

test('latest-source is the merge main built, not the merged branch tip (real merge topology)', () => {
  // The shape of 5721928 (#562): a feature branch whose last commit changes
  // enclave code, merged with --no-ff while main moved on. A path-limited log
  // without --first-parent returned the branch commit (b268542), which no
  // build of main ever ran; the build run was for the merge.
  const r = withBuildWorkflow(repo());
  r.commit('base', { 'enclave/src/a.mjs': '1', 'README.md': 'r' });
  r.g('checkout', '-q', '-b', 'feat');
  r.commit('Feature work', { 'enclave/src/a.mjs': '2' });
  const branchTip = r.commit('Trim comments', { 'enclave/src/a.mjs': '3' });
  r.g('checkout', '-q', 'main');
  r.commit('Docs (#1)', { 'README.md': 'r2' });
  r.g('merge', '-q', '--no-ff', '-m', 'Merge pull request #2 from org/feat', 'feat');
  const merge = r.g('rev-parse', 'HEAD');
  r.commit('Tooling (#3)', { 'README.md': 'r3' });
  assert.notEqual(r.g('log', '-1', '--format=%H', 'HEAD', '--', 'enclave/src'), merge, 'the old query really did pick the branch commit');
  assert.equal(r.g('log', '-1', '--format=%H', 'HEAD', '--', 'enclave/src'), branchTip);
  assert.equal(latestSource(r.dir), merge);
  // A merge that brings no enclave change (the branch's change was already on
  // main) is not a source; the earlier merge stays the answer.
  r.g('checkout', '-q', '-b', 'docs', `${merge}^2`);
  r.commit('More docs', { 'docs.md': 'd' });
  r.g('checkout', '-q', 'main');
  r.g('merge', '-q', '--no-ff', '-m', 'Merge pull request #4 from org/docs', 'docs');
  assert.equal(latestSource(r.dir), merge);
});

test('a note edited after the released commit is printed as released and kept, with the edit', () => {
  const r = withBuildWorkflow(repo());
  const base = r.commit('base', { 'enclave/src/a.mjs': '1', 'release-notes/pending/.gitkeep': '', 'attestation/PUBLISHED_PCR.md': '# P\n\n## v0.100.0 (2026-12-10) — old\n' });
  const rec = preAccept({ ...record(), current: { ...record().current, source_commit: base.slice(0, 7) } }, hex('b')).record;
  r.commit('record', { 'attestation/published-pcr.json': JSON.stringify(rec, null, 2) + '\n' });
  const source = r.commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  // Merged after the source, for code the release does not contain: it edits
  // the pending note (as the README asks) and flips its privacy line.
  const edited = `---\nheading: feature a, now with b\nbackend: none\nprivacy: changes\n---\n- feature a.\n- b sends more.\n`;
  r.commit('Feature B (#11)', { 'enclave/src/a.mjs': '3', 'release-notes/pending/a.md': edited });

  const { items, consumed, carried } = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(consumed, []);
  assert.deepEqual(carried, ['release-notes/pending/a.md']);
  assert.equal(items[0].notes[0].fields.heading, 'feature a', 'the approved, released text');
  assert.equal(items[0].notes[0].fields.privacy, 'no change');
  assert.ok(!items[0].notes[0].body.includes('b sends more'));

  const pcrFile = path.join(r.dir, 'PCR.json');
  fs.writeFileSync(pcrFile, JSON.stringify({ PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }));
  const preview = [];
  const log = console.log;
  console.log = (m) => preview.push(m);
  try {
    assert.equal(main(['preview', '--source', source, '--pcr-json', pcrFile, '--build-run', '1'], r.dir), 0);
  } finally {
    console.log = log;
  }
  assert.match(preview.join('\n'), /Edited after the released commit.*a\.md/);
  assert.equal(
    quietly(() => main(['publish', '--source', source, '--pcr-json', pcrFile, '--build-run', '1', '--cutover-run', '2', '--cutover-date', '2026-12-11', '--refresh-run', '3', '--window-start', '2026-12-11T10:00:00Z', '--window-end', '2026-12-11T10:30:00Z'], r.dir)),
    0,
  );
  const history = fs.readFileSync(path.join(r.dir, 'attestation/PUBLISHED_PCR.md'), 'utf8');
  assert.match(history, /— Feature a \(#10\)\n/);
  assert.ok(!history.includes('b sends more'), 'the later edit is not published early');
  assert.equal(fs.readFileSync(path.join(r.dir, 'release-notes/pending/a.md'), 'utf8'), edited, 'the later edit is kept for the next release');
});

test('a pull request that edits an existing pending note is credited on it', () => {
  const r = repo();
  const base = r.commit('base', { 'enclave/src/a.mjs': '1', 'README.md': 'r' });
  r.commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  r.commit('Fix A (#20)', { 'enclave/src/a.mjs': '3', 'release-notes/pending/a.md': note('feature a, fixed') });
  r.commit('Tooling (#30)', { 'release-notes/pending/t.md': note('tooling') });
  const source = r.commit('Tooling made enclave-relevant (#31)', { 'enclave/src/b.mjs': '1', 'release-notes/pending/t.md': note('tooling now measured') });
  const { items, consumed } = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(items.map((i) => [i.ref, i.measured, i.notes.map((n) => [n.file, n.refs]), i.edits]), [
    ['#10', true, [['release-notes/pending/a.md', ['#10', '#20']]], []],
    ['#20', true, [], ['release-notes/pending/a.md']],
    // Added by a pull request that changed no enclave code, then edited by
    // one that did: it belongs to the measured one.
    ['#31', true, [['release-notes/pending/t.md', ['#31']]], []],
  ]);
  assert.equal(items[0].notes[0].fields.heading, 'feature a, fixed');
  assert.deepEqual(consumed.sort(), ['release-notes/pending/a.md', 'release-notes/pending/t.md']);
  const { text } = renderEntry({ record: record(), items, source, pcr: { PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }, date: '2026-12-11', buildRun: '1', run: null });
  assert.match(text, /^## v0\.101\.0 \(2026-12-11\) — Feature a, fixed \(#10, #20\); tooling now measured \(#31\)$/m);
  assert.match(text, /^- Built on v0\.100\.0 \(`3547d45`\) with #10, #20 and #31\. No backend prerequisite\.$/m);
});

test('a shared note backend sentence names every pull request that wrote it', () => {
  const r = repo();
  const base = r.commit('base', { 'enclave/src/a.mjs': '1', 'enclave/src/b.mjs': '1' });
  r.commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  r.commit('Fix A (#20)', { 'enclave/src/a.mjs': '3', 'release-notes/pending/a.md': note('feature a, fixed', 'Backend prerequisite: PayPerQ/horse-power#9.') });
  const source = r.commit('Feature B (#30)', { 'enclave/src/b.mjs': '2', 'release-notes/pending/b.md': note('feature b') });
  const { items } = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  const { text } = renderEntry({ record: record(), items, source, pcr: { PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }, date: '2026-12-11', buildRun: '1', run: null });
  assert.match(text, /^- Built on v0\.100\.0 \(`3547d45`\) with #10, #20 and #30\. Backend prerequisite of #10 and #20: PayPerQ\/horse-power#9\.$/m);
});

test('a note deleted or renamed on main after the released commit is still printed', () => {
  const r = repo();
  const base = r.commit('base', { 'enclave/src/a.mjs': '1', 'enclave/src/b.mjs': '1' });
  r.commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  const source = r.commit('Feature B (#20)', { 'enclave/src/b.mjs': '2', 'release-notes/pending/b.md': note('feature b') });
  // After the preview, a docs-only pull request deletes a.md and renames b.md.
  r.g('rm', '-q', 'release-notes/pending/a.md');
  r.g('mv', 'release-notes/pending/b.md', 'release-notes/pending/b-renamed.md');
  r.g('commit', '-q', '-m', 'Tidy notes (#21)');
  const { items, consumed, carried } = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(items.map((i) => [i.ref, i.notes.map((n) => n.fields.heading)]), [
    ['#10', ['feature a']],
    ['#20', ['feature b']],
  ]);
  assert.deepEqual(consumed, ['release-notes/pending/b-renamed.md'], 'the renamed copy is deleted, so it is not released twice');
  assert.deepEqual(carried, []);
});

test('an invalid note at the released commit is not printed: its PR falls back to its title', () => {
  const r = repo();
  const base = r.commit('base', { 'enclave/src/a.mjs': '1', 'enclave/src/b.mjs': '1' });
  r.commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': '---\nheading: TODO\n---\n' });
  const source = r.commit('Feature B (#20)', { 'enclave/src/b.mjs': '2', 'release-notes/pending/b.md': note('feature b') });
  const { items, consumed, invalid } = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(invalid.map((i) => i.file), ['release-notes/pending/a.md']);
  assert.deepEqual(consumed.sort(), ['release-notes/pending/a.md', 'release-notes/pending/b.md'], 'consumed like any other note');
  const { text } = renderEntry({ record: record(), items, source, pcr: { PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }, date: '2026-12-11', buildRun: '1', run: null });
  assert.match(text, /^## v0\.101\.0 \(2026-12-11\) — Feature A \(#10\); feature b \(#20\)$/m);
  assert.ok(!text.includes('TODO'));
});

test('removing a release entry from the history needs the label, like adding one', () => {
  const r = repo();
  fs.mkdirSync(path.join(r.dir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), path.join(r.dir, '.github/workflows/enclave-build.yml'));
  const base = r.commit('base', { 'attestation/PUBLISHED_PCR.md': '# P\n\n## v2 (d) — b\n\n- b\n\n## v1 (d) — a\n\n- a\n' });
  const quiet = (fn) => {
    const log = console.log;
    console.log = () => {};
    try {
      return fn();
    } finally {
      console.log = log;
    }
  };
  const typo = r.commit('typo', { 'attestation/PUBLISHED_PCR.md': '# P\n\n## v2 (d) — b\n\n- b, fixed\n\n## v1 (d) — a\n\n- a\n' });
  assert.equal(quiet(() => main(['check', '--base', base, '--head', typo], r.dir)), 0);
  const removed = r.commit('drop v1', { 'attestation/PUBLISHED_PCR.md': '# P\n\n## v2 (d) — b\n\n- b, fixed\n' });
  assert.equal(quiet(() => main(['check', '--base', typo, '--head', removed], r.dir)), 1);
  assert.equal(quiet(() => main(['check', '--base', typo, '--head', removed, '--allow-record-edit'], r.dir)), 0);
});

test('a note a later measured PR edited stays pending even if its text is restored', () => {
  const r = repo();
  const base = r.commit('base', { 'enclave/src/a.mjs': '1' });
  const source = r.commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  r.commit('Fix A (#20)', { 'enclave/src/a.mjs': '3', 'release-notes/pending/a.md': note('feature a, fixed') });
  r.commit('Revert the note text (#21)', { 'release-notes/pending/a.md': note('feature a') });
  const { consumed, carried } = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(consumed, [], '#20 is not in this release and its note must survive');
  assert.deepEqual(carried, ['release-notes/pending/a.md']);
});

test('a PR that edited an invalid shared note falls back to its title as well', () => {
  const r = repo();
  const base = r.commit('base', { 'enclave/src/a.mjs': '1' });
  r.commit('Feature A (#10)', { 'enclave/src/a.mjs': '2', 'release-notes/pending/a.md': note('feature a') });
  const source = r.commit('Fix A (#20)', { 'enclave/src/a.mjs': '3', 'release-notes/pending/a.md': '---\nheading: TODO\n---\n' });
  const { items, invalid } = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(invalid.map((i) => i.file), ['release-notes/pending/a.md']);
  assert.deepEqual(items.map((i) => [i.ref, i.notes.length, i.edits]), [['#10', 0, []], ['#20', 0, []]]);
  const { text } = renderEntry({ record: record(), items, source, pcr: { PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }, date: '2026-12-11', buildRun: '1', run: null });
  assert.match(text, /^## v0\.101\.0 \(2026-12-11\) — Feature A \(#10\); Fix A \(#20\)$/m);
});

test('paths Git would quote are still matched as enclave code and notes', () => {
  const r = repo();
  fs.mkdirSync(path.join(r.dir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), path.join(r.dir, '.github/workflows/enclave-build.yml'));
  const base = r.commit('base', { 'enclave/src/a.mjs': '1', 'release-notes/pending/.gitkeep': '' });
  const source = r.commit('Accents (#10)', { 'enclave/src/café.mjs': '1', 'release-notes/pending/café.md': note('accents') });
  const quiet = (fn) => {
    const log = console.log;
    console.log = () => {};
    try {
      return fn();
    } finally {
      console.log = log;
    }
  };
  // The note name is invalid (lowercase ASCII only), which proves it was read.
  assert.equal(quiet(() => main(['check', '--base', base, '--head', source], r.dir)), 1);
  const release = collectRelease({ cwd: r.dir, prevSource: base, source, patterns: PATTERNS });
  assert.deepEqual(release.items.map((i) => [i.ref, i.measured]), [['#10', true]]);
  // Read, and refused by name, so the PR falls back to its title.
  assert.deepEqual(release.invalid.map((i) => i.file), ['release-notes/pending/café.md']);
  r.g('rm', '-q', 'release-notes/pending/café.md');
  const fixed = r.commit('Accents, valid note name (#12)', { 'release-notes/pending/accents.md': note('accents') });
  assert.equal(quiet(() => main(['check', '--base', source, '--head', fixed], r.dir)), 0);
  const noNote = r.commit('Accents, no note (#13)', { 'enclave/src/naïve.mjs': '1' });
  assert.equal(quiet(() => main(['check', '--base', fixed, '--head', noNote], r.dir)), 1, 'a quoted enclave path still needs a note');
});

test('withdraw --run-id removes only that run\'s own pre-accept', () => {
  const r = repo();
  r.commit('base', { 'attestation/published-pcr.json': JSON.stringify(record(), null, 2) + '\n' });
  const pending = preAccept(record(), hex('b')).record;
  r.write('attestation/published-pcr.json', JSON.stringify(pending, null, 2) + '\n');
  r.g('commit', '-q', '-am', `Pre-accept PCR0 bbbbbbbb (src 1234567)\n\nEnclave-Release-Run: 77`);
  assert.equal(ownPreAccept(r.dir, hex('b'), '77'), true);
  assert.equal(ownPreAccept(r.dir, hex('b'), '78'), false, 'another run');
  const quiet = (fn) => {
    const err = console.error;
    const log = console.log;
    console.error = () => {};
    console.log = () => {};
    try {
      return fn();
    } finally {
      console.error = err;
      console.log = log;
    }
  };
  // An emergency edit lands on main after the pre-accept and keeps the entry.
  r.write('attestation/published-pcr.json', JSON.stringify({ ...pending, note: 'emergency' }, null, 2) + '\n');
  r.g('commit', '-q', '-am', 'Emergency record edit (#99)');
  assert.equal(quiet(() => main(['withdraw', '--pcr0', hex('b'), '--run-id', '77'], r.dir)), 1, 'refused: no longer this run\'s entry');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, 'attestation/published-pcr.json'), 'utf8')).accepted_pcr0, pending.accepted_pcr0);
  r.g('reset', '-q', '--hard', 'HEAD~1');
  assert.equal(quiet(() => main(['withdraw', '--pcr0', hex('b'), '--run-id', '77'], r.dir)), 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.dir, 'attestation/published-pcr.json'), 'utf8')).accepted_pcr0, record().accepted_pcr0);
});

// ---------------------------------------------------------------- the agent hook

function hookRepo() {
  const r = repo();
  fs.mkdirSync(path.join(r.dir, '.github/workflows'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, '.github/workflows/enclave-build.yml'), path.join(r.dir, '.github/workflows/enclave-build.yml'));
  r.commit('base', { 'enclave/src/a.mjs': '1', 'README.md': 'r', 'release-notes/pending/.gitkeep': '' });
  r.g('checkout', '-q', '-b', 'change');
  const push = (command = 'git push -u origin HEAD') => hookDecision({ tool_name: 'Bash', tool_input: { command }, cwd: r.dir });
  return { ...r, push };
}

test('the hook blocks only commands that push, whatever Claude Code starts it for', () => {
  const r = hookRepo();
  r.commit('change a', { 'enclave/src/a.mjs': '2' });
  for (const command of ['git push', 'git -C . push', 'git -C . push origin change', 'git -c core.quotepath=off push', 'git add -A && git commit -m x && git push --force-with-lease', 'cd sub; git push', 'git commit -m x\ngit push']) {
    assert.equal(r.push(command).code, 2, command);
  }
  // Claude Code started the hook for this command in a live session (it could
  // not parse the heredoc): the agent was writing its note, and must not be
  // blocked for it.
  const writingTheNote = `node scripts/release-note.mjs new a && cat > release-notes/pending/a.md <<'EOF'\n---\nheading: a\n---\nEOF\nnode scripts/release-note.mjs check && git add -A && git commit -q -m "note" && git status -sb`;
  for (const command of [writingTheNote, 'git status', 'git log -1', 'gh pr view 568', "git log --grep='git push'", 'echo "then git push"']) {
    assert.equal(r.push(command).code, 0, command);
  }
  const never = () => {
    throw new Error('the check must not run');
  };
  assert.deepEqual(hookDecision({ tool_name: 'Bash', tool_input: {} }, never), { code: 0 });
  assert.deepEqual(hookDecision(null, never), { code: 0 });
});

test('the hook blocks a push of enclave code until the branch has a valid note', () => {
  const r = hookRepo();
  assert.equal(r.push().code, 0, 'nothing changed yet');
  r.commit('docs', { 'README.md': 'r2' });
  assert.equal(r.push().code, 0, 'no enclave code changed');

  r.commit('change a', { 'enclave/src/a.mjs': '2' });
  const d = r.push();
  assert.equal(d.code, 2);
  assert.match(d.message, /Blocked by the release-note hook/);
  assert.match(d.message, /enclave\/src\/a\.mjs/);
  assert.match(d.message, /release-notes\/README\.md/);

  // Written but not committed yet passes: agents often commit and push in
  // one command (`git add -A && git commit … && git push`), which the hook
  // sees before the commit runs. A push that leaves the note behind is
  // caught by CI.
  r.write('release-notes/pending/a.md', note('a changes'));
  assert.equal(r.push().code, 0);
  r.g('add', '-A');
  r.g('commit', '-q', '-m', 'note');
  assert.equal(r.push().code, 0);

  r.commit('break the note', { 'release-notes/pending/a.md': '---\nheading: TODO\n---\n' });
  assert.equal(r.push().code, 2, 'an invalid note blocks too');
});

test('the hook leaves the record rule to CI, where the label can lift it', () => {
  const r = hookRepo();
  r.commit('emergency', { 'attestation/published-pcr.json': '{}\n' });
  assert.equal(r.push().code, 0);
});

test('the hook command exits 2 with the reason on stderr, and 0 when it cannot decide', () => {
  const r = hookRepo();
  r.commit('change a', { 'enclave/src/a.mjs': '2' });
  const script = path.join(ROOT, 'scripts/release-note.mjs');
  const run = (stdin, cwd = os.tmpdir()) => spawnSync('node', [script, 'hook'], { cwd, input: stdin, encoding: 'utf8' });
  const push = (cwd) => JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push' }, cwd });
  const blocked = run(push(r.dir));
  assert.equal(blocked.status, 2);
  assert.match(blocked.stderr, /Release note missing/);
  assert.equal(run('not json', r.dir).status, 0, 'unreadable input');
  assert.equal(run(push(os.tmpdir())).status, 0, 'not a git repository');
  fs.rmSync(path.join(r.dir, 'release-notes'), { recursive: true });
  assert.equal(run(push(r.dir)).status, 0, 'a branch from before release notes');
  r.g('checkout', '-q', '--', 'release-notes');
  fs.rmSync(path.join(r.dir, '.github'), { recursive: true });
  const broken = run(push(r.dir));
  assert.equal(broken.status, 0, 'a failure of the hook itself lets the push through');
  assert.match(broken.stderr, /release-note hook skipped/);
});

test('the hook settings start it only for git push, and every one runs the hook', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8'));
  const hooks = settings.hooks.PreToolUse.flatMap((m) => (m.matcher === 'Bash' ? m.hooks : []));
  assert.deepEqual(hooks.map((h) => h.if).sort(), ['Bash(git * push *)', 'Bash(git * push)', 'Bash(git push *)']);
  for (const h of hooks) assert.equal(h.command, 'node "$CLAUDE_PROJECT_DIR/scripts/release-note.mjs" hook');
});

// release-commit.sh against a local "GitHub": a bare repository as main.
function releaseRepo() {
  // A space in the path, so the commands built from it must quote it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rn commit-'));
  const remote = path.join(root, 'remote.git');
  const work = path.join(root, 'work');
  const other = path.join(root, 'other');
  const env = { ...process.env, GH_TOKEN: 't', GITHUB_REPOSITORY: 'o/r', RELEASE_REMOTE: remote, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' };
  const run = (cwd, cmd, args, extra = {}) => execFileSync(cmd, args, { cwd, env: { ...env, ...extra }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const g = (cwd, ...args) => run(cwd, 'git', args).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  const put = (dir, file, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  };
  for (const f of ['scripts/check-drift.py', 'scripts/release-note.mjs', 'scripts/release-commit.sh', '.github/workflows/enclave-build.yml']) {
    put(work, f, fs.readFileSync(path.join(ROOT, f), 'utf8'));
  }
  return { root, remote, work, other, run, g, put };
}

test('release-commit.sh re-runs a publish on the new main instead of rebasing a stale one', () => {
  const t = releaseRepo();
  const { work, other, g, put, run, remote } = t;
  put(work, 'enclave/src/a.mjs', '1');
  put(work, 'release-notes/pending/.gitkeep', '');
  put(work, 'attestation/PUBLISHED_PCR.md', '# P\n\n## v0.100.0 (2026-12-10) — old\n');
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'base');
  const base = g(work, 'rev-parse', 'HEAD');
  const rec = preAccept({ ...record(), current: { ...record().current, source_commit: base.slice(0, 7) } }, hex('b')).record;
  put(work, 'attestation/published-pcr.json', JSON.stringify(rec, null, 2) + '\n');
  put(work, 'enclave/src/a.mjs', '2');
  put(work, 'release-notes/pending/a.md', note('feature a'));
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'Feature A (#10)');
  const source = g(work, 'rev-parse', 'HEAD');
  g(work, 'push', '-q', remote, 'HEAD:main');

  // The publish is computed on this checkout: a.md is unchanged since the
  // source, so it is consumed (deleted).
  const pcrFile = path.join(t.root, 'PCR.json');
  fs.writeFileSync(pcrFile, JSON.stringify({ PCR0: hex('b'), PCR1: hex('1'), PCR2: hex('3') }));
  // Paths are single-quoted: the command is run through a shell, and a
  // temporary directory may contain spaces.
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  const publish = `node scripts/release-note.mjs publish --source ${source} --pcr-json ${q(pcrFile)} --build-run 1 --cutover-run 2 --cutover-date 2026-12-11 --refresh-run 3 --window-start 2026-12-11T10:00:00Z --window-end 2026-12-11T10:30:00Z --out-message ${q(path.join(t.root, 'msg.txt'))}`;
  run(work, 'bash', ['-c', publish]);
  assert.ok(!fs.existsSync(path.join(work, 'release-notes/pending/a.md')));

  // Meanwhile a pull request merges an edit of that note into main.
  execFileSync('git', ['clone', '-q', remote, other]);
  put(other, 'release-notes/pending/a.md', note('feature a, extended'));
  g(other, 'commit', '-q', '-am', 'Extend A (#11)');
  g(other, 'push', '-q', 'origin', 'HEAD:main');

  // Without a regenerate command the stale publish does not apply: the
  // rebase stops on the modify/delete conflict, is aborted, nothing pushed.
  const before = g(other, 'rev-parse', 'HEAD');
  assert.throws(
    () => run(work, 'bash', ['scripts/release-commit.sh', 'Publish (stale)']),
    (err) => err.status === 1 && err.stdout.includes('rebase conflict'),
  );
  assert.equal(g(work, 'ls-remote', remote, 'refs/heads/main').split('\t')[0], before);
  assert.ok(!fs.existsSync(path.join(work, '.git/rebase-merge')) && !fs.existsSync(path.join(work, '.git/rebase-apply')), 'the rebase was aborted');

  // With it, the publish is made again on the new main: the edited note is
  // kept (it changed after the source), the entry still prints the source text.
  g(work, 'reset', '-q', '--hard', source);
  run(work, 'bash', ['-c', publish]);
  run(work, 'bash', ['scripts/release-commit.sh', fs.readFileSync(path.join(t.root, 'msg.txt'), 'utf8').trim()], {
    RELEASE_REGENERATE: publish,
    RELEASE_MESSAGE_FILE: path.join(t.root, 'msg.txt'),
  });
  g(other, 'pull', '-q', '--ff-only', 'origin', 'main');
  assert.equal(fs.readFileSync(path.join(other, 'release-notes/pending/a.md'), 'utf8'), note('feature a, extended'));
  const history = fs.readFileSync(path.join(other, 'attestation/PUBLISHED_PCR.md'), 'utf8');
  assert.match(history, /— Feature a \(#10\)\n/);
  assert.ok(!history.includes('extended'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(other, 'attestation/published-pcr.json'), 'utf8')).current.pcr0, hex('b'));
  assert.equal(g(other, 'log', '-1', '--format=%P').split(' ').length, 1, 'a plain commit on top of main');
});
