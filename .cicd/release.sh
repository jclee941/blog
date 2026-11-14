#!/usr/bin/env bash
# Reconciles GitOps with a published image: rewrites ONLY the application image entry of a Kustomize
# root (default deploy/k3s, the path Argo CD syncs) to the exact immutable reference that was pushed.
#
#   release.sh [--dir <kustomize root>] [--commit] <repo>:src-<16 hex>@sha256:<64 hex>
#
# Exit codes: 64 bad usage/reference, 65 manifest does not hold exactly one entry for the image,
# 66 manifest missing, 1 render check or git failure. Any failure restores the original file.
# Without --commit it only edits the file. With --commit (release workflow) it commits that one file
# with "[skip ci]" and pushes to main, but only while origin/main is still BUILT_SHA, the commit the
# image was built from; a newer commit gets its own release run, so this one steps aside.
# The pin never changes an image input (.dockerignore), so the next build has the same tag and the
# pin commit cannot start a different release.
set -euo pipefail
repo="${BLOG_IMAGE_REPO:-registry.jclee.me/blog/app}"
dir="deploy/k3s"
commit=false
ref=""

usage() {
  echo "usage: release.sh [--dir <kustomize root>] [--commit] $repo:src-<16 hex>@sha256:<64 hex>" >&2
  exit 64
}
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      [ "$#" -ge 2 ] || usage
      dir="$2"
      shift 2
      ;;
    --commit)
      commit=true
      shift
      ;;
    -*) usage ;;
    *)
      [ -z "$ref" ] || usage
      ref="$1"
      shift
      ;;
  esac
done

escaped="${repo//./\\.}"
[[ "$ref" =~ ^${escaped}:(src-[0-9a-f]{16})@(sha256:[0-9a-f]{64})$ ]] || usage
tag="${BASH_REMATCH[1]}"
digest="${BASH_REMATCH[2]}"

file="$dir/kustomization.yaml"
[ -f "$file" ] || {
  echo "release: $file not found" >&2
  exit 66
}
entries="$(grep -cE "^[[:space:]]*- name: ${escaped}[[:space:]]*$" "$file" || true)"
[ "$entries" = "1" ] || {
  echo "release: $file has $entries image entries for $repo (need exactly 1)" >&2
  exit 65
}
if [ "$commit" = true ] && ! git -C "$dir" diff --quiet -- kustomization.yaml; then
  echo "release: $file has uncommitted changes; refusing to commit over them" >&2
  exit 1
fi

work="$(mktemp -d)"
cp -p "$file" "$work/original"
# Until the pin is final (verified, and committed when asked), any exit puts the original back.
final=false
finish() {
  [ "$final" = true ] || cp -p "$work/original" "$file"
  rm -rf "$work"
}
trap finish EXIT
restore() {
  echo "release: $*; $file restored" >&2
  exit 1
}

# Drop the entry's newName/newTag/digest lines and write the new pair right after its name line.
awk -v name="$repo" -v tag="$tag" -v digest="$digest" '
  function indent(s) { match(s, /^[ ]*/); return RLENGTH }
  inside && (indent($0) <= item || $0 ~ /^[ ]*-/) { inside = 0 }
  inside && $1 ~ /^(newName|newTag|digest):$/ { next }
  { print }
  $1 == "-" && $2 == "name:" && $3 == name && NF == 3 {
    item = indent($0); inside = 1
    pad = sprintf("%" (item + 2) "s", "")
    print pad "newTag: " tag
    print pad "digest: " digest
  }' "$work/original" >"$work/new"

if cmp -s "$work/original" "$work/new"; then
  echo "RELEASE_PINS_UNCHANGED $ref"
  exit 0
fi
cp "$work/new" "$file"

# Only the pin lines may differ, and every rendered container using the image must get the exact ref.
changed="$(diff "$work/original" "$file" | grep -E '^[<>]' | grep -vE '^[<>][[:space:]]+(newName|newTag|digest):' || true)"
[ -z "$changed" ] || restore "unexpected lines changed"
rendered="$(kubectl kustomize "$dir")" || restore "kubectl kustomize failed"
images="$(printf '%s\n' "$rendered" | grep -oE "image: ${escaped}[:@][^[:space:]]*" | cut -d' ' -f2 | sort -u || true)"
[ "$images" = "$ref" ] || restore "rendered images are '${images//$'\n'/ }', expected $ref"
if [ "$commit" = false ]; then
  final=true
  echo "RELEASE_PINS_WRITTEN $ref"
  exit 0
fi

built="${BUILT_SHA:?BUILT_SHA names the commit the image was built from}"
git -C "$dir" fetch --quiet origin main || restore "git fetch failed"
if [ "$(git -C "$dir" rev-parse FETCH_HEAD)" != "$built" ]; then
  echo "RELEASE_SUPERSEDED main moved past $built"
  exit 0
fi
git -C "$dir" add -- kustomization.yaml
git -C "$dir" -c user.name=blog-release -c user.email=blog-release@users.noreply.github.com \
  commit --quiet -m "Release ${built:0:12}: pin app image $tag [skip ci]" -- kustomization.yaml
final=true
if ! git -C "$dir" push --quiet origin HEAD:refs/heads/main; then
  git -C "$dir" fetch --quiet origin main || true
  if [ "$(git -C "$dir" rev-parse FETCH_HEAD)" != "$built" ]; then
    echo "RELEASE_SUPERSEDED main moved past $built during push"
    exit 0
  fi
  echo "release: push to main failed" >&2
  exit 1
fi
echo "RELEASE_PINNED $(git -C "$dir" rev-parse HEAD)"
