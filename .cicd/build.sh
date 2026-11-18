#!/usr/bin/env bash
# Builds and smoke-tests the worker image; with --push also publishes it.
#
#   build.sh identity   print the image tag for the current tree (no Docker needed)
#   build.sh            build + smoke test, print "BUILD_IMAGE <repo>:<tag>"
#   build.sh --push     same, then publish; print "BUILD_IMAGE <repo>:<tag>@sha256:<digest>"
#
# Identity: the tag is "src-" + 16 hex of a sha256 over exactly the files the Docker context admits
# (the "!" entries of .dockerignore). A commit that changes nothing the image contains (for example
# the release pin itself) yields the same tag, so a release can never trigger a different image.
# A tag that already exists in the registry is never overwritten: it is pulled, smoke-tested and reused.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
repo="${BLOG_IMAGE_REPO:-registry.jclee.me/blog/app}"

die() {
  echo "build: $*" >&2
  exit 1
}

identity() {
  local inputs=()
  mapfile -t inputs < <(sed -n 's/^!//p' .dockerignore)
  [ "${#inputs[@]}" -gt 0 ] || die ".dockerignore admits no files"
  local p
  for p in "${inputs[@]}"; do [ -e "$p" ] || die "image input $p is missing"; done
  local sum
  sum="$(find "${inputs[@]}" -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum)"
  printf 'src-%s\n' "${sum:0:16}"
}

push=false
case "${1:-}" in
  identity)
    identity
    exit 0
    ;;
  --push) push=true ;;
  "") ;;
  *)
    echo "usage: build.sh [identity|--push]" >&2
    exit 64
    ;;
esac

tag="$(identity)"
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
failure="$(docker run --rm "${hardening[@]}" "${data[@]}" "$image" 2>&1 >/dev/null)"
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
