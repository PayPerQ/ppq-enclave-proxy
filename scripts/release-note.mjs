#!/usr/bin/env node
// Release notes for the enclave: one note per pull request that changes
// enclave code, one history entry per release.
//
// A note is a file in release-notes/pending/, merged with the code it
// describes. The Enclave release workflow turns every pending note into one
// entry in attestation/PUBLISHED_PCR.md and deletes them, so the history keeps
// one entry per measurement, written the way the hand-written entries were.
// Nothing here calls a model or needs a secret: it orders, joins and formats.
// The format and examples are in release-notes/README.md.
//
//   new [name]                 create release-notes/pending/<name>.md
//   check                      validate this branch (what CI runs on every PR)
//     [--base <sha> --head <sha>] [--allow-record-edit]
//   hook                       Claude Code hook, started before `git push`: runs
//                              `check` and blocks the push while it fails
//   latest-source [rev]        newest first-parent commit of rev (HEAD) that changes enclave code
//   preview  --source <sha> --pcr-json <file> --build-run <id>
//   pre-accept --pcr0 <hex>    list a measurement ahead of `current`
//   withdraw --pcr0 <hex> [--run-id <id>]
//                              remove a pending measurement again (only that
//                              run's own pre-accept, with --run-id)
//   status --pcr0 <hex>        prints current, pending or unknown
//   publish  --source <sha> --pcr-json <file> --build-run <id>
//            --cutover-run <id> --cutover-date <YYYY-MM-DD> --refresh-run <id>
//            --window-start <ISO time> --window-end <ISO time> [--out-message <file>]
//
// Stdlib only, so it runs on a bare runner and on any agent's machine.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const NOTES_DIR = 'release-notes/pending';
export const RECORD = 'attestation/published-pcr.json';
export const HISTORY = 'attestation/PUBLISHED_PCR.md';
export const BUILD_WORKFLOW = '.github/workflows/enclave-build.yml';
export const RECORD_LABEL = 'manual-record-edit';
const GUIDE = 'release-notes/README.md';
const FIELDS = ['heading', 'backend', 'privacy'];
const PRIVACY = ['no change', 'changes'];
const NOTE_NAME = /^[a-z0-9][a-z0-9-]*\.md$/;
const PLACEHOLDER = /\b(TODO|TBD|FIXME)\b/;
const PCR0 = /^[0-9a-f]{96}$/;

// ---------------------------------------------------------------- helpers

export function git(args, cwd = process.cwd()) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function gitOk(args, cwd) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}

/** The build workflow's `paths:` filter, spelled like check-drift.py's
 * MEASURED (`enclave/src/**` -> `enclave/src/`). Reading the build trigger
 * itself means this list cannot drift from what rebuilds the image, and
 * check-drift.py already enforces that the trigger matches the Dockerfile. */
export function measuredPatterns(workflowText) {
  const out = [];
  let inPaths = false;
  for (const raw of workflowText.split('\n')) {
    if (!inPaths) {
      if (raw.trim() === 'paths:') inPaths = true;
      continue;
    }
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!line.startsWith('- ')) break;
    let entry = line.slice(2).trim().replace(/^['"]|['"]$/g, '');
    if (entry.endsWith('/**')) entry = entry.slice(0, -2);
    out.push(entry);
  }
  if (!out.length) throw new Error(`no paths: filter found in ${BUILD_WORKFLOW}`);
  return out;
}

export function isMeasured(file, patterns) {
  return patterns.some((p) => (p.endsWith('/') ? file.startsWith(p) : file === p));
}

function readPatterns(cwd) {
  return measuredPatterns(fs.readFileSync(path.join(cwd, BUILD_WORKFLOW), 'utf8'));
}

// ---------------------------------------------------------------- notes

/** Split a note into its fields and its bullets. */
export function parseNote(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[0] !== '---') return { error: 'must start with a line containing only ---' };
  const end = lines.indexOf('---', 1);
  if (end === -1) return { error: 'the field block is not closed by a line containing only ---' };
  const fields = {};
  const problems = [];
  for (const line of lines.slice(1, end)) {
    const m = line.match(/^([a-z]+):\s*(.*)$/);
    if (!m) {
      problems.push(`cannot read the field line "${line}" (expected "name: value")`);
      continue;
    }
    fields[m[1]] = m[2].trim();
  }
  const body = lines.slice(end + 1).join('\n').replace(/^\n+|\s+$/g, '');
  return { fields, body, problems };
}

/** Everything wrong with one note, as messages that say how to fix it. */
export function validateNote(file, text) {
  const errors = [];
  const name = path.posix.basename(file);
  if (!NOTE_NAME.test(name)) {
    errors.push(`file name "${name}" must be lowercase letters, digits and dashes, ending in .md`);
  }
  const note = parseNote(text);
  if (note.error) return [...errors, note.error];
  errors.push(...note.problems);
  const { fields, body } = note;
  for (const key of Object.keys(fields)) {
    if (!FIELDS.includes(key)) errors.push(`unknown field "${key}" (allowed: ${FIELDS.join(', ')})`);
  }
  for (const key of FIELDS) {
    if (!fields[key]) errors.push(`missing field "${key}:"`);
  }
  const heading = fields.heading || '';
  if (heading) {
    if (PLACEHOLDER.test(heading)) errors.push('heading still holds the TODO placeholder');
    if (/\.$/.test(heading)) errors.push('heading must not end with a period');
    if (/\(#\d+\)/.test(heading)) errors.push('heading must not include the PR number; it is added automatically');
  }
  const backend = fields.backend || '';
  if (backend && backend !== 'none') {
    if (PLACEHOLDER.test(backend)) errors.push('backend still holds the TODO placeholder');
    if (!/^[A-Z]/.test(backend) || !/\.$/.test(backend)) {
      errors.push('backend must be "none" or one sentence ending with a period, e.g. "Backend counterpart: PayPerQ/horse-power#1513."');
    }
  }
  if (fields.privacy && !PRIVACY.includes(fields.privacy)) {
    errors.push(`privacy must be "no change" or "changes" (got "${fields.privacy}")`);
  }
  if (!body) {
    errors.push('no bullets: add at least one line starting with "- "');
  } else {
    if (PLACEHOLDER.test(body)) errors.push('a bullet still holds the TODO placeholder');
    if (!/^- \S/.test(body)) errors.push('the bullets must start with a line beginning "- "');
    for (const line of body.split('\n')) {
      if (line.trim() && !/^- \S/.test(line) && !/^ {2,}- \S/.test(line)) {
        errors.push(`"${line.slice(0, 60)}" is not a bullet: every line starts with "- " (or "  - " for a sub-bullet)`);
      }
    }
  }
  return errors;
}

const TEMPLATE = `---
heading: TODO one line saying what changed, starting lowercase unless it begins with a name
backend: none
privacy: no change
---
- TODO what changes, in plain English, one line per bullet.
`;

function cmdNew(args, cwd) {
  let name = args._[0];
  if (!name) {
    name = (gitOk(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) || 'change').trim().split('/').pop();
  }
  name = name.toLowerCase().replace(/\.md$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  if (!name) name = 'change';
  const file = path.join(cwd, NOTES_DIR, `${name}.md`);
  if (fs.existsSync(file)) {
    console.error(`${NOTES_DIR}/${name}.md already exists; edit it instead.`);
    return 1;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, TEMPLATE);
  console.log(`Created ${NOTES_DIR}/${name}.md`);
  console.log(`Replace the TODO lines (format and examples: ${GUIDE}), then run:`);
  console.log('  node scripts/release-note.mjs check');
  return 0;
}

// ---------------------------------------------------------------- check

// Paths are read NUL-delimited (-z) everywhere: Git quotes and escapes a
// path with unusual characters otherwise ("enclave/src/caf\303\251.mjs"), and
// the quoted form would not match the measured paths.
function parseNameStatus(text) {
  const parts = text.split('\0');
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) out.push({ status: parts[i][0], file: parts[i + 1] });
  return out;
}

const splitZ = (text) => text.split('\0').filter(Boolean);

/** The pull-request rule, as a pure function of what changed.
 * changes: [{status: 'A'|'M'|'D', file}]; notes: {path: text} for the notes
 * the change adds or edits; editsHistoryEntries: whether PUBLISHED_PCR.md
 * gains or loses a "## v" heading (deleting the file loses them all). Only the notes a change touches are validated: a broken
 * note already on main must not block unrelated work (the release falls back
 * to the PR title for it and says so). */
export function checkChanges({ changes, notes, patterns, allowRecordEdit = false, editsHistoryEntries = false }) {
  const errors = [];
  const enclave = changes.filter((c) => isMeasured(c.file, patterns)).map((c) => c.file);
  const touchedNotes = changes.filter(
    (c) => c.file.startsWith(`${NOTES_DIR}/`) && c.status !== 'D' && !c.file.endsWith('/.gitkeep'),
  );
  if (enclave.length && !touchedNotes.length) {
    errors.push(
      [
        'Release note missing.',
        'This change touches enclave code:',
        ...enclave.slice(0, 10).map((f) => `  ${f}`),
        ...(enclave.length > 10 ? [`  … and ${enclave.length - 10} more`] : []),
        'Every change to enclave code changes the enclave measurement, so it needs a note',
        'for the next release history entry. Fix:',
        '  1. node scripts/release-note.mjs new <short-name>',
        `  2. Replace the TODO lines in ${NOTES_DIR}/<short-name>.md`,
        '     (if your change alters what an existing pending note says, edit that note instead)',
        '  3. node scripts/release-note.mjs check',
        `Format and examples: ${GUIDE}`,
      ].join('\n'),
    );
  }
  for (const file of touchedNotes.map((c) => c.file).filter((f) => f.endsWith('.md'))) {
    const problems = validateNote(file, notes[file] ?? '');
    if (problems.length) {
      errors.push([`${file} is not a valid release note:`, ...problems.map((p) => `  - ${p}`), `Format and examples: ${GUIDE}`].join('\n'));
    }
  }
  const strays = changes.filter(
    (c) => c.file.startsWith(`${NOTES_DIR}/`) && c.status !== 'D' && !c.file.endsWith('.md') && !c.file.endsWith('/.gitkeep'),
  );
  for (const s of strays) errors.push(`${s.file}: only .md release notes belong in ${NOTES_DIR}/`);
  if (!allowRecordEdit) {
    const why = [
      'The Enclave release workflow writes the published record and its history; pull requests do not',
      '(no pre-accept or publish PRs any more). Revert this file. If this is a deliberate emergency',
      `edit, add the label "${RECORD_LABEL}" to the pull request.`,
    ];
    if (changes.some((c) => c.file === RECORD)) errors.push([`${RECORD} is edited by hand.`, ...why].join('\n'));
    if (editsHistoryEntries || changes.some((c) => c.file === HISTORY && c.status === 'D')) {
      errors.push([`${HISTORY} gains or loses a release entry by hand.`, ...why].join('\n'));
    }
  }
  return { errors, enclave, touchedNotes: touchedNotes.map((c) => c.file) };
}

/** What `check` decides, without printing: the pull-request rule applied to
 * --base...--head (as CI and the agent hook do), or to this branch's committed
 * and uncommitted work since it left main. */
function gatherCheck(args, cwd) {
  const patterns = readPatterns(cwd);
  let changes;
  let historyDiff;
  let readNote;
  if (args.base && args.head) {
    // CI: compare the pull request's head with where it forked from main.
    const range = `${args.base}...${args.head}`;
    changes = parseNameStatus(git(['diff', '-z', '--name-status', '--no-renames', range], cwd));
    historyDiff = git(['diff', range, '--', HISTORY], cwd);
    readNote = (f) => git(['show', `${args.head}:${f}`], cwd);
  } else {
    // Local: committed and uncommitted work since this branch left main.
    const upstream = gitOk(['rev-parse', '--verify', '-q', 'origin/main'], cwd) ? 'origin/main' : 'main';
    const base = git(['merge-base', upstream, 'HEAD'], cwd).trim();
    changes = parseNameStatus(git(['diff', '-z', '--name-status', '--no-renames', base], cwd));
    for (const f of splitZ(git(['ls-files', '-z', '--others', '--exclude-standard'], cwd))) {
      changes.push({ status: 'A', file: f });
    }
    historyDiff = git(['diff', base, '--', HISTORY], cwd);
    readNote = (f) => fs.readFileSync(path.join(cwd, f), 'utf8');
  }
  const notes = {};
  for (const c of changes) {
    if (c.status !== 'D' && c.file.startsWith(`${NOTES_DIR}/`) && c.file.endsWith('.md')) notes[c.file] = readNote(c.file);
  }
  const editsHistoryEntries = historyDiff.split('\n').some((l) => l.startsWith('+## v') || l.startsWith('-## v'));
  return checkChanges({ changes, notes, patterns, allowRecordEdit: !!args['allow-record-edit'], editsHistoryEntries });
}

function cmdCheck(args, cwd) {
  const result = gatherCheck(args, cwd);
  const summary = [];
  if (result.errors.length) {
    for (const e of result.errors) {
      console.log(e);
      console.log();
      if (process.env.GITHUB_ACTIONS) console.log(`::error::${e.split('\n')[0]}`);
    }
    summary.push('## Release note: failed', '', ...result.errors.map((e) => '```\n' + e + '\n```'));
  } else if (result.enclave.length) {
    const msg = `ok: enclave code changed and the release note is valid (${result.touchedNotes.join(', ')})`;
    console.log(msg);
    summary.push('## Release note: ok', '', msg);
  } else {
    const msg = 'ok: no enclave code changed, so no release note is needed';
    console.log(msg);
    summary.push('## Release note: ok', '', msg);
  }
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary.join('\n') + '\n');
  return result.errors.length ? 1 : 0;
}

// ---------------------------------------------------------------- agent hook

// A `git push` where a command starts (the start, or after ; & | ( or a
// newline), also with options before the subcommand (`git -C dir push`).
// Text that only mentions it (`git log --grep='git push'`) does not count.
const GIT_PUSH = /(?:^|[;&|(\n])\s*git(?:\s+-[cC]\s+\S+)*\s+push\b/;

/** The Claude Code hook (.claude/settings.json), run before a `git push`. It
 * runs the same check an agent runs by hand: this branch's committed and
 * uncommitted work since it left main, so a note committed in the same command
 * as the push counts. A missing or invalid note blocks the push (exit 2) and
 * tells the agent what to write.
 *
 * The settings' `if` filters keep Claude Code from starting the hook for
 * ordinary commands, but Claude Code still starts it for a command it cannot
 * parse (a multi-line one with a heredoc, seen in a live session), so the
 * hook confirms the command pushes before it blocks anything.
 *
 * Anything that stops the hook itself lets the push through (exit 0): CI's
 * release-note check is the backstop, and a broken hook must not strand an
 * agent. The record rule is left to CI, where the manual-record-edit label can
 * lift it. */
export function hookDecision(input, run = (args, dir) => gatherCheck(args, dir)) {
  const command = input?.tool_input?.command;
  if (typeof command !== 'string' || !GIT_PUSH.test(command)) return { code: 0 };
  const root = gitOk(['rev-parse', '--show-toplevel'], input.cwd || process.cwd())?.trim();
  // Another repository, or this one before release notes existed.
  if (!root || !fs.existsSync(path.join(root, NOTES_DIR))) return { code: 0 };
  const result = run({ 'allow-record-edit': true }, root);
  if (!result.errors.length) return { code: 0 };
  return {
    code: 2,
    message: [
      'Blocked by the release-note hook (.claude/settings.json): this branch changes enclave code,',
      'so it needs a valid release note before it is pushed.',
      '',
      ...result.errors.flatMap((e) => [e, '']),
      'Write the note from what this branch changes (style and real examples: release-notes/README.md),',
      'commit it with the change, then push again. Do not work around this hook: CI runs the same check.',
    ].join('\n'),
  };
}

function cmdHook() {
  try {
    // Claude Code passes the tool call on stdin: the command and its cwd.
    const decision = hookDecision(JSON.parse(fs.readFileSync(0, 'utf8')));
    if (decision.message) console.error(decision.message);
    return decision.code;
  } catch (err) {
    console.error(`release-note hook skipped: ${err.message}`);
    return 0;
  }
}

// ---------------------------------------------------------------- release contents

function prOf(subject, body) {
  let m = subject.match(/^Merge pull request #(\d+)/);
  if (m) {
    const title = body.split('\n').map((l) => l.trim()).find(Boolean) || subject;
    return { ref: `#${m[1]}`, title };
  }
  m = subject.match(/\(#(\d+)\)\s*$/);
  if (m) return { ref: `#${m[1]}`, title: subject.replace(/\s*\(#\d+\)\s*$/, '').replace(/\s*\(#\d+\)\s*$/, '') };
  return null;
}

/** What a release contains: every first-parent commit since the previous
 * release's source commit, in merge order. A pull request that changed
 * enclave code is "measured" and goes in the heading and the "Built on" line;
 * any other pull request that added a note is a mention, listed after them.
 *
 * Every note is read as it was AT THE RELEASED COMMIT, never at `head`: an
 * edit merged after it describes code this release does not contain, and the
 * release preview was made from the same commit, so what gets published is
 * what was previewed.
 *
 * A note belongs to the first measured pull request in the range that added
 * or edited it (else to the pull request that added it, as a mention); every
 * other measured pull request that edited it is credited beside it in the
 * heading, so editing a pending note, as the README asks, is attributed.
 *
 * The notes in play are the ones present both at the released commit and at
 * `head`: a note merged after the released commit stays for the next release,
 * and a note a previous release already consumed is gone from `head`. Of
 * those, only notes unchanged since the released commit are `consumed`
 * (deleted by the publish); a note edited after it is `carried`: printed at
 * its released version and kept pending, so the later edit is not lost. */
export function collectRelease({ cwd = process.cwd(), prevSource, source, head = 'HEAD', patterns }) {
  // What the release prints is the notes as they were at the released commit:
  // that is what the preview showed and the maintainer released, so a later
  // change on main (an edit, a rename, a deletion) never drops or rewrites
  // it. The tree at `head` only decides what to delete: a note whose text is
  // still unchanged there, under any name, is consumed; one edited since stays
  // pending (carried).
  // A note a measured commit after the released one touched is carried even
  // if its text is back to the released one: that commit's change is not in
  // this release and needs the note.
  const pending = listNotes(cwd, source);
  const atHead = listNotes(cwd, head);
  const blob = (rev, f) => (gitOk(['rev-parse', `${rev}:${f}`], cwd) || '').trim();
  const released = new Set(pending.map((f) => blob(source, f)));
  const editedLater = new Set();
  for (const sha of git(['log', '--first-parent', '--format=%H', `${source}..${head}`], cwd).split('\n').filter(Boolean)) {
    const changes = parseNameStatus(git(['diff', '-z', '--name-status', '--no-renames', `${sha}^1`, sha], cwd));
    if (!changes.some((c) => isMeasured(c.file, patterns))) continue;
    for (const c of changes) if (c.status !== 'D' && c.file.startsWith(`${NOTES_DIR}/`)) editedLater.add(c.file);
  }
  const consumed = atHead.filter((f) => released.has(blob(head, f)) && !editedLater.has(f));
  const carried = pending.filter((f) => atHead.includes(f) && !consumed.includes(f));
  const inPlay = new Set(pending);
  const log = git(['log', '--first-parent', '--reverse', '--format=%H', `${prevSource}..${source}`], cwd).split('\n').filter(Boolean);
  const commits = log.map((sha) => {
    const subject = git(['log', '-1', '--format=%s', sha], cwd).trim();
    const body = git(['log', '-1', '--format=%b', sha], cwd);
    const changes = parseNameStatus(git(['diff', '-z', '--name-status', '--no-renames', `${sha}^1`, sha], cwd));
    const pr = prOf(subject, body) || { ref: `\`${sha.slice(0, 7)}\``, title: subject };
    return {
      ...pr,
      measured: changes.some((c) => isMeasured(c.file, patterns)),
      added: changes.filter((c) => c.status === 'A' && inPlay.has(c.file)).map((c) => c.file),
      touched: changes.filter((c) => (c.status === 'A' || c.status === 'M') && inPlay.has(c.file)).map((c) => c.file),
    };
  });
  const owner = new Map();
  for (const f of pending) {
    const c = commits.find((x) => x.measured && x.touched.includes(f)) || commits.find((x) => x.added.includes(f));
    if (c) owner.set(f, c);
  }
  // A note that is not valid as released is not printed: its pull request
  // falls back to its title, like one with no note, and the preview names the
  // file. It is still consumed or carried like any other note.
  const invalid = [];
  const read = (f) => {
    const text = git(['show', `${source}:${f}`], cwd);
    const problems = validateNote(f, text);
    if (problems.length) invalid.push({ file: f, problems });
    return problems.length ? null : { file: f, ...parseNote(text) };
  };
  const items = [];
  for (const c of commits) {
    const owned = pending.filter((f) => owner.get(f) === c);
    const edits = c.measured ? c.touched.filter((f) => owner.has(f) && owner.get(f) !== c) : [];
    if (!c.measured && !owned.length) continue;
    const notes = owned.flatMap((f) => {
      const note = read(f);
      if (!note) return [];
      const editors = commits.filter((x) => x !== c && x.measured && x.touched.includes(f)).map((x) => x.ref);
      return [{ ...note, refs: [c.ref, ...editors] }];
    });
    items.push({ ref: c.ref, title: c.title, measured: c.measured, notes, edits });
  }
  // A pending note no commit in the range added or edited (it predates the
  // range): still part of this release, as a mention, so nothing is silently
  // lost.
  for (const f of pending.filter((x) => !owner.has(x))) {
    const note = read(f);
    if (note) items.push({ ref: null, title: f, measured: false, notes: [note], edits: [] });
  }
  // An edit of another PR's note credits the editor only if that note is
  // printed; if it was invalid, the editor falls back to its title too.
  const printed = new Set(items.flatMap((i) => i.notes.map((n) => n.file)));
  for (const i of items) i.edits = i.edits.filter((f) => printed.has(f));
  return { items, consumed, carried, invalid };
}

function listNotes(cwd, rev) {
  return splitZ(gitOk(['ls-tree', '-r', '-z', '--name-only', rev, `${NOTES_DIR}/`], cwd) || '').filter((f) => f.endsWith('.md'));
}

// ---------------------------------------------------------------- the entry

export function bumpVersion(version) {
  const m = version.match(/^v(\d+)\.(\d+)\.(\d+)$/);
  if (!m) throw new Error(`cannot bump version "${version}"`);
  return `v${m[1]}.${Number(m[2]) + 1}.0`;
}

export function joinRefs(refs) {
  if (refs.length === 1) return `${refs[0]} alone`;
  return `${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]}`;
}

const andRefs = (refs) => (refs.length > 1 ? `${refs.slice(0, -1).join(', ')} and ${refs[refs.length - 1]}` : refs[0]);
const capitalize = (s) => (/^[a-z]/.test(s) ? s[0].toUpperCase() + s.slice(1) : s);
const hhmm = (iso) => iso.slice(11, 16);

/** One PUBLISHED_PCR.md entry, following the conventions of the entries
 * written by hand before this script existed. `run` is null for a preview. */
export function renderEntry({ record, items, source, pcr, date, buildRun, run }) {
  const prev = record.current;
  const version = bumpVersion(prev.version);
  const measured = items.filter((i) => i.measured);
  const mentions = items.filter((i) => !i.measured);

  const fragments = [];
  for (const item of measured) {
    if (item.notes.length) item.notes.forEach((n) => fragments.push(`${n.fields.heading} (${(n.refs || [item.ref]).join(', ')})`));
    // A pull request that only edited another's note is credited in that
    // note's fragment.
    else if (!item.edits?.length) fragments.push(`${item.title} (${item.ref})`);
  }
  const lines = [`## ${version} (${date}) — ${capitalize(fragments.join('; '))}`, ''];
  for (const item of [...measured, ...mentions]) item.notes.forEach((n) => n.body && lines.push(n.body));

  let closing = `- Built on ${prev.version} (\`${prev.source_commit}\`) with ${joinRefs(measured.map((i) => i.ref))}.`;
  const backends = measured.flatMap((i) => i.notes.map((n) => ({ ref: andRefs(n.refs || [i.ref]), text: n.fields.backend })));
  const everyNoted = measured.every((i) => i.notes.length || i.edits?.length);
  if (everyNoted && backends.length && backends.every((b) => b.text === 'none')) {
    closing += ' No backend prerequisite.';
  }
  for (const b of backends) {
    if (!b.text || b.text === 'none') continue;
    closing += ' ' + (measured.length > 1 ? b.text.replace(/^Backend (counterpart|prerequisite):/, `Backend $1 of ${b.ref}:`) : b.text);
  }
  lines.push(closing, '', '| | |', '|---|---|');
  for (const n of [0, 1, 2]) {
    const value = pcr[`PCR${n}`];
    lines.push(`| PCR${n} | \`${value}\`${value === prev[`pcr${n}`] ? ' (unchanged)' : ''} |`);
  }
  lines.push(`| Source | \`${source.slice(0, 7)}\` |`, `| Build | run ${buildRun} |`);
  if (run) {
    let window = `${hhmm(run.windowStart)}Z–${hhmm(run.windowEnd)}Z`;
    if (run.windowEnd.slice(0, 10) !== run.cutoverDate) window += ` on ${run.windowEnd.slice(0, 10)}`;
    lines.push(`| Cutover | run ${run.cutoverRun}; fleet refresh ${run.refreshRun}, Successful (${window}) |`);
  } else {
    lines.push('| Cutover | filled in by the release |');
  }
  lines.push(`| Previous | \`${prev.pcr0}\` (${prev.version}) pruned |`);
  return { version, text: lines.join('\n') + '\n' };
}

/** Put a new entry above the newest one. */
export function insertEntry(history, entry) {
  const at = history.search(/^## v/m);
  if (at === -1) throw new Error(`${HISTORY} has no "## v" entry to insert above`);
  return history.slice(0, at) + entry + '\n' + history.slice(at);
}

// ---------------------------------------------------------------- the record

export function recordStatus(record, pcr0) {
  if (record.current.pcr0 === pcr0) return 'current';
  if ((record.accepted_pcr0 || []).includes(pcr0)) return 'pending';
  return 'unknown';
}

/** List a measurement ahead of `current`. One pending measurement at a time:
 * deployed clients read only the first two entries (see check-drift.py). */
export function preAccept(record, pcr0) {
  const status = recordStatus(record, pcr0);
  if (status !== 'unknown') return { record, changed: false };
  const others = record.accepted_pcr0.filter((p) => p !== record.current.pcr0);
  if (others.length) {
    throw new Error(`another measurement is already pending (${others.map((p) => p.slice(0, 8)).join(', ')}); finish or withdraw that release first`);
  }
  return { record: { ...record, accepted_pcr0: [pcr0, ...record.accepted_pcr0] }, changed: true };
}

export function withdraw(record, pcr0) {
  if (recordStatus(record, pcr0) !== 'pending') return { record, changed: false };
  return { record: { ...record, accepted_pcr0: record.accepted_pcr0.filter((p) => p !== pcr0) }, changed: true };
}

export function publishRecord(record, { version, date, source, pcr }) {
  const { _comment, updated, current, accepted_pcr0, ...rest } = record;
  return {
    _comment,
    updated: date,
    current: { version, date, source_commit: source.slice(0, 7), pcr0: pcr.PCR0, pcr1: pcr.PCR1, pcr2: pcr.PCR2 },
    accepted_pcr0: [pcr.PCR0],
    ...rest,
  };
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');

function needPcr0(args) {
  const value = String(args.pcr0 || '').toLowerCase();
  if (!PCR0.test(value)) throw new Error('--pcr0 must be 96 lowercase hex characters');
  return value;
}

function readPcr(file) {
  const pcr = readJson(file);
  for (const k of ['PCR0', 'PCR1', 'PCR2']) if (!/^[0-9a-f]{96}$/.test(pcr[k] || '')) throw new Error(`${file}: ${k} missing or malformed`);
  return pcr;
}

function release(args, cwd, run) {
  const record = readJson(path.join(cwd, RECORD));
  const source = git(['rev-parse', args.source], cwd).trim();
  const prevSource = git(['rev-parse', record.current.source_commit], cwd).trim();
  const pcr = readPcr(args['pcr-json']);
  const { items, consumed, carried, invalid } = collectRelease({ cwd, prevSource, source, patterns: readPatterns(cwd) });
  if (!items.some((i) => i.measured)) throw new Error(`no enclave code changed between ${record.current.source_commit} and ${source.slice(0, 7)}`);
  const date = run ? run.windowEnd.slice(0, 10) : new Date().toISOString().slice(0, 10);
  const entry = renderEntry({ record, items, source, pcr, date, buildRun: args['build-run'], run });
  return { record, source, pcr, items, consumed, carried, invalid, entry, date };
}

function privacyWarnings(items) {
  return items.flatMap((i) => i.notes.filter((n) => n.fields.privacy === 'changes').map(() => i.ref || i.title));
}

function cmdPreview(args, cwd) {
  const r = release(args, cwd, null);
  const missing = r.items.filter((i) => i.measured && !i.notes.length && !i.edits?.length).map((i) => i.ref);
  const privacy = privacyWarnings(r.items);
  const out = [
    `## Release preview: ${r.entry.version}`,
    '',
    `Source \`${r.source.slice(0, 7)}\`, PCR0 \`${r.pcr.PCR0.slice(0, 8)}\`, replacing ${r.record.current.version} (\`${r.record.current.pcr0.slice(0, 8)}\`).`,
    '',
    ...(privacy.length ? [`**Privacy change** in ${privacy.join(', ')}: read those bullets before releasing (a dry run shows this preview and changes nothing).`, ''] : []),
    ...(r.invalid.length
      ? [`**Invalid release note**: ${r.invalid.map((i) => `\`${i.file}\` (${i.problems.join('; ')})`).join(', ')}. It is not printed.`, '']
      : []),
    ...(missing.length ? [`**No release note** for ${missing.join(', ')}: the entry uses the PR title instead.`, ''] : []),
    `Notes consumed: ${r.consumed.length ? r.consumed.map((f) => `\`${f}\``).join(', ') : 'none'}`,
    '',
    ...(r.carried.length
      ? [
          `**Edited after the released commit**: ${r.carried.map((f) => `\`${f}\``).join(', ')}. This entry prints the version at \`${r.source.slice(0, 7)}\`; the note stays pending with the later edit, so trim what this release already says before the next one.`,
          '',
        ]
      : []),
    'History entry this release will write:',
    '',
    '```markdown',
    r.entry.text.trimEnd(),
    '```',
  ];
  console.log(out.join('\n'));
  return 0;
}

function cmdPublish(args, cwd) {
  const pcr = readPcr(args['pcr-json']);
  const recordPath = path.join(cwd, RECORD);
  const status = recordStatus(readJson(recordPath), pcr.PCR0);
  if (status === 'current') {
    console.log(`PCR0 ${pcr.PCR0.slice(0, 8)} is already current; nothing to publish`);
    return 0;
  }
  if (status !== 'pending') throw new Error(`PCR0 ${pcr.PCR0.slice(0, 8)} is not in accepted_pcr0; refusing to publish it`);
  for (const k of ['cutover-run', 'cutover-date', 'refresh-run', 'window-start', 'window-end', 'build-run']) {
    if (!args[k]) throw new Error(`--${k} is required`);
  }
  const run = {
    cutoverRun: args['cutover-run'],
    cutoverDate: args['cutover-date'],
    refreshRun: args['refresh-run'],
    windowStart: args['window-start'],
    windowEnd: args['window-end'],
  };
  const r = release(args, cwd, run);
  const refs = r.items.filter((i) => i.measured).map((i) => i.ref).join(', ');
  const message = `Publish PCR0 ${pcr.PCR0.slice(0, 8)} as ${r.entry.version} and prune ${r.record.current.pcr0.slice(0, 8)} (${refs})`;
  // First, so a failure to write it leaves nothing published: a retry would
  // find the measurement current and have no message to commit with.
  if (args['out-message']) fs.writeFileSync(args['out-message'], message + '\n');
  const historyPath = path.join(cwd, HISTORY);
  fs.writeFileSync(historyPath, insertEntry(fs.readFileSync(historyPath, 'utf8'), r.entry.text));
  writeJson(recordPath, publishRecord(r.record, { version: r.entry.version, date: r.date, source: r.source, pcr }));
  for (const f of r.consumed) fs.unlinkSync(path.join(cwd, f));
  for (const f of r.carried) console.log(`kept ${f}: edited after ${r.source.slice(0, 7)}, so it stays pending for the next release`);
  console.log(message);
  return 0;
}

/** Whether the newest change to the record at HEAD is the pre-accept of
 * `pcr0` made by release run `runId` (its Enclave-Release-Run trailer). */
export function ownPreAccept(cwd, pcr0, runId) {
  const message = git(['log', '-1', '--format=%B', 'HEAD', '--', RECORD], cwd);
  const lines = message.split('\n');
  return lines[0].startsWith(`Pre-accept PCR0 ${pcr0.slice(0, 8)} `) && lines.some((l) => l.trim() === `Enclave-Release-Run: ${runId}`);
}

function cmdRecord(args, cwd, op) {
  const pcr0 = needPcr0(args);
  // A withdraw with --run-id removes only that run's own pre-accept. The
  // release workflow passes it on every attempt, including the one
  // release-commit.sh makes again on a main that moved, so an edit that
  // landed in between is never undone.
  if (args['run-id'] && !ownPreAccept(cwd, pcr0, String(args['run-id']))) {
    throw new Error(`the newest record change is not the pre-accept of ${pcr0.slice(0, 8)} by run ${args['run-id']}; not withdrawing`);
  }
  const file = path.join(cwd, RECORD);
  const { record, changed } = op(readJson(file), pcr0);
  if (changed) writeJson(file, record);
  console.log(changed ? 'changed' : 'unchanged');
  return 0;
}

/** The newest first-parent commit of `rev` whose change against its FIRST
 * parent touches enclave code. That is the merge itself for a merged pull
 * request: without --first-parent, a path-limited log walks into the merged
 * branch and returns the branch's last commit, which main never built. */
export function latestSource(cwd, rev = 'HEAD') {
  const specs = readPatterns(cwd).map((p) => p.replace(/\/$/, ''));
  const sha = git(['log', '--first-parent', '-1', '--format=%H', rev, '--', ...specs], cwd).trim();
  if (!sha) throw new Error(`no commit on ${rev} changes enclave code`);
  return sha;
}

function cmdLatestSource(args, cwd) {
  console.log(latestSource(cwd, args._[0] || 'HEAD'));
  return 0;
}

// ---------------------------------------------------------------- main

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else args[key] = argv[++i];
    } else args._.push(argv[i]);
  }
  return args;
}

export function main(argv, cwd = process.cwd()) {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  const commands = {
    new: () => cmdNew(args, cwd),
    check: () => cmdCheck(args, cwd),
    hook: () => cmdHook(),
    'latest-source': () => cmdLatestSource(args, cwd),
    preview: () => cmdPreview(args, cwd),
    publish: () => cmdPublish(args, cwd),
    'pre-accept': () => cmdRecord(args, cwd, preAccept),
    withdraw: () => cmdRecord(args, cwd, withdraw),
    status: () => (console.log(recordStatus(readJson(path.join(cwd, RECORD)), needPcr0(args))), 0),
  };
  if (!commands[command]) {
    console.error('usage: node scripts/release-note.mjs <new|check|hook|latest-source|preview|publish|pre-accept|withdraw|status> …');
    console.error(`See the top of this file and ${GUIDE}.`);
    return 2;
  }
  try {
    return commands[command]();
  } catch (err) {
    console.error(`error: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const root = gitOk(['rev-parse', '--show-toplevel'])?.trim() || process.cwd();
  process.exitCode = main(process.argv.slice(2), root);
}
