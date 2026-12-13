#!/usr/bin/env bash
# Builds and smoke-tests the worker image; with --push also publishes it.
#
#   build.sh identity [--list] [DIR]  print the image tag of the build context DIR, a path from the
#                                     repository root (default: the root; .cicd/runner for the
#                                     runner image), or with --list the files it hashes; no Docker
#   build.sh            build + smoke test, print "BUILD_IMAGE <repo>:<tag>"
#   build.sh --push     same, then publish; print "BUILD_IMAGE <repo>:<tag>@sha256:<digest>"
#
# Identity: the tag is "src-" + 16 hex of a sha256 over the sha256sum lines of exactly the files the
# Docker context sends. A commit that changes none of them (for example the release pin itself, or
# documentation that .dockerignore leaves out) yields the same tag, so a release can never trigger a
# different image. The smoke test checks that the image holds exactly the files the tag hashes.
# A tag that already exists in the registry is never overwritten: it is pulled, smoke-tested and reused.
#
# identity reads .dockerignore itself and accepts only these rules, whose meaning in Docker is
# plain; any other line fails, so the tag is never computed from a rule Docker reads differently:
#   - a line starting with "#", and a blank line, is skipped;
#   - the first rule is "*": nothing is sent unless a later rule sends it;
#   - "!NAME" sends the file or directory NAME at the top of the context, with everything in it;
#   - "**/NAME" leaves out each file or directory called NAME, at any depth, with everything in it.
#     It comes after every "!" rule: Docker applies rules in order, so a later "!" rule would send
#     such a file again;
#   - NAME is letters, digits, ".", "_" and "-", is not "." or "..", and does not start with "-".
# A context without .dockerignore sends everything in it.
set -euo pipefail
# A failure inside $(...) stops the script too; bash would otherwise carry on with partial output.
shopt -s inherit_errexit
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
repo="${BLOG_IMAGE_REPO:-ghcr.io/jclee941/blog/app}"

die() {
  echo "build: $*" >&2
  exit 1
}

usage() {
  echo "usage: build.sh [identity [--list] [DIR] | --push]" >&2
  exit 64
}

# The files the build context $1 sends, sorted, one per line.
context_files() (
  export LC_ALL=C
  cd "$1" || die "no build context $1"
  local line name n=0 started=false roots=() skips=() walk=() path
  # Docker would read this one instead of .dockerignore.
  [ ! -e Dockerfile.dockerignore ] || die "$1/Dockerfile.dockerignore is not supported"
  if [ -e .dockerignore ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      n=$((n + 1))
      [[ $line == "#"* || $line =~ ^[[:space:]]*$ ]] && continue
      if [ "$started" = false ]; then
        [ "$line" = "*" ] || die "$1/.dockerignore:$n: the first rule must be \"*\", not \"$line\""
        started=true
        continue
      fi
      name="${line#!}"
      name="${name#\*\*/}"
      [[ $name =~ ^[A-Za-z0-9._][A-Za-z0-9._-]*$ && $name != . && $name != .. ]] ||
        die "$1/.dockerignore:$n: unsupported rule \"$line\""
      if [ "$line" = "!$name" ]; then
        [ "${#skips[@]}" -eq 0 ] ||
          die "$1/.dockerignore:$n: \"$line\" must come before the \"**/\" rules"
        [ -e "$name" ] || die "image input $name is missing"
        roots+=("$name")
      elif [ "$line" = "**/$name" ]; then
        skips+=(-o -name "$name")
      else
        die "$1/.dockerignore:$n: unsupported rule \"$line\""
      fi
    done <.dockerignore
    [ "${#roots[@]}" -gt 0 ] || die "$1/.dockerignore sends no files"
  else
    shopt -s dotglob nullglob
    roots=(*)
    [ "${#roots[@]}" -gt 0 ] || die "build context $1 is empty"
  fi
  # find arguments that walk exactly what Docker sends: the roots, without the left-out names.
  walk=("${roots[@]}" \( -false "${skips[@]}" \) -prune -o)
  # Docker would send a link or special file as such, and a control character (a line break) in a
  # name would split this list: neither can be hashed the way Docker sends it.
  path="$(find "${walk[@]}" \( ! -type d ! -type f -o -name '*[[:cntrl:]]*' \) -print -quit)"
  [ -z "$path" ] || die "$1/$path is not a plain file or directory name"
  path="$(find "${walk[@]}" -type f -print | sort)"
  [ -n "$path" ] || die "build context $1 sends no files"
  printf '%s\n' "$path"
)

# The tag of the build context $1.
identity() {
  local list files=() sum
  list="$(context_files "$1")"
  mapfile -t files <<<"$list"
  sum="$(cd "$1" && sha256sum -- "${files[@]}" | sha256sum)"
  printf 'src-%s\n' "${sum:0:16}"
}

push=false
case "${1:-}" in
  identity)
    shift
    if [ "${1:-}" = --list ]; then
      shift
      [ "$#" -le 1 ] || usage
      context_files "${1:-.}"
    else
      [ "$#" -le 1 ] || usage
      identity "${1:-.}"
    fi
    exit 0
    ;;
  --push) push=true ;;
  "") ;;
  *) usage ;;
esac

tag="$(identity .)"
image="$repo:$tag"
revision="${BLOG_REVISION:-}"
if [ -z "$revision" ]; then
  if git rev-parse --verify -q HEAD >/dev/null 2>&1; then
    revision="$(git rev-parse HEAD)"
    git diff --quiet HEAD -- || revision="$revision-dirty"
  else
    revision="uncommitted"
  fi
fi

reused=false
if [ "$push" = true ] && docker pull -q "$image" >/dev/null 2>&1; then
  reused=true
  echo "build: $image is already published; reusing it, never overwriting a tag"
else
  docker build --build-arg "BLOG_REVISION=$revision" --build-arg "BLOG_IMAGE_ID=$tag" -t "$image" .
fi

# Runtime version must match the repository pin.
want_bun="$(jq -r '.engines.bun' package.json)"
have_bun="$(docker run --rm --network none --entrypoint bun "$image" --version)"
[ "$have_bun" = "$want_bun" ] || die "image bun $have_bun != package.json engines.bun $want_bun"

# Smoke test with the production constraints: UID 1000, read-only root, no capabilities, no network,
# an empty writable data volume owned by UID 1000. Without WordPress credentials the daily worker must
# load every module, open its SQLite state, parse its configuration and then fail closed with exactly
# "wordpress-not-configured" before any source or model request (nothing can be published from here).
# Missing configuration is a permanent failure: exit 42, which the CronJob podFailurePolicy never retries.
hardening=(--network none --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --tmpfs "/tmp:rw,size=64m")
data=(--tmpfs "/data:rw,uid=1000,gid=1000,mode=0700")
want_failure='{"status":"failed","code":"wordpress-not-configured"}'
set +e
failure="$(docker run --rm "${hardening[@]}" "${data[@]}" --env-file deploy/k3s/worker.env "$image" 2>&1 >/dev/null)"
rc=$?
set -e
if [ "$rc" != 42 ] || ! printf '%s\n' "$failure" | grep -Fxq "$want_failure"; then
  die "worker without credentials: rc $rc, stderr '$failure' (want rc 42 and a $want_failure line)"
fi
# shellcheck disable=SC2016 # shell source for the container, expanded there, not here
docker run --rm "${hardening[@]}" "${data[@]}" --entrypoint sh "$image" -c '
  [ "$(id -u)" = 1000 ] || { echo "worker is not UID 1000" >&2; exit 1; }
  if touch /app/.write-probe 2>/dev/null; then echo "/app is writable" >&2; exit 1; fi
  test -r /app/prompts/article.md && test -r /app/config/sources.json && test -r /app/db/001-initial.sql
' || die "worker image layout or user check failed"

# The image must hold exactly the files its tag hashes: all but the two that only steer the build,
# next to the node_modules it installs itself. Any difference means identity reads .dockerignore
# unlike Docker, and the tag would stop following the image's content.
want_files="$(context_files . | grep -Fvx -e Dockerfile -e .dockerignore)"
have_files="$(docker run --rm "${hardening[@]}" --entrypoint find "$image" /app \
  -path /app/node_modules -prune -o ! -type d -print | sed 's|^/app/||' | LC_ALL=C sort)"
if [ "$have_files" != "$want_files" ]; then
  diff <(printf '%s\n' "$want_files") <(printf '%s\n' "$have_files") >&2 || true
  die "image files differ from the identity inputs ('<' hashed only, '>' in the image only)"
fi
echo "build: smoke test passed for $image (revision $revision)"

ref="$image"
if [ "$push" = true ]; then
  [ "$reused" = true ] || docker push -q "$image" >/dev/null
  ref="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" | grep -m1 "^$repo@sha256:")" ||
    die "no registry digest recorded for $image"
  ref="$image@${ref#*@}"
fi
echo "BUILD_IMAGE $ref"
if [ -n "${GITHUB_OUTPUT:-}" ]; then echo "image=$ref" >>"$GITHUB_OUTPUT"; fi
