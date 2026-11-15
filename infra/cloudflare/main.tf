resource "random_id" "tunnel_secret" {
  byte_length = 32
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "main" {
  account_id    = var.account_id
  name          = var.tunnel_name
  config_src    = "cloudflare"
  tunnel_secret = random_id.tunnel_secret.b64_std
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "main" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.main.id

  config = {
    ingress = [
      {
        hostname = var.hostname
        service  = var.origin_service
      },
      {
        hostname = local.apex_hostname
        service  = var.origin_service
      },
      {
        # Terminal catch-all: every other hostname gets 404.
        service = "http_status:404"
      },
    ]
  }
}

resource "cloudflare_dns_record" "main" {
  zone_id = var.zone_id
  name    = var.hostname
  type    = "CNAME"
  content = local.tunnel_cname_target
  proxied = true
  ttl     = 1
  comment = "Managed by Terraform (jclee941/blog infra/cloudflare)"
}

# Flattened apex CNAME; the zone's MX/TXT records at the apex are left untouched.
resource "cloudflare_dns_record" "apex" {
  zone_id = var.zone_id
  name    = local.apex_hostname
  type    = "CNAME"
  content = local.tunnel_cname_target
  proxied = true
  ttl     = 1
  comment = "Managed by Terraform (jclee941/blog infra/cloudflare); redirects to the blog"
}

data "cloudflare_zero_trust_tunnel_cloudflared_token" "main" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.main.id
}

# Delivered in-cluster only; consumed by the cloudflared Deployment through
# secretKeyRef (name blog-cloudflared-token, key TUNNEL_TOKEN).
resource "kubernetes_secret_v1" "connector_token" {
  metadata {
    name      = local.connector_secret_name
    namespace = local.connector_secret_namespace
  }

  data = {
    TUNNEL_TOKEN = data.cloudflare_zero_trust_tunnel_cloudflared_token.main.token
  }
}
