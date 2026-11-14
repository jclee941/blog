mock_provider "cloudflare" {}
mock_provider "kubernetes" {}
mock_provider "random" {}

variables {
  account_id = "0123456789abcdef0123456789abcdef"
  zone_id    = "fedcba9876543210fedcba9876543210"
}

run "refuses_apex" {
  command = plan
  variables {
    hostname = "jclee.me"
  }
  expect_failures = [var.hostname]
}

run "refuses_wildcard" {
  command = plan
  variables {
    hostname = "*.jclee.me"
  }
  expect_failures = [var.hostname]
}

run "refuses_other_subdomain" {
  command = plan
  variables {
    hostname = "grafana.jclee.me"
  }
  expect_failures = [var.hostname]
}

run "refuses_origin_outside_blog_namespace" {
  command = plan
  variables {
    origin_service = "http://grafana.monitoring.svc.cluster.local:3000"
  }
  expect_failures = [var.origin_service]
}

run "refuses_malformed_account_id" {
  command = plan
  variables {
    account_id = "not-an-id"
  }
  expect_failures = [var.account_id]
}

run "refuses_malformed_zone_id" {
  command = plan
  variables {
    zone_id = "not-an-id"
  }
  expect_failures = [var.zone_id]
}
