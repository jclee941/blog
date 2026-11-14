# syntax=docker/dockerfile:1
# Self-hosted GitHub Actions runner for jclee941/blog ONLY (registry.jclee.me/blog/github-runner).
# Base: GitHub's official runner image (Ubuntu 24.04; ships the runner, docker CLI + buildx, git, jq,
# curl, unzip, base64). Added, each checksum-verified or digest-pinned:
#   terraform  >= 1.14 for .cicd/cloudflare/run.sh (same 1.15.8 the domain tests were proven with)
#   kubectl    matching the k3s server minor (v1.35.5) for in-cluster auth checks and kustomize renders
#   bun        the repository pin (package.json engines.bun), copied from the same image the app uses
# Registration uses a short-lived registration token once and then a persisted runner identity;
# no owner PAT is stored (see entrypoint.sh).
ARG RUNNER_IMAGE=ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300
ARG BUN_IMAGE=docker.io/oven/bun:1.4.4@sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d

FROM ${BUN_IMAGE} AS bun

FROM ${RUNNER_IMAGE}
ARG TERRAFORM_VERSION=1.15.8
ARG TERRAFORM_SHA256=d25ce7b6902013ad905db3d2eab0be4cd905887fe88b81a6171b8d5503c31f3d
ARG KUBECTL_VERSION=1.35.5
ARG KUBECTL_SHA256=90f75ea6ecc9ea5633262e1c0b83a40560003b30fc94a04cb099404fcef0c224
USER root
RUN set -eux; \
    curl -fsSLo /tmp/terraform.zip "https://releases.hashicorp.com/terraform/${TERRAFORM_VERSION}/terraform_${TERRAFORM_VERSION}_linux_amd64.zip"; \
    printf '%s  %s\n' "${TERRAFORM_SHA256}" /tmp/terraform.zip | sha256sum -c -; \
    unzip -q /tmp/terraform.zip terraform -d /usr/local/bin; \
    curl -fsSLo /tmp/kubectl "https://dl.k8s.io/release/v${KUBECTL_VERSION}/bin/linux/amd64/kubectl"; \
    printf '%s  %s\n' "${KUBECTL_SHA256}" /tmp/kubectl | sha256sum -c -; \
    install -m 0755 /tmp/kubectl /usr/local/bin/kubectl; \
    rm -f /tmp/terraform.zip /tmp/kubectl
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY entrypoint.sh /usr/local/bin/blog-runner-entrypoint
RUN set -eux; \
    chmod 0755 /usr/local/bin/blog-runner-entrypoint; \
    ln -s /usr/local/bin/bun /usr/local/bin/bunx; \
    terraform version; kubectl version --client; bun --version; docker --version; docker buildx version; \
    git --version; jq --version; curl --version | head -n1; base64 --version | head -n1
# Root is required to use the node's Docker socket (root:docker 0660, host group id unknown to the pod);
# this is the documented host-root-equivalent exception of deploy/k3s/ci/runner.yaml.
ENV RUNNER_ALLOW_RUNASROOT=1 \
    RUNNER_HOME=/home/runner \
    RUNNER_STATE_DIR=/runner-state \
    RUNNER_WORK_DIR=/actions-runner/_work \
    RUNNER_REGISTRATION_TOKEN_FILE=/var/run/secrets/github-runner/registration_token
WORKDIR /home/runner
ENTRYPOINT ["/usr/local/bin/blog-runner-entrypoint"]
