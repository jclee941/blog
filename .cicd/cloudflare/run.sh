#!/usr/bin/env bash
# Trusted CI entry point for the isolated blog Cloudflare workspace.
# Usage: run.sh plan|apply
# Fails closed: any missing identity, backend access or credential aborts
# before Terraform touches Cloudflare. Secret values are never printed.
set -euo pipefail
umask 077

mode="${1:-}"
case "$mode" in plan | apply) ;; *) echo "usage: run.sh plan|apply" >&2; exit 64 ;; esac

die() { echo "domain: refusing to run: $*" >&2; exit 2; }

STATE_NS="${BLOG_STATE_NAMESPACE:-blog}"
STATE_SECRET="tfstate-default-cloudflare"
STATE_LEASE="lock-$STATE_SECRET"
CRED_SECRET="blog-cloudflare-credentials"
HOSTNAME_ALLOWED="blog.jclee.me"
APEX_ALLOWED="jclee.me"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
tf_dir="$root/infra/cloudflare"

# 1. Trusted context only: main branch of the blog repository, push or manual.
[ "${GITHUB_REPOSITORY:-}" = "jclee941/blog" ] || die "repository is not jclee941/blog"
[ "${GITHUB_REF:-}" = "refs/heads/main" ] || die "ref is not refs/heads/main"
case "${GITHUB_EVENT_NAME:-}" in push | workflow_dispatch) ;; *) die "event ${GITHUB_EVENT_NAME:-unset} is not trusted" ;; esac

# 2. Tooling and in-cluster identity (no kubeconfig fallback).
for c in terraform kubectl jq curl base64; do command -v "$c" >/dev/null || die "missing command: $c"; done
[ -n "${KUBERNETES_SERVICE_HOST:-}" ] || die "not running inside the cluster (blog/blog-runner ServiceAccount required)"

# 3. Backend access: Secret + Lease in the state namespace, nothing else assumed.
can() { [ "$(kubectl auth can-i "$1" "$2" -n "$STATE_NS" 2>/dev/null || true)" = "yes" ]; }
require_access() { can "$1" "$2" || die "no '$1 $2' in $STATE_NS"; }
for v in get update; do
  require_access "$v" "secrets/$STATE_SECRET"
  require_access "$v" "leases.coordination.k8s.io/$STATE_LEASE"
done
require_access create secrets
require_access list secrets
require_access create leases.coordination.k8s.io

# 4. Credentials from the in-cluster Secret, exported without echoing.
cred_json="$(kubectl get secret "$CRED_SECRET" -n "$STATE_NS" -o json 2>/dev/null)" || die "cannot read Secret $STATE_NS/$CRED_SECRET"
load() {
  local v
  v="$(printf '%s' "$cred_json" | jq -r --arg k "$1" '.data[$k] // empty' | base64 -d 2>/dev/null)" || true
  [ -n "$v" ] || die "Secret $CRED_SECRET lacks key $1"
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then echo "::add-mask::$v"; fi
  printf -v "$2" '%s' "$v"
  export "${2?}"
}
load CLOUDFLARE_API_TOKEN CLOUDFLARE_API_TOKEN
load CLOUDFLARE_ACCOUNT_ID TF_VAR_account_id
load CLOUDFLARE_ZONE_ID TF_VAR_zone_id
unset cred_json
export KUBE_IN_CLUSTER_CONFIG=true TF_IN_AUTOMATION=1 TF_INPUT=0

work="$(mktemp -d "${RUNNER_TEMP:-/tmp}/blog-domain.XXXXXX")"
trap 'rm -rf "$work"' EXIT
export TF_DATA_DIR="$work/data"

cd "$tf_dir"
terraform fmt -check -recursive >/dev/null || die "terraform fmt check failed"
terraform init -input=false -lockfile=readonly >/dev/null
terraform validate >/dev/null
terraform plan -input=false -lock-timeout=300s -out="$work/tfplan" -detailed-exitcode >"$work/plan.txt" && rc=0 || rc=$?
[ "$rc" -ne 1 ] || { echo "domain: terraform plan failed" >&2; exit 1; }

# 5. Plan guard: only the expected resources, no deletes, exact hostname only. A ruleset may only
# be the zone cache-settings phase (infra/cloudflare/cache.tf); WAF, redirect or transform phases
# would change far more than the blog host.
terraform show -json "$work/tfplan" >"$work/plan.json"
jq -e --arg host "$HOSTNAME_ALLOWED" --arg apex "$APEX_ALLOWED" '
  [.resource_changes[]? | select(.change.actions != ["no-op"] and .change.actions != ["read"])] as $ch
  | ($ch | all(.type as $t | ["cloudflare_zero_trust_tunnel_cloudflared","cloudflare_zero_trust_tunnel_cloudflared_config","cloudflare_dns_record","kubernetes_secret_v1","random_id","cloudflare_ruleset"] | index($t)))
  and ([.resource_changes[]? | select(.type=="cloudflare_ruleset") | .change.after.phase] | all(. == "http_request_cache_settings"))
  and ($ch | all(.change.actions | index("delete") | not))
  and ([.resource_changes[]? | select(.type=="cloudflare_dns_record") | .change.after.name] | all(. == $host or . == $apex))
' "$work/plan.json" >/dev/null || die "plan contains unexpected resources, deletes or hostnames"
echo "domain: plan ok (exit $rc; 0=no changes, 2=changes pending)"

[ "$mode" = "apply" ] || exit 0
[ "$rc" -eq 2 ] || { echo "domain: nothing to apply"; exit 0; }

# 6. Collision guard: an unmanaged address record (A/AAAA/CNAME) at a name this state is about to
# create aborts. MX/TXT at the apex are allowed beside the flattened CNAME.
state="$(terraform state list 2>/dev/null || true)"
# shellcheck disable=SC2154  # TF_VAR_zone_id is exported by load()
for pair in "main:$HOSTNAME_ALLOWED" "apex:$APEX_ALLOWED"; do
  printf '%s\n' "$state" | grep -qx "cloudflare_dns_record.${pair%%:*}" && continue
  name="${pair#*:}"
  found="$(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN" |
    curl -fsS --config - "https://api.cloudflare.com/client/v4/zones/$TF_VAR_zone_id/dns_records?name=$name" |
    jq -r '[.result[] | select(.type == "A" or .type == "AAAA" or .type == "CNAME")] | length')" ||
    die "cannot verify absence of $name"
  [ "$found" = "0" ] || die "$name already has an address record outside this state; resolve manually"
done

terraform apply -input=false -lock-timeout=300s "$work/tfplan" >/dev/null
echo "domain: apply complete"
