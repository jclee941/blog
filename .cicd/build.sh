#!/usr/bin/env bash
# Builds and smoke-tests the application image; with --push also publishes it.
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
# empty read-only /data (initial-site fallback). Probes run inside the container, so this also works
# on a runner whose Docker daemon is on another host network namespace.
hardening=(--network none --read-only --user 1000:1000 --cap-drop ALL --security-opt no-new-privileges --tmpfs "/tmp:rw,size=64m")
cid=""
cleanup() { [ -z "$cid" ] || docker rm -f "$cid" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cid="$(docker run -d "${hardening[@]}" --tmpfs /data:ro "$image")"

# shellcheck disable=SC2016 # JavaScript source for bun -e, expanded by Bun, not the shell
probe='
const want = [["/healthz",200],["/readyz",200],["/",200],["/about/",200],["/privacy/",200],
  ["/category/developer-tools/",200],["/category/server-operation/",200],["/category/automation/",200],
  ["/rss.xml",200],["/sitemap.xml",200],["/robots.txt",200],["/missing-page/",404],["/state.sqlite",404]];
let bad = 0;
for (const [path, status] of want) {
  const res = await fetch("http://127.0.0.1:8080" + path);
  const type = res.headers.get("content-type") ?? "";
  console.log(`${res.status} ${path} ${type}`);
  if (res.status !== status) bad++;
}
process.exit(bad === 0 ? 0 : 1);
'
ready=false
for _ in $(seq 1 30); do
  if docker exec "$cid" bun -e 'const r = await fetch("http://127.0.0.1:8080/readyz"); process.exit(r.ok ? 0 : 1)' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[ "$ready" = true ] || {
  docker logs "$cid" >&2 || true
  die "container never became ready"
}
docker exec "$cid" bun -e "$probe" || die "public route probe failed"
[ "$(docker exec "$cid" id -u)" = "1000" ] || die "server is not running as UID 1000"
if docker exec "$cid" sh -c 'touch /app/.write-probe' 2>/dev/null; then die "/app is writable"; fi
docker rm -f "$cid" >/dev/null
cid=""

# Worker entrypoint against an empty writable data volume owned by UID 1000.
docker run --rm "${hardening[@]}" --tmpfs /data:rw,uid=1000,gid=1000,mode=0700 "$image" bun run recover >/dev/null ||
  die "worker recover failed on an empty data volume"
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
