#!/usr/bin/env bash
# Runs the mock-provider Terraform tests against a throwaway copy of
# infra/cloudflare (terraform test requires the test directory inside the module).
# No CLI configuration (~/.terraformrc, ~/.terraform.d) and no version check take part. Providers
# are downloaded unless TF_PLUGIN_CACHE_DIR names a cache to reuse; -lockfile=readonly checks
# either source against the lock file's hashes.
set -euo pipefail
export TF_CLI_CONFIG_FILE=/dev/null CHECKPOINT_DISABLE=1
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp "$root"/infra/cloudflare/*.tf "$root"/infra/cloudflare/.terraform.lock.hcl "$work"/
mkdir "$work/tests"
cp "$root"/tests/domain/*.tftest.hcl "$work/tests/"
cd "$work"
init=(terraform init -backend=false -input=false -lockfile=readonly)
if [ -n "${TF_PLUGIN_CACHE_DIR:-}" ]; then
  mkdir -p "$TF_PLUGIN_CACHE_DIR"
  # Terraform leaves concurrent installs into one cache undefined: parallel runs take turns.
  init=(flock "$TF_PLUGIN_CACHE_DIR/.lock" "${init[@]}")
fi
"${init[@]}" >/dev/null
terraform test -no-color
