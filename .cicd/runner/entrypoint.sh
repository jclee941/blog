#!/usr/bin/env bash
# Starts the jclee941/blog runner with a persisted identity.
#
# First start: RUNNER_STATE_DIR is empty. A one-time registration token (valid 1 hour, minted by the
# repository owner with `gh api -X POST repos/jclee941/blog/actions/runners/registration-token
# --jq .token`) is read from RUNNER_REGISTRATION_TOKEN_FILE, the runner is configured, and its identity
# files (.runner, .credentials, .credentials_rsaparams) are copied to RUNNER_STATE_DIR (a PVC).
# Later starts: the identity is restored from RUNNER_STATE_DIR and no token is needed or read.
# The token is never printed, put in argv, or kept after configuration; delete its Secret afterwards.
# Exit 78 (configuration error) on: no identity and no token, a partial identity, or an identity that
# belongs to another repository. Changing labels requires removing the runner and re-bootstrapping.
set -euo pipefail
: "${GITHUB_REPOSITORY:?}" "${RUNNER_NAME:?}" "${RUNNER_LABELS:?}"
home="${RUNNER_HOME:-/home/runner}"
state="${RUNNER_STATE_DIR:-/runner-state}"
work="${RUNNER_WORK_DIR:-/actions-runner/_work}"
token_file="${RUNNER_REGISTRATION_TOKEN_FILE:-/var/run/secrets/github-runner/registration_token}"
url="https://github.com/$GITHUB_REPOSITORY"
identity=(.runner .credentials .credentials_rsaparams)

fail() {
  echo "blog-runner: $*" >&2
  exit 78
}

if [ ! -d "$state" ] || [ ! -w "$state" ]; then fail "state directory $state is missing or not writable"; fi
present=0
for f in "${identity[@]}"; do [ -s "$state/$f" ] && present=$((present + 1)); done
cd "$home"

case "$present" in
  3)
    registered="$(jq -r '.gitHubUrl // empty' "$state/.runner")"
    [ "$registered" = "$url" ] || fail "persisted identity belongs to '${registered:-unknown}', not $url"
    for f in "${identity[@]}"; do install -m 0600 "$state/$f" "$home/$f"; done
    echo "blog-runner: restored persisted identity for $url"
    ;;
  0)
    [ -s "$token_file" ] || fail "no persisted identity in $state and no registration token at $token_file"
    ACTIONS_RUNNER_INPUT_TOKEN="$(tr -d '[:space:]' <"$token_file")"
    export ACTIONS_RUNNER_INPUT_TOKEN
    ./config.sh --unattended --replace --url "$url" --name "$RUNNER_NAME" --labels "$RUNNER_LABELS" --work "$work"
    unset ACTIONS_RUNNER_INPUT_TOKEN
    for f in "${identity[@]}"; do
      [ -s "$home/$f" ] || fail "config.sh did not produce $f"
      install -m 0600 "$home/$f" "$state/$f.tmp"
      mv -f "$state/$f.tmp" "$state/$f"
    done
    sync
    echo "blog-runner: registered $RUNNER_NAME for $url and persisted its identity"
    ;;
  *) fail "partial identity in $state ($present of 3 files); restore or clear it, then re-bootstrap" ;;
esac

exec ./run.sh
