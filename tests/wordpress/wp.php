<?php
// Stand-ins for the WordPress API that the mu-plugins call while loading and in the cases under
// test. Hooks run in priority order with their accepted argument count, as core runs them. A case
// describes the request WordPress resolved with wp_test_request(); every conditional tag, query
// var and visitor state it leaves out is false or empty.

if (!defined('HOUR_IN_SECONDS')) {
	define('HOUR_IN_SECONDS', 3600);
}
if (!defined('DAY_IN_SECONDS')) {
	define('DAY_IN_SECONDS', 86400);
}

final class WP_Post {
	public $ID = 0;
	public $post_type = 'post';
	public $post_status = 'publish';
	public $post_name = '';
	public $post_title = '';
	public $post_excerpt = '';
	public $post_content = '';
	public $post_password = '';
	// Core casts ID and post_parent to int (sanitize_post_field); the plugins compare them strictly.
	public $post_parent = 0;

	public function __construct(array $fields = []) {
		foreach ($fields as $name => $value) {
			$this->$name = $value;
		}
	}
}

final class WP_Term {
	public $term_id = 0;
	public $name = '';
	public $slug = '';
	public $taxonomy = '';
	public $description = '';
	public $count = 0;

	public function __construct(array $fields = []) {
		foreach ($fields as $name => $value) {
			$this->$name = $value;
		}
	}
}

$wp_test_hooks = [];

function add_filter($hook_name, $callback, $priority = 10, $accepted_args = 1) {
	global $wp_test_hooks;
	$wp_test_hooks[$hook_name][$priority][] = [$callback, $accepted_args];
	return true;
}

function add_action($hook_name, $callback, $priority = 10, $accepted_args = 1) {
	return add_filter($hook_name, $callback, $priority, $accepted_args);
}

// Shortcodes render only inside page content, which no case renders.
function add_shortcode($tag, $callback) {
}

function apply_filters($hook_name, $value, ...$args) {
	global $wp_test_hooks;
	$priorities = $wp_test_hooks[$hook_name] ?? [];
	ksort($priorities);
	foreach ($priorities as $callbacks) {
		foreach ($callbacks as [$callback, $accepted]) {
			$value = $callback(...array_slice([$value, ...$args], 0, $accepted));
		}
	}
	return $value;
}

$wp_test_request = [];

function wp_test_request(array $request): void {
	global $wp_test_request;
	$wp_test_request = $request + [
		'is' => [],
		'queried' => null,
		'vars' => [],
		'transients' => [],
		'logged_in' => false,
		'comments_open' => false,
		'password_required' => false,
	];
	$_SERVER['REQUEST_METHOD'] = $request['method'] ?? 'GET';
	$_SERVER['QUERY_STRING'] = $request['query'] ?? '';
}

function wp_test_is(string $tag): bool {
	global $wp_test_request;
	return in_array($tag, $wp_test_request['is'], true);
}

// The argument check of WP_Query::is_page(), is_category() and the like: no argument matches, and
// otherwise one of the queried object's fields must equal one of the given values as a string.
function wp_test_queried_matches($filter, array $fields): bool {
	if (empty($filter)) {
		return true;
	}
	$queried = get_queried_object();
	if ($queried === null) {
		return false;
	}
	$filter = array_map('strval', (array) $filter);
	foreach ($fields as $field) {
		if (in_array((string) $queried->$field, $filter, true)) {
			return true;
		}
	}
	return false;
}

function get_queried_object() {
	global $wp_test_request;
	return $wp_test_request['queried'];
}

function get_query_var($query_var, $default_value = '') {
	global $wp_test_request;
	return $wp_test_request['vars'][$query_var] ?? $default_value;
}

function get_transient($transient) {
	global $wp_test_request;
	return $wp_test_request['transients'][$transient] ?? false;
}

function is_singular($post_types = '') {
	return wp_test_is('singular') && wp_test_queried_matches($post_types, ['post_type']);
}

function is_page($page = '') {
	return wp_test_is('page') && wp_test_queried_matches($page, ['ID', 'post_name', 'post_title']);
}

function is_category($category = '') {
	return wp_test_is('category') && wp_test_queried_matches($category, ['term_id', 'slug', 'name']);
}

function is_tag($tag = '') {
	return wp_test_is('tag') && wp_test_queried_matches($tag, ['term_id', 'slug', 'name']);
}

function is_feed($feeds = '') {
	return wp_test_is('feed');
}

function is_archive() {
	return wp_test_is('archive');
}

function is_search() {
	return wp_test_is('search');
}

function is_comment_feed() {
	return wp_test_is('comment_feed');
}

function is_404() {
	return wp_test_is('404');
}

function is_front_page() {
	return wp_test_is('front_page');
}

function is_home() {
	return wp_test_is('home');
}

function is_paged() {
	return wp_test_is('paged');
}

function home_url($path = '') {
	return 'https://example.test' . $path;
}

function get_the_ID() {
	return get_queried_object()?->ID;
}

function esc_url($url) {
	return htmlspecialchars($url, ENT_QUOTES, 'UTF-8');
}

function is_user_logged_in() {
	global $wp_test_request;
	return $wp_test_request['logged_in'];
}

function comments_open($post = null) {
	global $wp_test_request;
	return $wp_test_request['comments_open'];
}

function post_password_required($post = null) {
	global $wp_test_request;
	return $wp_test_request['password_required'];
}

function wp_strip_all_tags($text, $remove_breaks = false) {
	if (is_null($text)) {
		return '';
	}
	$text = preg_replace('@<(script|style)[^>]*?>.*?</\\1>@si', '', (string) $text);
	$text = strip_tags((string) $text);
	if ($remove_breaks) {
		$text = (string) preg_replace('/[\r\n\t ]+/', ' ', $text);
	}
	return trim($text);
}

function wp_json_encode($value, int $flags = 0, int $depth = 512) {
	return json_encode($value, $flags, $depth);
}
