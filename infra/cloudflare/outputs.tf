output "connector_secret" {
  description = "Namespace/name of the Secret holding TUNNEL_TOKEN for cloudflared"
  value       = "${kubernetes_secret_v1.connector_token.metadata[0].namespace}/${kubernetes_secret_v1.connector_token.metadata[0].name}"
}

output "dns_record_id" {
  description = "ID of the proxied blog CNAME record"
  value       = cloudflare_dns_record.main.id
}

output "hostname" {
  description = "Public hostname routed through the tunnel"
  value       = cloudflare_dns_record.main.name
}

output "tunnel_id" {
  description = "UUID of the blog Cloudflare Tunnel"
  value       = cloudflare_zero_trust_tunnel_cloudflared.main.id
}
