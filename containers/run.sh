#!/bin/sh
# Run one performance audit session in a disposable container. See containers/README.md.
#
#   containers/run.sh <repo-path> <output-dir> [-- command and arguments]
#
# By default, the repository is mounted read-only at /audit/repo and the output directory
# read-write at /audit/out. Set PERFORMANCE_AUDIT_WRITABLE_REPO=1 ONLY when intentionally
# running Apply mode or local benchmarks inside a disposable copy of the repository.
#
# Environment variables:
#   CONTAINER_ENGINE              docker (default) or podman
#   PERFORMANCE_AUDIT_IMAGE       image name (default performance-audit)
#   PERFORMANCE_AUDIT_ENV         space-separated env var names to forward by name only
#                                 (default: ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY)
#   PERFORMANCE_AUDIT_NETWORK     optional Docker/Podman --network name (e.g. egress proxy)
#   PERFORMANCE_AUDIT_WRITABLE_REPO  set to 1 to mount /audit/repo read-write (default: readonly)
#   PERFORMANCE_AUDIT_MEMORY, PERFORMANCE_AUDIT_CPUS, PERFORMANCE_AUDIT_PIDS, PERFORMANCE_AUDIT_TMPFS
#   PERFORMANCE_AUDIT_USER        uid:gid inside the container (default: your host uid:gid)
set -eu

usage() { echo "usage: $0 <repo-path> <output-dir> [-- command and arguments]" >&2; exit 2; }
die() { echo "run.sh: $*" >&2; exit 2; }

[ $# -ge 2 ] || usage
repo_arg=$1
out_arg=$2
shift 2
if [ $# -gt 0 ]; then
  [ "$1" = "--" ] || usage
  shift
fi

resolve() { CDPATH='' cd -P -- "$1" && pwd -P; }
[ -d "$repo_arg" ] || die "not a directory: $repo_arg"
repo=$(resolve "$repo_arg") || die "cannot read directory: $repo_arg"
if [ -d "$out_arg" ]; then
  out=$(resolve "$out_arg") || die "cannot read directory: $out_arg"
else
  parent=$(dirname -- "$out_arg")
  [ -d "$parent" ] || die "parent of output directory does not exist: $parent"
  parent=$(resolve "$parent") || die "cannot read directory: $parent"
  out=${parent%/}/$(basename -- "$out_arg")
fi
home=$(resolve "$HOME")

for dir in "$repo" "$out"; do
  case $dir in *,*) die "a path with a comma is not supported: $dir" ;; esac
  case $home/ in "${dir%/}"/*) die "$dir is or holds your home directory: give a directory below it" ;; esac
done
[ "$repo" != "$out" ] || die "the output directory must not be the repository"
case $repo/ in "$out"/*) die "the output directory must not hold the repository" ;; esac
case $out/ in "$repo"/*) die "the output directory must not be inside the repository" ;; esac
mkdir -p -- "$out"

engine=${CONTAINER_ENGINE:-docker}
user=${PERFORMANCE_AUDIT_USER:-$(id -u):$(id -g)}
uid=${user%%:*}
gid=${user#*:}
repo_mount="type=bind,src=$repo,dst=/audit/repo,readonly"
if [ "${PERFORMANCE_AUDIT_WRITABLE_REPO:-0}" = "1" ]; then
  repo_mount="type=bind,src=$repo,dst=/audit/repo"
fi

set -- "${PERFORMANCE_AUDIT_IMAGE:-performance-audit}" "$@"
set -- --rm --init \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --pids-limit "${PERFORMANCE_AUDIT_PIDS:-1024}" \
  --memory "${PERFORMANCE_AUDIT_MEMORY:-6g}" \
  --cpus "${PERFORMANCE_AUDIT_CPUS:-2}" \
  --user "$user" \
  --tmpfs "/tmp:rw,exec,nosuid,nodev,size=${PERFORMANCE_AUDIT_TMPFS:-1g}" \
  --tmpfs "/home/auditor:rw,exec,nosuid,nodev,size=${PERFORMANCE_AUDIT_TMPFS:-1g},uid=$uid,gid=$gid,mode=0700" \
  --env HOME=/home/auditor \
  --workdir /home/auditor \
  --mount "$repo_mount" \
  --mount "type=bind,src=$out,dst=/audit/out" \
  "$@"

[ "$engine" != podman ] || set -- --userns=keep-id "$@"
[ -z "${PERFORMANCE_AUDIT_NETWORK:-}" ] || set -- --network "$PERFORMANCE_AUDIT_NETWORK" "$@"
[ ! -t 0 ] || [ ! -t 1 ] || set -- -it "$@"

set -f
for name in ${PERFORMANCE_AUDIT_ENV-ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY}; do
  case $name in *[!A-Za-z0-9_]* | [0-9]*) die "not a variable name: $name" ;; esac
  if eval "[ -n \"\${$name+x}\" ]"; then set -- --env "$name" "$@"; fi
done

exec "$engine" run "$@"
