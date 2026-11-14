<?php
/**
 * Plugin Name: Blog hardening (managed in deploy/k3s, read-only mount)
 * Description: Disables XML-RPC and pingbacks; allows application passwords for the in-cluster publisher.
 */

// xmlrpc.php defines XMLRPC_REQUEST before loading WordPress, so the endpoint is refused outright.
if (defined('XMLRPC_REQUEST') && XMLRPC_REQUEST) {
	http_response_code(403);
	exit;
}
add_filter('xmlrpc_enabled', '__return_false');
add_filter('xmlrpc_methods', '__return_empty_array');
add_filter('pings_open', '__return_false');
add_filter('wp_headers', function ($headers) {
	unset($headers['X-Pingback']);
	return $headers;
});

// WordPress only offers application passwords over HTTPS. The automated writer calls the REST API
// in-cluster over plain HTTP (Service blog:8080, reachable only from the worker by NetworkPolicy),
// and the public path is HTTPS at Cloudflare, so the HTTPS precondition is lifted here.
add_filter('wp_is_application_passwords_available', '__return_true');
