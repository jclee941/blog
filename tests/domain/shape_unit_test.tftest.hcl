# Mock-provider tests: no credentials, network or real resources involved.
mock_provider "cloudflare" {
  mock_resource "cloudflare_zero_trust_tunnel_cloudflared" {
    defaults = {
      id = "f70ff985-a4ef-4643-bbbc-4a0ed4fc8415"
    }
  }

  mock_data "cloudflare_zero_trust_tunnel_cloudflared_token" {
    defaults = {
      token = "mock-token-not-a-secret"
    }
  }
}

mock_provider "kubernetes" {}
mock_provider "random" {}

variables {
  account_id = "0123456789abcdef0123456789abcdef"
  zone_id    = "fedcba9876543210fedcba9876543210"
}

run "exact_proxied_cname_to_new_tunnel" {
  command = apply

  assert {
    condition     = cloudflare_dns_record.main.name == "blog.jclee.me" && cloudflare_dns_record.main.type == "CNAME"
    error_message = "Exactly one CNAME for blog.jclee.me is expected"
  }

  assert {
    condition     = cloudflare_dns_record.main.proxied == true && cloudflare_dns_record.main.ttl == 1
    error_message = "Record must be proxied with automatic TTL"
  }

  assert {
    condition     = cloudflare_dns_record.main.content == "f70ff985-a4ef-4643-bbbc-4a0ed4fc8415.cfargotunnel.com"
    error_message = "CNAME must target the new blog tunnel only"
  }

  assert {
    condition     = cloudflare_dns_record.main.zone_id == var.zone_id
    error_message = "Record must be created in the supplied jclee.me zone"
  }
}

run "apex_is_proxied_cname_to_same_tunnel" {
  command = apply

  assert {
    condition = (
      cloudflare_dns_record.apex.name == "jclee.me" && cloudflare_dns_record.apex.type == "CNAME" &&
      cloudflare_dns_record.apex.proxied == true &&
      cloudflare_dns_record.apex.content == "f70ff985-a4ef-4643-bbbc-4a0ed4fc8415.cfargotunnel.com"
    )
    error_message = "The apex must be a proxied CNAME to the blog tunnel"
  }
}

run "tunnel_is_remotely_managed" {
  command = apply

  assert {
    condition     = cloudflare_zero_trust_tunnel_cloudflared.main.config_src == "cloudflare"
    error_message = "Tunnel must be remotely managed"
  }

  assert {
    condition     = cloudflare_zero_trust_tunnel_cloudflared.main.name == "blog"
    error_message = "Tunnel name must be blog"
  }
}

run "ingress_has_service_route_and_terminal_catch_all" {
  command = apply

  assert {
    condition     = length(cloudflare_zero_trust_tunnel_cloudflared_config.main.config.ingress) == 3
    error_message = "Exactly the blog route, the apex route and a catch-all are expected"
  }

  assert {
    condition = (
      cloudflare_zero_trust_tunnel_cloudflared_config.main.config.ingress[0].hostname == "blog.jclee.me" &&
      cloudflare_zero_trust_tunnel_cloudflared_config.main.config.ingress[0].service == "http://blog.blog.svc.cluster.local:8080"
    )
    error_message = "First rule must route blog.jclee.me to the blog Service"
  }

  assert {
    condition = (
      cloudflare_zero_trust_tunnel_cloudflared_config.main.config.ingress[1].hostname == "jclee.me" &&
      cloudflare_zero_trust_tunnel_cloudflared_config.main.config.ingress[1].service == "http://blog.blog.svc.cluster.local:8080"
    )
    error_message = "Second rule must route the apex to the blog Service"
  }

  assert {
    condition = (
      cloudflare_zero_trust_tunnel_cloudflared_config.main.config.ingress[2].service == "http_status:404" &&
      try(cloudflare_zero_trust_tunnel_cloudflared_config.main.config.ingress[2].hostname, null) == null
    )
    error_message = "Last rule must be a hostname-less http_status:404 catch-all"
  }
}

run "connector_secret_stays_in_blog_namespace" {
  command = apply

  assert {
    condition     = kubernetes_secret_v1.connector_token.metadata[0].namespace == "blog" && kubernetes_secret_v1.connector_token.metadata[0].name == "blog-cloudflared-token"
    error_message = "Connector token Secret must be blog/blog-cloudflared-token"
  }

  assert {
    condition     = nonsensitive(contains(keys(kubernetes_secret_v1.connector_token.data), "TUNNEL_TOKEN"))
    error_message = "Secret must expose TUNNEL_TOKEN"
  }
}

run "outputs_reference_secret_not_token" {
  command = apply

  assert {
    condition     = output.connector_secret == "blog/blog-cloudflared-token"
    error_message = "Output must name the connector Secret, never carry the token"
  }
}
