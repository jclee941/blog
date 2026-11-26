# Authenticates from CLOUDFLARE_API_TOKEN, supplied by CI from a Secret in
# blog. It is never a Terraform variable, so it cannot reach plans.
provider "cloudflare" {}

# In-cluster ServiceAccount (blog/blog-runner) in CI; this provider manages only the
# connector Secret in namespace blog.
provider "kubernetes" {}

provider "random" {}
