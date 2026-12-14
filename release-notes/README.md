# Release notes

Every pull request that changes enclave code adds one note here, in
`release-notes/pending/`. When a maintainer runs the **Enclave release**
workflow, the notes of everything that release contains become **one** entry
in [`attestation/PUBLISHED_PCR.md`](../attestation/PUBLISHED_PCR.md), and the
notes are deleted. So the history keeps one entry per measurement, in the
style it has always had, and nobody writes it after the fact.

"Enclave code" is anything that ends up in the image and so changes its
measurement: the `paths:` list in
[`.github/workflows/enclave-build.yml`](../.github/workflows/enclave-build.yml)
(`enclave/src/`, `enclave/boot.sh`, `enclave/Dockerfile`,
`enclave/package*.json`, `enclave/attest/`, `enclave/kmstool/`,
`scripts/build-enclave.sh`, …). A dependency bump in `enclave/` counts.

## Adding a note

```bash
node scripts/release-note.mjs new <short-name>   # creates release-notes/pending/<short-name>.md
# replace the TODO lines
node scripts/release-note.mjs check              # must print "ok"
```

Agents do not have to remember this. The Claude Code hook in
`.claude/settings.json` runs the same `check` before every `git push` (Claude
Code starts it for nothing else) and blocks the push until a valid note is
there; the reason it prints says what to write. The `release-note` check runs
it again on every pull request and fails one that got past the hook. Both
validate only the notes a change adds or edits. If a note is missing or
invalid anyway, the release uses the pull request's title and its preview
says so.

If your change alters something a pending note already describes (merged but
not released yet), **edit that note** instead of adding another, so the entry
does not contradict itself. Your pull request is then credited beside the
note's own in the heading (`… (#548, #560)`).

A release prints every note as it was at the commit it releases, which is
what its preview showed. A note deleted or renamed on `main` after that
commit is still printed. If a note is edited after that commit (your pull
request merged while a release was already built), the release prints the
earlier version and keeps the note, with your edit, pending for the next
release. That release's preview flags it; trim the part it already published
from the note right after it, because the next preview cannot tell which
part that was.

## Format

```markdown
---
heading: title requests are served from an allow-list of the body
backend: Backend counterpart: PayPerQ/horse-power#1493.
privacy: changes
---
- A chat-completions request carrying `x-ppq-intent: title` is rebuilt before measure and authorize: … Every other member of the body is discarded.
- `x-ppq-intent` reaches `/enclave/authorize` from chat completions only. …
```

| Field | What to write |
|---|---|
| `heading` | One line saying what changed, as it should read in the entry's title. Start lowercase unless it begins with a name or code (`GPT turns on…`, `ElevenLabs speech: …`). No PR number (added for you) and no final period |
| `backend` | `none`, or one sentence about the horse-power side: `Backend counterpart: PayPerQ/horse-power#1513.` when there is a matching change, `Backend prerequisite: …` when it must ship first. Not printed on its own; it goes in the entry's "Built on" line |
| `privacy` | `changes` if the change affects what leaves the enclave or who receives it (a new field in a settle, trace or authorize call, a new provider or moderator), otherwise `no change`. Not printed; it makes the release preview flag your note for the maintainer who releases |
| bullets | Everything after the second `---`: the lines exactly as they should appear in the entry. Each starts with `- `; sub-bullets with `  - ` |

## Style

The history is a public record that people read to decide whether to trust the
enclave, so the bullets follow the conventions of the entries before them:

- **Say what changes for a caller or for horse-power**, in plain English and the
  present tense: "is now admitted", "no longer forwards", "is dropped before the
  request leaves". One line per bullet.
- **Name code in backticks**: fields, headers, routes, models
  (`x-ppq-intent`, `/v1/messages`, `max_tokens`, `google/*`).
- **State the privacy effect whenever there is one**, in the bullet itself:
  "No request content is involved; the memory holds a credential fingerprint
  and a deadline." or "**This adds a recipient for those requests**: OpenAI
  would not otherwise see them."
- **Only what is true when you merge.** Not "promoted after this cutover" or
  "off in production at publication": you cannot know those yet.
- The PR number is optional in bullets (`(#548)`); it is never needed in the
  heading.

## How notes become an entry

Two notes, #548's and #550's, released together became v0.97.0:

```markdown
## v0.97.0 (2026-12-04) — Tool results on `/v1/messages` may carry an image, a PDF or a tool reference (#548); title requests are served from an allow-list of the body (#550)

- `/v1/messages`: an image, a PDF or a tool reference inside a tool result is admitted on Anthropic's wire (#548).
- A chat-completions request carrying `x-ppq-intent: title` is rebuilt before measure and authorize: …
- `x-ppq-intent` reaches `/enclave/authorize` from chat completions only. …
- Built on v0.96.0 (`d09a3c0`) with #548 and #550. Backend counterpart of #550: PayPerQ/horse-power#1493.

| | |
|---|---|
| PCR0 | `70d4ee7a…` |
| … | the measurements, source commit, build, cutover and fleet refresh runs, and the measurement it replaced |
```

- **Heading:** the version, the date, and each note's `heading` with its PR
  number, joined with `; ` in merge order.
- **Bullets:** each note's bullets, in merge order. A note from a pull request
  that changed no enclave code is optional; if there is one, its bullets come
  last and it is not counted in the heading or the "Built on" line.
- **"Built on" line:** the previous version, the pull requests, then the
  `backend` sentences ("No backend prerequisite." when every note says `none`;
  "Backend counterpart of #N: …" when the release has several pull requests).
- **Table:** filled in from the build, cutover and fleet refresh runs.

The rules live in `renderEntry` in
[`scripts/release-note.mjs`](../scripts/release-note.mjs); the ten releases
before it existed are its test fixtures
([`scripts/fixtures/release-notes/`](../scripts/fixtures/release-notes/)), so
a change to the wording shows up as a failing test.

## More examples

A one-bullet note with no backend change (v0.100.0, #562):

```markdown
---
heading: GPT turns on the direct routes ask for and relay reasoning summaries
backend: none
privacy: no change
---
- GPT turns on the openai, azure and bedrock routes ask for `reasoning.summary: 'auto'` and relay the summary as `reasoning` and `reasoning_details`, the shape OpenRouter sends.
```

A privacy change (v0.98.0, #555):

```markdown
---
heading: lab moderation may screen requests bound for Google's models, using OpenAI's moderation endpoint
backend: Backend counterpart: PayPerQ/horse-power#1513.
privacy: changes
---
- `MODERATOR_LABS` now lists `google` beside `openai` for the `openai-moderation` moderator. When horse-power turns the Google policy on, the intent-bearing parts of a request bound for a `google/*` model (the open-weight `gemma` family excepted) are sent to OpenAI's moderation endpoint. **This adds a recipient for those requests**: OpenAI would not otherwise see them. …
- A request that may reach more than one listed lab (Auto Router, fallback lists) is screened once: a policy in `enforce` is applied before one in `observe`, and among equals horse-power's order decides.
```
