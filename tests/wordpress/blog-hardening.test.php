<?php
// Edge cache headers from blog-hardening.php: blog_public_cache_control() on its own for each
// context key, then the whole wp_headers chain for each kind of request WordPress resolves, so a key
// the filter passes from the wrong conditional (or never passes) changes some outcome below.

$html = 'public, max-age=60, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400';
$sitemap = 'public, max-age=300, stale-if-error=86400';
$feed = 'public, max-age=300';

// Every key the filter passes, as on an unlisted page or a tag below BLOG_HUB_MIN_POSTS.
$context = static fn(array $set): array => $set + [
	'has_cache_control' => false,
	'logged_in' => false,
	'method' => 'GET',
	'is_feed' => false,
	'is_archive' => false,
	'is_search' => false,
	'is_singular' => false,
	'is_comment_feed' => false,
	'query_string' => '',
	'is_404' => false,
	'password_required' => false,
	'has_password' => false,
	'is_sitemap_stylesheet' => false,
	'is_sitemap' => false,
	'is_front_page' => false,
	'is_home' => false,
	'is_category' => false,
	'is_post' => false,
	'is_cacheable_page' => false,
	'comments_open' => false,
	'is_hub_tag' => false,
];
$policy = [
	// Public targets.
	'allow-listed page' => [['is_cacheable_page' => true], $html],
	'allow-listed page, HEAD' => [['is_cacheable_page' => true, 'method' => 'HEAD'], $html],
	'topic hub tag' => [['is_hub_tag' => true], $html],
	'sitemap' => [['is_sitemap' => true], $sitemap],
	'post' => [['is_post' => true], $html],
	'posts index' => [['is_home' => true], $html],
	'front page' => [['is_front_page' => true], $html],
	'category' => [['is_category' => true], $html],
	'main feed' => [['is_feed' => true], $feed],
	// Never cached by the edge.
	'unlisted page or thin tag' => [[], null],
	'allow-listed page with open comments' => [['is_cacheable_page' => true, 'comments_open' => true], null],
	'response that already has Cache-Control' => [['is_cacheable_page' => true, 'has_cache_control' => true], null],
	'logged-in visitor' => [['is_cacheable_page' => true, 'logged_in' => true], null],
	'POST' => [['is_cacheable_page' => true, 'method' => 'POST'], null],
	'no method' => [['is_post' => true, 'method' => ''], null],
	'query string' => [['is_cacheable_page' => true, 'query_string' => 'region=서울'], null],
	'locked page' => [['is_cacheable_page' => true, 'password_required' => true], null],
	'unlocked password page' => [['is_cacheable_page' => true, 'has_password' => true], null],
	'unlocked password post' => [['is_post' => true, 'has_password' => true], null],
	'404 on the posts index' => [['is_home' => true, 'is_404' => true], null],
	'search' => [['is_home' => true, 'is_search' => true], null],
	// WordPress 7.1.4 sets sitemap-stylesheet without sitemap and can leave is_home true.
	'sitemap stylesheet on the posts index' => [['is_sitemap_stylesheet' => true, 'is_home' => true], null],
	'sitemap stylesheet' => [['is_sitemap_stylesheet' => true, 'is_sitemap' => true], null],
	'sitemap with a query string' => [['is_sitemap' => true, 'query_string' => 'sitemap=index'], null],
	'sitemap for a logged-in visitor' => [['is_sitemap' => true, 'logged_in' => true], null],
	// Only the main feed: category, search, post comment and comment feeds keep core's headers.
	'category feed' => [['is_feed' => true, 'is_archive' => true], null],
	'search feed' => [['is_feed' => true, 'is_search' => true], null],
	'post comments feed' => [['is_feed' => true, 'is_singular' => true, 'is_comment_feed' => true], null],
	'comments feed' => [['is_feed' => true, 'is_comment_feed' => true], null],
	'main feed for a logged-in visitor' => [['is_feed' => true, 'logged_in' => true], null],
];
foreach ($policy as $label => [$set, $want]) {
	check("blog_public_cache_control: $label", blog_public_cache_control($context($set)), $want);
}

$about = new WP_Post(['ID' => 2, 'post_type' => 'page', 'post_name' => 'about']);
$contact = new WP_Post(['ID' => 3, 'post_type' => 'page', 'post_name' => 'contact']);
$aboutChild = new WP_Post(['ID' => 4, 'post_type' => 'page', 'post_name' => 'about', 'post_parent' => 9]);
$post = new WP_Post(['ID' => 10, 'post_name' => 'rates']);
$lockedPost = new WP_Post(['ID' => 11, 'post_name' => 'members', 'post_password' => 'pw']);
$hub = new WP_Term(['term_id' => 7, 'taxonomy' => 'post_tag', 'slug' => 'loans']);
$thinTag = new WP_Term(['term_id' => 8, 'taxonomy' => 'post_tag', 'slug' => 'one-off']);
$economy = new WP_Term(['term_id' => 3, 'taxonomy' => 'category', 'slug' => 'economy']);
$hubCounts = ['blog_hub_counts' => [7 => BLOG_HUB_MIN_POSTS]];

$page = static fn(WP_Post $page, array $more = []): array => $more + ['is' => ['singular', 'page'], 'queried' => $page];
$single = static fn(WP_Post $post, array $more = []): array => $more + ['is' => ['singular', 'single'], 'queried' => $post];
$tag = static fn(WP_Term $tag): array => ['is' => ['archive', 'tag'], 'queried' => $tag, 'transients' => $hubCounts];
$front = ['is' => ['home', 'front_page']];
$requests = [
	'allow-listed page' => [$page($about), $html],
	'allow-listed page, HEAD' => [$page($about, ['method' => 'HEAD']), $html],
	'allow-listed page with open comments' => [$page($about, ['comments_open' => true]), null],
	'unlisted page' => [$page($contact), null],
	'child page with an allow-listed slug' => [$page($aboutChild), null],
	'locked page' => [$page($about, ['password_required' => true]), null],
	'post' => [$single($post), $html],
	'unlocked password post' => [$single($lockedPost), null],
	'post for a logged-in visitor' => [$single($post, ['logged_in' => true]), null],
	'post with a query string' => [$single($post, ['query' => 'utm_source=x']), null],
	'POST to a post' => [$single($post, ['method' => 'POST']), null],
	'topic hub tag' => [$tag($hub), $html],
	'thin tag' => [$tag($thinTag), null],
	'category' => [['is' => ['archive', 'category'], 'queried' => $economy], $html],
	'front page' => [$front, $html],
	'front page page 2' => [$front + ['vars' => ['paged' => 2]], $html],
	'search' => [['is' => ['search']], null],
	'404' => [['is' => ['404']], null],
	'main feed' => [['is' => ['feed']], $feed],
	'category feed' => [['is' => ['feed', 'archive', 'category'], 'queried' => $economy], null],
	'post comments feed' => [['is' => ['feed', 'singular', 'single', 'comment_feed'], 'queried' => $post], null],
	'sitemap' => [['is' => ['home'], 'vars' => ['sitemap' => 'posts', 'sitemap-subtype' => 'post']], $sitemap],
	'sitemap index' => [['is' => ['home'], 'vars' => ['sitemap' => 'index']], $sitemap],
	'sitemap stylesheet' => [['is' => ['home'], 'vars' => ['sitemap-stylesheet' => 'sitemap']], null],
	'sitemap stylesheet with sitemap set' => [['is' => ['home'], 'vars' => ['sitemap' => 'index', 'sitemap-stylesheet' => 'index']], null],
];
foreach ($requests as $label => [$request, $want]) {
	wp_test_request($request);
	$headers = apply_filters('wp_headers', ['Content-Type' => 'text/html; charset=UTF-8'], null);
	check("wp_headers: $label", $headers['Cache-Control'] ?? null, $want);
}

// Core's nocache headers (logged-in pages, 404s) win in any spelling; an empty one does not count.
$existing = [
	'core Cache-Control' => [['Cache-Control' => 'no-cache, must-revalidate, max-age=0'], 'no-cache, must-revalidate, max-age=0'],
	'lower-case cache-control' => [['cache-control' => 'no-store'], null],
	'empty Cache-Control' => [['Cache-Control' => ''], $html],
];
foreach ($existing as $label => [$headers, $want]) {
	wp_test_request($single($post));
	check("wp_headers: $label", apply_filters('wp_headers', $headers, null)['Cache-Control'] ?? null, $want);
}
wp_test_request($single($post));
check('wp_headers: X-Pingback is dropped', array_key_exists('X-Pingback', apply_filters('wp_headers', ['X-Pingback' => 'https://blog.jclee.me/xmlrpc.php'], null)), false);

check(
	'blog_unindexed_categories derives only non-indexed slugs',
	blog_unindexed_categories(),
	['trends', 'entertainment', 'sports', 'tech', 'life', 'digest']
);
check(
	'blog_unlisted_categories includes automation as well as unindexed slugs',
	blog_unlisted_categories(),
	['automation', 'trends', 'entertainment', 'sports', 'tech', 'life', 'digest']
);

$financeIntents = json_decode((string) file_get_contents(__DIR__ . '/finance-intent.json'), true, 512, JSON_THROW_ON_ERROR);
foreach ($financeIntents as $subject => $intent) {
	check("blog_finance_intent: $subject", blog_finance_intent((string) $subject), $intent);
}

$retiredPaths = [
	'single post slug with slash' => ['/actor-lee-you-jin-marriage/', 'actor-lee-you-jin-marriage'],
	'single post slug without slash' => ['/actor-lee-you-jin-marriage', 'actor-lee-you-jin-marriage'],
	'root path' => ['/', null],
	'nested taxonomy path' => ['/category/economy/', null],
	'date archive path' => ['/2026/12/', null],
	'php file path' => ['/wp-login.php', null],
	'uppercase slug' => ['/Actor-Post/', null],
];
foreach ($retiredPaths as $label => [$path, $want]) {
	check("blog_retired_slug_from_path: $label", blog_retired_slug_from_path($path), $want);
}

$retiredBase = static fn(array $more = []): array => $more + [
	'is_404' => true,
	'logged_in' => false,
	'method' => 'GET',
	'query_string' => '',
	'path' => '/actor-lee-you-jin-marriage/',
];
$retiredRequests = [
	'404 GET single slug' => [$retiredBase(), 'actor-lee-you-jin-marriage'],
	'404 HEAD single slug' => [$retiredBase(['method' => 'HEAD']), 'actor-lee-you-jin-marriage'],
	'non-404 request' => [$retiredBase(['is_404' => false]), null],
	'logged-in preview' => [$retiredBase(['logged_in' => true]), null],
	'POST request' => [$retiredBase(['method' => 'POST']), null],
	'query string request' => [$retiredBase(['query_string' => 'preview=true']), null],
	'nested path' => [$retiredBase(['path' => '/tag/loans/']), null],
];
foreach ($retiredRequests as $label => [$req, $want]) {
	check("blog_is_retired_post_request: $label", blog_is_retired_post_request($req), $want);
}

check(
	'blog_sitemap_paths_for_post uses only wp-sitemap',
	blog_sitemap_paths_for_post(new WP_Post(['post_type' => 'post'])),
	['/wp-sitemap.xml']
);
