variable "account_id" {
  description = "Cloudflare account ID that owns the blog tunnel"
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.account_id))
    error_message = "account_id must be a 32-character lowercase hex Cloudflare ID."
  }
}

variable "hostname" {
  description = "Exact public hostname routed to the blog; only blog.jclee.me is accepted"
  type        = string
  default     = "blog.jclee.me"

  validation {
    condition     = var.hostname == "blog.jclee.me"
    error_message = "hostname must be exactly blog.jclee.me; wildcards, the apex and other hosts are refused."
  }
}

variable "origin_service" {
  description = "In-cluster URL of the blog Service that the tunnel forwards to"
  type        = string
  default     = "http://blog.blog.svc.cluster.local:8080"

  validation {
    condition     = can(regex("^http://[a-z0-9-]+\\.blog\\.svc\\.cluster\\.local:[0-9]{2,5}$", var.origin_service))
    error_message = "origin_service must be an http:// Service in namespace blog (<name>.blog.svc.cluster.local:<port>)."
  }
}

variable "tunnel_name" {
  description = "Name of the new per-blog remotely managed Cloudflare Tunnel"
  type        = string
  default     = "blog"
}

variable "zone_id" {
  description = "Cloudflare zone ID of jclee.me"
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.zone_id))
    error_message = "zone_id must be a 32-character lowercase hex Cloudflare ID."
  }
}
