# Edge caching of anonymous blog HTML. Cloudflare does not cache HTML by default; this rule opts
# the blog host in, but only as far as the origin allows: WordPress sends Cache-Control only for
# anonymous front page, category archives, posts, /robots.txt and /feed/, and nothing (or its
# nocache headers) elsewhere. bypass_by_default makes Cloudflare cache only responses that carry
# such a header, so a missing header can never cache a personalised page by accident.
#
# The expression is a second line of defence: it keeps admin, login, REST, cron, XML-RPC,
# query-string requests and visitors with WordPress session cookies out of the cache even if the
# origin were to send a cacheable header. It is pinned to var.hostname, so the apex (which only
# redirects to the blog) is never touched. /wp-content/ and /wp-includes/ are left out: the origin
# sends no Cache-Control for static files, so bypass_by_default would stop the edge caching they get
# today from Cloudflare's default per-extension behaviour.
resource "cloudflare_ruleset" "html_cache" {
  zone_id     = var.zone_id
  name        = "blog html cache"
  description = "Managed by Terraform (jclee941/blog infra/cloudflare); caches anonymous blog HTML per origin Cache-Control"
  kind        = "zone"
  phase       = "http_request_cache_settings"

  rules = [
    {
      action      = "set_cache_settings"
      description = "Cache anonymous blog pages according to origin Cache-Control"
      enabled     = true
      expression = join(" and ", [
        "http.host eq \"${var.hostname}\"",
        "not starts_with(http.request.uri.path, \"/wp-content/\")",
        "not starts_with(http.request.uri.path, \"/wp-includes/\")",
        "not starts_with(http.request.uri.path, \"/wp-admin\")",
        "http.request.uri.path ne \"/wp-login.php\"",
        "not starts_with(http.request.uri.path, \"/wp-json\")",
        "http.request.uri.path ne \"/wp-cron.php\"",
        "not starts_with(http.request.uri.path, \"/xmlrpc\")",
        "http.request.uri.query eq \"\"",
        "not (http.cookie contains \"wordpress_logged_in_\" or http.cookie contains \"wp-postpass_\" or http.cookie contains \"comment_author_\" or http.cookie contains \"wordpress_sec_\")",
      ])
      action_parameters = {
        cache = true
        edge_ttl = {
          mode = "bypass_by_default"
        }
        browser_ttl = {
          mode = "respect_origin"
        }
        serve_stale = {
          disable_stale_while_updating = false
        }
      }
    },
  ]
}
