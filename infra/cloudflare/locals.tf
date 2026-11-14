locals {
  connector_secret_name      = "blog-cloudflared-token"
  connector_secret_namespace = "blog"
  tunnel_cname_target        = "${cloudflare_zero_trust_tunnel_cloudflared.main.id}.cfargotunnel.com"
}
