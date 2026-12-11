#!/usr/bin/env bash
# Reset Docker's layer store on the CI build box, so a build does not leave
# disk behind.
#
# WHY THIS EXISTS
# ---------------
# scripts/build-enclave.sh leaks storage that no Docker command can release.
# On the build box (Docker 25.0.16, overlay2):
#
#   - `docker export` leaves the container's filesystem mounted, and
#     `docker rm` then drops the container but keeps its writable layer in
#     the layer store (image/overlay2/layerdb/mounts).
#   - `nitro-cli build-enclave` exports the image the same way and leaks a
#     second writable layer.
#
# A leaked writable layer pins every image layer under it. `docker rmi`,
# `docker image prune -af`, `docker builder prune -af` and
# `docker system prune -af` then all report 0B reclaimed, also after a daemon
# restart, while `docker system df` shows nothing in use. Unmounting before
# `docker rm` does not help either. Measured on 2026-12-11 with a throwaway
# image: about 600MB stays behind per build, and the box had reached 22GB in
# 918 untracked overlay2 directories with 114 leaked mounts (87% of a 30GB
# root), which the drift check had been reporting for two days.
#
# The only thing that frees it is to remove the layer store while the daemon
# is down. Nothing on the box needs it between builds: the enclave runs from
# the EIF in build/, and ppq-enclave.service is only ordered after
# docker.service. The cost is that the next build pulls its base images again.
#
# This is NOT part of build-enclave.sh on purpose: that script is run by
# anyone reproducing the measurement (REPRODUCE.md), and it must never delete
# a reader's Docker data. Only the build workflow calls this, on the box.
#
# usage: sudo ci-reclaim-build-box.sh [--if-below-gb N]
#   --if-below-gb N   do nothing unless the root filesystem has less than N GB
#                     free
#
# Exits non-zero, with Docker started again, if it could not reset safely.
set -euo pipefail

THRESHOLD_GB=""
while [ $# -gt 0 ]; do
  case "$1" in
    --if-below-gb)
      THRESHOLD_GB="${2:?--if-below-gb needs a number}"
      shift 2
      ;;
    *)
      echo "usage: $0 [--if-below-gb N]" >&2
      exit 2
      ;;
  esac
done
case "$THRESHOLD_GB" in
  '' | *[!0-9]*)
    if [ -n "$THRESHOLD_GB" ]; then
      echo "--if-below-gb needs a whole number, got '$THRESHOLD_GB'" >&2
      exit 2
    fi
    ;;
esac
# Base 10 whatever was typed: bash arithmetic reads a leading zero as octal,
# so 010 would mean 8 and 08 would be an error.
if [ -n "$THRESHOLD_GB" ]; then
  THRESHOLD_GB=$((10#$THRESHOLD_GB))
fi

if [ "$(id -u)" != 0 ]; then
  echo "must run as root" >&2
  exit 1
fi

# One reclaim at a time, and a caller that arrives while another is running
# waits for it. The build workflow calls this before a build as well as after
# one: without the lock, a reclaim still deleting from the previous run could
# overlap the next run's build.
exec 9>/run/ci-reclaim-build-box.lock
if ! flock -w 900 9; then
  echo "another reclaim has held the lock for 15 minutes: giving up" >&2
  exit 1
fi

# Everything below asks the daemon what it holds, so it has to be answering.
# A daemon that is down (a reclaim killed half way, a failed start) is started
# first. One that will not answer is a reason to stop, never to delete: its
# containers cannot be listed, so nothing says the store is unused.
if ! docker info >/dev/null 2>&1; then
  systemctl start docker.service || true
fi
if ! DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}')"; then
  echo "Docker is not answering: not resetting it" >&2
  exit 1
fi
# The paths below are deleted recursively: refuse anything but an absolute
# path with at least two components.
case "$DOCKER_ROOT" in
  /*/*) ;;
  *)
    echo "refusing to reset an unexpected Docker root: '$DOCKER_ROOT'" >&2
    exit 1
    ;;
esac

disk() { df -h / | tail -1; }
docker_mounts() { awk -v root="$DOCKER_ROOT/" 'index($2, root) == 1 { print $2 }' /proc/mounts; }

echo "before: $(disk)"

if [ -n "$THRESHOLD_GB" ]; then
  # In bytes: `df -BG` rounds up, so 11.5G free would read as 12G and pass a
  # threshold of 12.
  avail_bytes="$(df --output=avail -B1 / | tail -1 | tr -dc '0-9')"
  if [ "$avail_bytes" -ge $((THRESHOLD_GB * 1024 * 1024 * 1024)) ]; then
    echo "$((avail_bytes / 1024 / 1024 / 1024))G free, at or above ${THRESHOLD_GB}G: nothing to do"
    exit 0
  fi
fi

# A build in progress owns the layer store.
if pgrep -f 'docker build|docker buildx|nitro-cli build-enclave|scripts/build-enclave\.sh' >/dev/null; then
  echo "a build is running: not resetting Docker" >&2
  exit 1
fi
# The box runs no containers. One that exists is somebody's work: leave it.
# A listing that fails is not an empty listing.
if ! containers="$(docker ps -aq)"; then
  echo "could not list containers: not resetting Docker" >&2
  exit 1
fi
if [ -n "$containers" ]; then
  echo "containers exist on this box: not resetting Docker" >&2
  docker ps -a >&2 || true
  exit 1
fi

# Whatever happens from here, leave the daemon running.
trap 'systemctl start docker.service || true' EXIT

systemctl stop docker.socket docker.service
for _ in 1 2 3 4 5; do
  pgrep -x dockerd >/dev/null || break
  sleep 1
done
if pgrep -x dockerd >/dev/null; then
  echo "dockerd did not stop: not resetting Docker" >&2
  exit 1
fi

# Deepest first, so a mount under another mount goes before its parent.
leaked=0
while IFS= read -r mountpoint; do
  [ -n "$mountpoint" ] || continue
  leaked=$((leaked + 1))
  umount "$mountpoint" || echo "could not unmount $mountpoint" >&2
done < <(docker_mounts | sort -r)
echo "unmounted $leaked leaked mount(s)"
if [ -n "$(docker_mounts)" ]; then
  echo "mounts remain under $DOCKER_ROOT: not deleting anything" >&2
  exit 1
fi

# overlay2: the layers. image: the layer store's metadata, which is where the
# leaked writable layers are recorded. buildkit: its own snapshot metadata,
# which points into overlay2. --one-file-system: never follow a mount.
rm -rf --one-file-system \
  "$DOCKER_ROOT/overlay2" "$DOCKER_ROOT/image" "$DOCKER_ROOT/buildkit"

systemctl start docker.service
trap - EXIT
docker info --format 'docker is back: {{.Driver}}, {{.Images}} image(s)'
echo "after:  $(disk)"
