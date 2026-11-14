# Authenticates from CLOUDFLARE_API_TOKEN, supplied by CI from a Secret in
# blog-infra. It is never a Terraform variable, so it cannot reach plans.
provider "cloudflare" {}

# In-cluster ServiceAccount (blog-ci/runner) in CI; writes only the
# connector Secret in namespace blog.
provider "kubernetes" {}

provider "random" {}
