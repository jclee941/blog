// Evaluated by the image's wp-config-docker.php (WORDPRESS_CONFIG_EXTRA). Public traffic reaches
// Apache as plain HTTP through the Cloudflare tunnel; the image's wp-config already honours
// X-Forwarded-Proto, and CF-Visitor is honoured here as well.
define('WP_HOME', 'https://blog.jclee.me');
define('WP_SITEURL', 'https://blog.jclee.me');
define('FORCE_SSL_ADMIN', true);
define('WP_AUTO_UPDATE_CORE', 'minor');
define('DISABLE_WP_CRON', false);
define('DISALLOW_FILE_EDIT', true);
define('WP_ENVIRONMENT_TYPE', 'production');
if (isset($_SERVER['HTTP_CF_VISITOR']) && strpos($_SERVER['HTTP_CF_VISITOR'], '"https"') !== false) {
	$_SERVER['HTTPS'] = 'on';
}
