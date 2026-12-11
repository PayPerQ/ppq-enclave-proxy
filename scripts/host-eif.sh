#!/usr/bin/env bash
# The enclave image a release swaps to and bakes, pinned on the build host.
#
# Runs ON the build host, as root over SSM. The release workflows send this
# file's contents with the command (gzip + base64, written to a temporary
# file and run from there, so nothing it runs can read the script from
# stdin), so the copy
# that runs is the one on main the release was approved from, not whatever the
# host's checkout last synced to.
#
# WHY THIS EXISTS
# ---------------
# Every build writes $CHECKOUT/build/ppq-enclave-proxy.eif in place, and the
# build workflow has its own concurrency group, so a merge during a release
# can replace that file at any moment: between the check of what was built and
# the swap (which can be many minutes apart, across the wait for clients), or
# while the fleet refresh takes its AMI. Swapping or baking from that path
# could start an image nobody approved, or one clients do not accept.
#
# So the swap never runs the build path. `stage` copies it once into a
# directory no build writes, measures the COPY, and keeps it only if it is the
# approved PCR0; the swap runs that copy, and re-measures it first. A mismatch
# exits before run-host.sh, which is what terminates the running enclave, so
# the service keeps running. Fleet boxes still boot the build path
# (scripts/fleet/boot-enclave.sh), so `bake-check` makes sure that path holds
# the running image (restoring it from the staged copy if a build replaced
# it, after staging that newer build so its own release can still use it)
# and prints a fingerprint, taken around a measurement of the same file, that
# the workflow compares again once the snapshot has started.
#
# usage:
#   host-eif.sh stage <pcr0> <eif> <dir>        prints the staged path; exit 3 on a mismatch
#   host-eif.sh bake-check [<pcr0>] <eif> <dir> prints "<pcr0> <fingerprint>"
#   host-eif.sh fingerprint <eif>               prints "<running pcr0> <fingerprint>"
#
# The fingerprint is inode, modification time, size and SHA-256: any rewrite
# of the file changes it, even one that ends with the same bytes.
set -euo pipefail

die() { echo "host-eif: $*" >&2; exit "${2:-1}"; }
measure() { nitro-cli describe-eif --eif-path "$1" 2>/dev/null | jq -r '.Measurements.PCR0 // empty' 2>/dev/null || true; }
running() {
  nitro-cli describe-enclaves 2>/dev/null \
    | jq -r 'if length > 0 and .[0].State == "RUNNING" then .[0].Measurements.PCR0 else "none" end' 2>/dev/null \
    || echo unreadable
}
fingerprint() {
  python3 - "$1" <<'PY'
import hashlib, os, sys
p = sys.argv[1]
st = os.stat(p)
h = hashlib.sha256()
with open(p, 'rb') as f:
    for chunk in iter(lambda: f.read(1 << 20), b''):
        h.update(chunk)
print(f"{st.st_ino}:{st.st_mtime_ns}:{st.st_size}:{h.hexdigest()}")
PY
}
is_pcr0() { [[ "$1" =~ ^[0-9a-f]{96}$ ]]; }

# Copy $1 next to $2 and move it into place only if the copy measures $3.
# Every step is checked here: callers run it as `copy_verified … || die`, and
# bash ignores errexit inside a function called that way.
copy_verified() {
  local src=$1 dest=$2 want=$3 tmp
  tmp=$(mktemp "$(dirname "$dest")/.eif.XXXXXX") || return 1
  if cp "$src" "$tmp" && [ "$(measure "$tmp")" = "$want" ] && chmod 444 "$tmp" && mv -f "$tmp" "$dest"; then
    return 0
  fi
  rm -f "$tmp"
  return 1
}

cmd=${1:-}
shift || true
case "$cmd" in
  stage)
    [ $# -eq 3 ] || die "usage: stage <pcr0> <eif> <dir>"
    want=$1 src=$2 dir=$3
    is_pcr0 "$want" || die "not a PCR0: '$want'"
    mkdir -p "$dir"
    chmod 700 "$dir"
    dest="$dir/$want.eif"
    # Idempotent: a retry re-measures the copy it staged before and never
    # looks at the build path again.
    if [ -s "$dest" ] && [ "$(measure "$dest")" = "$want" ]; then
      echo "$dest"
      exit 0
    fi
    [ -s "$src" ] || die "no EIF at $src" 3
    copy_verified "$src" "$dest" "$want" \
      || die "eif-refused: $src does not measure ${want:0:8}… (a later build replaced it?); nothing was swapped" 3
    # Keep the image just staged, the one running, and the two newest others
    # (a rollback target); each is ~260 MB.
    keep_running="$dir/$(running).eif"
    ls -1t "$dir"/*.eif 2>/dev/null | tail -n +4 | while read -r f; do
      [ "$f" = "$dest" ] || [ "$f" = "$keep_running" ] || rm -f "$f"
    done
    echo "$dest"
    ;;
  bake-check)
    if [ $# -eq 3 ]; then want=$1 eif=$2 dir=$3
    elif [ $# -eq 2 ]; then want="" eif=$1 dir=$2
    else die "usage: bake-check [<pcr0>] <eif> <dir>"; fi
    run=$(running)
    is_pcr0 "$run" || die "no RUNNING enclave with a readable measurement (got '$run'); refusing to bake"
    if [ -n "$want" ]; then
      is_pcr0 "$want" || die "not a PCR0: '$want'"
      [ "$run" = "$want" ] || die "the host runs ${run:0:8}…, not the release's ${want:0:8}…; refusing to bake"
    fi
    want=$run
    got=$(measure "$eif")
    if [ "$got" != "$want" ]; then
      staged="$dir/$want.eif"
      [ -s "$staged" ] && [ "$(measure "$staged")" = "$want" ] \
        || die "the EIF on disk is not the running enclave (${want:0:8}…) and there is no staged copy of it; a box booted from this AMI would run an image that is not accepted. Refusing to bake."
      # A later build wrote $eif: stage it first, so its own release finds it
      # there (stage never reads the build path again) instead of a rebuild.
      if is_pcr0 "$got" && [ ! -s "$dir/$got.eif" ]; then
        copy_verified "$eif" "$dir/$got.eif" "$got" || die "could not keep the newer build ${got:0:8}…"
      fi
      copy_verified "$staged" "$eif" "$want" || die "could not restore $eif from $staged"
      chmod 644 "$eif"
      echo "host-eif: restored $eif from the staged copy of ${want:0:8}… (build ${got:0:8}… kept in $dir)" >&2
    fi
    # Fingerprint, measure, fingerprint: equal fingerprints mean the file
    # measured is the file fingerprinted, even if a build writes meanwhile.
    fp=$(fingerprint "$eif")
    [ "$(measure "$eif")" = "$want" ] && [ "$(fingerprint "$eif")" = "$fp" ] \
      || die "the EIF changed while it was checked (a build?); run the refresh again"
    echo "$want $fp"
    ;;
  fingerprint)
    [ $# -eq 1 ] || die "usage: fingerprint <eif>"
    fp=$(fingerprint "$1")
    echo "$(running) $fp"
    ;;
  *)
    die "usage: host-eif.sh <stage|bake-check|fingerprint> …" 2
    ;;
esac
