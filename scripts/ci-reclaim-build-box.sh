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

if [ "$(id -u)" != 0 ]; then
  echo "must run as root" >&2
  exit 1
fi

DOCKER_ROOT="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
DOCKER_ROOT="${DOCKER_ROOT:-/var/lib/docker}"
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
  avail="$(df --output=avail -BG / | tail -1 | tr -dc '0-9')"
  if [ "$avail" -ge "$THRESHOLD_GB" ]; then
    echo "${avail}G free, at or above ${THRESHOLD_GB}G: nothing to do"
    exit 0
  fi
fi

# A build in progress owns the layer store.
if pgrep -f 'docker build|docker buildx|nitro-cli build-enclave|scripts/build-enclave\.sh' >/dev/null; then
  echo "a build is running: not resetting Docker" >&2
  exit 1
fi
# The box runs no containers. One that exists is somebody's work: leave it.
if [ -n "$(docker ps -aq 2>/dev/null || true)" ]; then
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
