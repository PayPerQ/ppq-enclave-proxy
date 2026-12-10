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
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  bumpVersion,
  checkChanges,
  collectRelease,
  insertEntry,
  joinRefs,
  main,
  measuredPatterns,
  parseNote,
  preAccept,
  publishRecord,
  recordStatus,
  renderEntry,
  validateNote,
  withdraw,
} from './release-note.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

test('every pending note is validated, not only the new one', () => {
  const r = checkChanges({ changes: [{ status: 'M', file: 'README.md' }], notes: { 'release-notes/pending/old.md': '---\nheading: x\n---\n- y\n' }, patterns: PATTERNS });
  fails(r, 'missing field "backend:"');
});

test('hand edits of the published record fail unless labelled', () => {
  const changes = [{ status: 'M', file: 'attestation/published-pcr.json' }];
  fails(checkChanges({ changes, notes: {}, patterns: PATTERNS }), 'manual-record-edit');
  ok(checkChanges({ changes, notes: {}, patterns: PATTERNS, allowRecordEdit: true }));
  fails(checkChanges({ changes: [{ status: 'M', file: 'attestation/PUBLISHED_PCR.md' }], notes: {}, patterns: PATTERNS, addsHistoryEntry: true }), 'gains a new release entry');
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
