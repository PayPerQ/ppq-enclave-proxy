#!/usr/bin/env bash
# Commit what a release step changed under attestation/ and release-notes/,
# and push it to main as github-actions[bot]. Used by the Enclave release
# workflow for the pre-accept, the withdraw and the publish; nothing else.
#
# Why straight to main and not a pull request: these edits are mechanical, a
# maintainer approved the release that makes them, and a pull request opened
# with the workflow token never runs checks, so it could never be merged.
#
# The commit still passes the checks every pull request passes. main requires
# the `release-note` check, so the commit goes to a scratch branch first, the
# check and the record check run on it here, the result is recorded on that
# exact commit, and only then is the same commit pushed to main. A commit that
# fails is never pushed.
#
# If main moved meanwhile, the change is made again on the new main rather
# than rebased: RELEASE_REGENERATE is the command that made it (the
# pre-accept, withdraw or publish call), run again on a fresh checkout of
# main. A rebase would replay a stale result: a publish computed before a
# pull request edited a pending note would delete that edit, or stop on a
# modify/delete conflict. Without RELEASE_REGENERATE it rebases, and a
# conflict aborts the rebase and fails the step instead of pushing anything.
# RELEASE_MESSAGE_FILE, if set, is re-read for the message after each run.
#
# usage: GH_TOKEN=<workflow token> [RELEASE_REGENERATE=<command>]
#        [RELEASE_MESSAGE_FILE=<file>] bash scripts/release-commit.sh "<message>"
set -euo pipefail
MSG="${1:?usage: release-commit.sh <commit message>}"
REGENERATE="${RELEASE_REGENERATE:-}"
MESSAGE_FILE="${RELEASE_MESSAGE_FILE:-}"
: "${GH_TOKEN:?GH_TOKEN must be set}" "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY must be set}"
# RELEASE_REMOTE only exists so the script can be tested against a local repo.
REMOTE="${RELEASE_REMOTE:-https://x-access-token:${GH_TOKEN}@github.com/${GITHUB_REPOSITORY}.git}"
LOG="$(mktemp)"

git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'
git add -A attestation release-notes
if git diff --cached --quiet; then
  echo "nothing to commit"
  exit 0
fi
git commit -q -m "$MSG"

for attempt in 1 2 3 4 5; do
  SHA=$(git rev-parse HEAD)
  SCRATCH="release-bot/${SHA:0:12}"
  CONCLUSION=success
  {
    python3 scripts/check-drift.py --record-only &&
      node scripts/release-note.mjs check --base HEAD~1 --head HEAD --allow-record-edit
  } >"$LOG" 2>&1 || CONCLUSION=failure
  cat "$LOG"
  git push -q "$REMOTE" "HEAD:refs/heads/$SCRATCH"
  gh api "repos/$GITHUB_REPOSITORY/check-runs" -X POST \
    -f name=release-note -f head_sha="$SHA" -f status=completed -f conclusion="$CONCLUSION" \
    -f "output[title]=Release commit" -f "output[summary]=$(head -c 60000 "$LOG")" >/dev/null
  if [ "$CONCLUSION" != success ]; then
    git push -q "$REMOTE" --delete "$SCRATCH" || true
    echo "::error::the release commit failed its checks (log above); it was not pushed"
    exit 1
  fi
  if git push -q "$REMOTE" "HEAD:refs/heads/main"; then
    git push -q "$REMOTE" --delete "$SCRATCH" || true
    echo "pushed ${SHA:0:12} to main: $MSG"
    exit 0
  fi
  git push -q "$REMOTE" --delete "$SCRATCH" || true
  echo "main moved; rebasing and retrying (attempt $attempt of 5)"
  git fetch -q "$REMOTE" main
  if [ -n "$REGENERATE" ]; then
    git reset -q --hard FETCH_HEAD
    bash -c "$REGENERATE"
    [ -z "$MESSAGE_FILE" ] || MSG="$(cat "$MESSAGE_FILE")"
    git add -A attestation release-notes
    if git diff --cached --quiet; then
      echo "main already has this change; nothing to push"
      exit 0
    fi
    git commit -q -m "$MSG"
  elif ! git rebase -q FETCH_HEAD; then
    git rebase --abort || true
    echo "::error::the release commit no longer applies to main (rebase conflict); nothing was pushed"
    exit 1
  fi
done
echo "::error::could not push to main after 5 attempts"
exit 1
