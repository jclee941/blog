terraform {
  required_version = ">= 1.14"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.29"
    }
    kubernetes = {
      source  = "hashicorp/kubernetes"
      version = "~> 3.5"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }

  # State lives in Secret tfstate-default-cloudflare and is locked through
  # Lease lock-tfstate-default-cloudflare, both in namespace blog-infra.
  # Credentials are never written here: CI exports KUBE_IN_CLUSTER_CONFIG=true
  # and uses the blog-ci/runner ServiceAccount token.
  backend "kubernetes" {
    secret_suffix = "cloudflare"
    namespace     = "blog-infra"
  }
}
