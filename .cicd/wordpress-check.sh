#!/usr/bin/env bash
# WordPress asset gate, run by the image job of .github/workflows/ci.yml (it needs Docker, which the
# check job does without). Every file deploy/k3s mounts into a WordPress container is checked inside
# that container's pinned image, with its user, ConfigMap mounts and read-only root and no network,
# as tests/wordpress/plan.ts reads them from the rendered root:
#   php -l on each mounted PHP file, each script a container runs with php and the
#   WORDPRESS_CONFIG_EXTRA code wp-config.php evaluates;
#   each shell script a container runs: sh -n with that interpreter (dash, busybox sh), then
#   shellcheck in its dialect;
#   tests/wordpress/run.php: the mu-plugins loaded as WordPress loads them, then their cases;
#   apache2ctl -t, then Apache started as in the pod (tests/wordpress/apache.sh) must hold no more
#   workers than the mounted MaxRequestWorkers and run with every php.ini directive in force.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

die() {
  echo "wordpress-check: $*" >&2
  exit 1
}

work="$(mktemp -d)"
vol="blog-wordpress-check-$$-$(date +%s)"
loader=""
cleanup() {
  [ -z "$loader" ] || docker rm -f "$loader" >/dev/null 2>&1 || true
  docker volume rm -f "$vol" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
CI=1 bun install --frozen-lockfile
cp -R "$root/tests/wordpress" "$work/tests-wordpress"
chmod -R a+rX "$work/tests-wordpress"
bun tests/wordpress/plan.ts "$work/assets" >"$work/plan.json"

hardening=(--rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges)
# Pinned like every image here; the runner's own shellcheck is whatever version it ships.
shellcheck=docker.io/koalaman/shellcheck:v0.12.0@sha256:58f379f5dc85dd049c9795f66706745f7cf9c8638f5149f4a5b87c0d42de4149
targets="$(jq length "$work/plan.json")"
[ "$targets" -gt 0 ] || die "the rendered root runs no WordPress files"
# Stage files into a Docker named volume instead of host bind mounts so containerized runners
# sharing the node's Docker socket (blog-runner-0) never bind empty host paths.
first_image="$(jq -r '.[0].image' "$work/plan.json")"
docker image inspect "$first_image" >/dev/null 2>&1 || docker pull -q "$first_image"
docker volume create "$vol" >/dev/null
loader="$(docker create --volume "$vol:/stage" "$first_image")"
docker cp "$work/assets" "$loader:/stage/assets"
docker cp "$work/tests-wordpress" "$loader:/stage/tests-wordpress"
docker rm -f "$loader" >/dev/null
loader=""
tests=(--mount "type=volume,source=$vol,target=/tests/wordpress,volume-subpath=tests-wordpress,readonly")
for ((i = 0; i < targets; i++)); do
  field() { jq -r --argjson i "$i" ".[\$i]$1" "$work/plan.json"; }
  image="$(field .image)"
  mapfile -t run < <(field '.run[]')
  mounts=()
  while IFS=$'\t' read -r src dst; do
    rel="${src#"$work/assets/"}"
    mounts+=(--mount "type=volume,source=$vol,target=$dst,volume-subpath=assets/$rel,readonly")
  done < <(jq -r --argjson i "$i" '.[$i].mounts[] | [.source, .target] | @tsv' "$work/plan.json")
  in_image() { docker run "${hardening[@]}" "${run[@]}" "${mounts[@]}" "$@"; }
  echo "::group::$image"

  mapfile -t php < <(field '.php[]')
  [ "${#php[@]}" -eq 0 ] || in_image --entrypoint php "$image" -l "${php[@]}"
  while IFS= read -r code; do
    # wp-config.php evaluates it with eval(), so it is PHP code without an opening tag.
    { printf '<?php '; cat "$code"; } | in_image -i --entrypoint php "$image" -l
  done < <(field '.evals[]')
  while IFS=$'\t' read -r interpreter script; do
    case "${interpreter##*/}" in
      sh | dash | ash | bash) ;;
      *) die "$image runs $script with $interpreter, which has no syntax check here" ;;
    esac
    in_image --entrypoint "$interpreter" "$image" -n "$script"
    # sh -n accepts commands the shell lacks, such as [[ in dash; shellcheck reads the script as the
    # shell the interpreter is in this image. Its info notes only flag the PHP that wp-setup.sh
    # single-quotes on purpose.
    shell="$(in_image --entrypoint readlink "$image" -f "$interpreter")"
    in_image "$shellcheck" --shell="${shell##*/}" --severity=warning "$script"
    echo "$interpreter -n $script, shellcheck --shell=${shell##*/}: ok"
  done < <(field '.scripts[] | @tsv')

  plugins="$(field '.plugins // empty')"
  if [ -n "$plugins" ]; then
    in_image "${tests[@]}" --entrypoint php "$image" /tests/wordpress/run.php "$plugins"
  fi
  workers="$(field '.apache // empty')"
  if [ -n "$workers" ]; then
    mapfile -t ini < <(field '.ini[]')
    in_image --entrypoint apache2ctl "$image" -t
    in_image "${tests[@]}" --entrypoint bash "$image" \
      /tests/wordpress/apache.sh "$workers" "${ini[@]}"
  fi
  echo "::endgroup::"
done
echo "wordpress-check: all checks passed"
