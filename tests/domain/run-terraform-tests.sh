#!/usr/bin/env bash
# Runs the mock-provider Terraform tests against a throwaway copy of
# infra/cloudflare (terraform test requires the test directory inside the module).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp "$root"/infra/cloudflare/*.tf "$root"/infra/cloudflare/.terraform.lock.hcl "$work"/
mkdir "$work/tests"
cp "$root"/tests/domain/*.tftest.hcl "$work/tests/"
cd "$work"
terraform init -backend=false -input=false -lockfile=readonly >/dev/null
terraform test -no-color
