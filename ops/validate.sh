#!/usr/bin/env bash
# Render every Kustomize root and (with --server) dry-run them against the cluster through the
# proven SSH path. Nothing is persisted. Usage: ops/validate.sh [--server]
# Server mode needs the namespaces from ops/namespaces to exist.
set -euo pipefail
cd "$(dirname "$0")/.."

roots=(deploy/k3s deploy/k3s/ci deploy/k3s/infra)
kube=(ssh -o BatchMode=yes -o ConnectTimeout=10 youtube kubectl --request-timeout=30s)

for root in "${roots[@]}"; do
  kubectl kustomize "$root" >/dev/null
  echo "rendered $root"
done

if [[ "${1:-}" != "--server" ]]; then
  exit 0
fi

for root in "${roots[@]}"; do
  echo "== server dry-run $root"
  kubectl kustomize "$root" | "${kube[@]}" apply --dry-run=server -f -
done
echo "== server dry-run ops/argocd"
"${kube[@]}" apply --dry-run=server -f - <ops/argocd/applications.yaml
