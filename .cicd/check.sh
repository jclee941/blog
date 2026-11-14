#!/usr/bin/env bash
# Repository gate run by .github/workflows/ci.yml for every pull request and every push to main.
# Needs only an untrusted, credential-free environment: bun (the version pinned in package.json),
# kubectl (client-side `kubectl kustomize` in tests/infra) and terraform (mock-provider tests/domain).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

want="$(jq -r '.engines.bun' package.json)"
have="$(bun --version)"
if [ "$have" != "$want" ]; then
  echo "check: bun $have does not match package.json engines.bun $want" >&2
  exit 1
fi

CI=1 bun install --frozen-lockfile
for script in check check:types lint format:check test build; do
  echo "::group::bun run $script"
  CI=1 bun run "$script"
  echo "::endgroup::"
done
echo "check: all gates passed"
