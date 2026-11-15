locals {
  connector_secret_name      = "blog-cloudflared-token"
  connector_secret_namespace = "blog"
  tunnel_cname_target        = "${cloudflare_zero_trust_tunnel_cloudflared.main.id}.cfargotunnel.com"
  # The zone apex reaches the blog only so WordPress can answer /ads.txt and 301 everything else to
  # var.hostname (AdSense verifies the registrable domain, not the subdomain). Fixed, not an input.
  apex_hostname = "jclee.me"
}
