<?php
/**
 * Plugin Name: Blog hardening and Korean polish (managed in deploy/k3s, read-only mount)
 * Description: Disables XML-RPC and pingbacks; allows application passwords for the in-cluster publisher; serves ads.txt and the IndexNow key; sets the Korean tagline fallback; search engine metadata (description, Open Graph, JSON-LD), sitemap scope and IndexNow pings. Presentation lives in blog-magazine.php.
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

// Ensure a Korean site tagline is always available even before wp-setup updates the option.
add_filter('option_blogdescription', function ($value) {
	$trimmed = is_string($value) ? trim($value) : '';
	if ($trimmed === '' || $trimmed === 'Just another WordPress site' || $trimmed === '또 다른 워드프레스 사이트') {
		return '지금 가장 뜨거운 이야기를 차분하게 정리합니다';
	}
	return $value;
});

// AdSense publisher id. Site Kit's AdSense module places the loader tag; only ads.txt lives here.
const BLOG_ADSENSE_CLIENT = 'ca-pub-9262018159348215';

// IndexNow (Bing, Naver, Yandex, Seznam). The key is public by design: search engines fetch
// /<key>.txt to confirm that whoever announces URLs for this host controls it.
const BLOG_INDEXNOW_KEY = '6f87051abf76bb4467826beced697995';

// /ads.txt authorizes the publisher id and /<key>.txt proves the IndexNow key; there are no physical
// files, so Apache hands the request to WordPress and it is answered before routing would turn it
// into a 404. The zone apex is routed here too (infra/cloudflare) because AdSense verifies jclee.me:
// it gets these files, every other apex request is sent permanently to the same path on the blog host.
add_action('init', function () {
	$uri = (string) ($_SERVER['REQUEST_URI'] ?? '/');
	$path = parse_url($uri, PHP_URL_PATH);
	$files = [
		'/ads.txt' => sprintf("google.com, %s, DIRECT, f08c47fec0942fa0\n", substr(BLOG_ADSENSE_CLIENT, strlen('ca-'))),
		'/' . BLOG_INDEXNOW_KEY . '.txt' => BLOG_INDEXNOW_KEY,
	];
	if (!isset($files[$path])) {
		if (strtolower((string) ($_SERVER['HTTP_HOST'] ?? '')) === 'jclee.me') {
			header('Location: https://blog.jclee.me' . (str_starts_with($uri, '/') ? $uri : '/'), true, 301);
			exit;
		}
		return;
	}
	header('Content-Type: text/plain; charset=utf-8');
	header('Cache-Control: public, max-age=86400');
	echo $files[$path];
	exit;
}, 0);

// --- Search engines ------------------------------------------------------------------------------
// No SEO plugin: the description, Open Graph tags and JSON-LD below are all a news blog needs.

// Naver Search Advisor site ownership. Google is verified through Site Kit.
add_action('wp_head', function () {
	echo "<meta name=\"naver-site-verification\" content=\"fd93d847ff405bc0d1a09077cb7306b3c87d799a\">\n";
}, 1);

// Rendered WordPress text carries HTML entities (&#x27;, &#8217;); metadata wants the characters,
// escaped again only by the printer (esc_attr, wp_json_encode).
function blog_plain_text(string $html): string {
	return html_entity_decode(wp_strip_all_tags($html), ENT_QUOTES | ENT_HTML5, 'UTF-8');
}

function blog_meta_description(): string {
	if (is_front_page() || is_home()) {
		$raw = (string) get_bloginfo('description', 'display');
	} else {
		$post = is_singular() ? get_queried_object() : null;
		if (!$post instanceof WP_Post) {
			return '';
		}
		$raw = has_excerpt($post)
			? $post->post_excerpt
			: wp_trim_words(wp_strip_all_tags((string) $post->post_content), 36, '…');
	}
	return trim((string) preg_replace('/\s+/u', ' ', blog_plain_text($raw)));
}

// Comments are closed, so no comments feed is advertised in <head>. feed_links_extra stays: it
// advertises each category's own feed on category archives.
add_filter('feed_links_show_comments_feed', '__return_false');
add_filter('feed_links_extra_show_post_comments_feed', '__return_false');

// Description, Open Graph / Twitter card (link previews in KakaoTalk, Naver, X) and JSON-LD:
// BlogPosting on posts (Google article rich results), WebSite with a search action on the front page.
add_action('wp_head', function () {
	$front = is_front_page() || is_home();
	$queried = is_singular() ? get_queried_object() : null;
	$post = $queried instanceof WP_Post ? $queried : null;
	if (!$front && $post === null) {
		return;
	}
	$site = (string) get_bloginfo('name');
	$description = blog_meta_description();
	$article = $post !== null && $post->post_type === 'post';
	$url = $post !== null ? (string) get_permalink($post) : home_url('/');
	$title = $post !== null ? blog_plain_text(get_the_title($post)) : $site;
	$image = $post !== null && has_post_thumbnail($post) ? (string) get_the_post_thumbnail_url($post, 'full') : '';
	if ($image === '' && $post === null) {
		// Home and archives: preview with the latest post's featured image.
		$latest = get_posts(['numberposts' => 1, 'post_type' => 'post', 'meta_key' => '_thumbnail_id', 'fields' => 'ids']);
		$image = $latest ? (string) get_the_post_thumbnail_url((int) $latest[0], 'full') : '';
	}
	$published = $article ? (string) get_post_time('c', true, $post) : '';
	$modified = $article ? (string) get_post_modified_time('c', true, $post) : '';

	if ($description !== '') {
		printf("<meta name=\"description\" content=\"%s\">\n", esc_attr($description));
	}
	$properties = [
		'og:locale' => 'ko_KR',
		'og:site_name' => $site,
		'og:type' => $article ? 'article' : 'website',
		'og:title' => $title,
		'og:url' => $url,
		'og:description' => $description,
		// Pages and posts without a featured image still preview with the site icon (blog-magazine.php).
		'og:image' => $image !== '' ? $image : home_url('/apple-touch-icon.png'),
		'article:published_time' => $published,
		'article:modified_time' => $modified,
	];
	foreach ($properties as $property => $content) {
		if ($content !== '') {
			printf("<meta property=\"%s\" content=\"%s\">\n", esc_attr($property), esc_attr($content));
		}
	}
	printf("<meta name=\"twitter:card\" content=\"%s\">\n", $image !== '' ? 'summary_large_image' : 'summary');

	$owner = ['@type' => 'Organization', 'name' => $site, 'url' => home_url('/')];
	if ($article) {
		$data = [
			'@context' => 'https://schema.org',
			'@type' => 'BlogPosting',
			'headline' => $title,
			'description' => $description,
			'url' => $url,
			'mainEntityOfPage' => $url,
			'datePublished' => $published,
			'dateModified' => $modified,
			'inLanguage' => 'ko-KR',
			'author' => $owner,
			'publisher' => $owner,
			'articleSection' => wp_list_pluck(get_the_category($post->ID), 'name'),
		] + ($image !== '' ? ['image' => [$image]] : []);
	} elseif ($front) {
		$data = [
			'@context' => 'https://schema.org',
			'@type' => 'WebSite',
			'name' => $site,
			'description' => $description,
			'url' => home_url('/'),
			'inLanguage' => 'ko-KR',
			'publisher' => $owner,
			'potentialAction' => [
				'@type' => 'SearchAction',
				'target' => home_url('/?s={search_term_string}'),
				'query-input' => 'required name=search_term_string',
			],
		];
	} else {
		return;
	}
	printf(
		"<script type=\"application/ld+json\">%s</script>\n",
		wp_json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_HEX_TAG)
	);
}, 1);

// Sitemap: posts, pages and categories. The users sitemap would publish the author slug (the admin
// login) and tag archives are thin copies of the posts they list.
add_filter('wp_sitemaps_add_provider', function ($provider, $name) {
	return $name === 'users' ? false : $provider;
}, 10, 2);
// The sitemaps are served as plain XML. Core's XSL stylesheet only prettifies them for people, and
// browsers are dropping XSLT (Chrome warns on every sitemap); crawlers never use it.
add_filter('wp_sitemaps_stylesheet_url', '__return_false');
add_filter('wp_sitemaps_stylesheet_index_url', '__return_false');
add_filter('wp_sitemaps_taxonomies', function ($taxonomies) {
	unset($taxonomies['post_tag']);
	return $taxonomies;
});

// On a single-author blog the author archive repeats the front page and exposes the login slug
// (also reachable as /?author=1), so it is sent home.
add_action('template_redirect', function () {
	if (is_author()) {
		wp_safe_redirect(home_url('/'), 301);
		exit;
	}
});

// Thin listings stay out of the index; their links are still followed.
add_filter('wp_robots', function ($robots) {
	if (is_tag() || is_search() || is_404()) {
		$robots['noindex'] = true;
		$robots['follow'] = true;
	}
	return $robots;
});

// A post that becomes or stays published (the writer publishes and refreshes through REST) is
// announced to IndexNow at once instead of waiting for the next crawl. A failed ping only delays
// discovery, so it is logged and the save goes on.
add_action('transition_post_status', function ($new_status, $old_status, $post) {
	if ($new_status !== 'publish' || !$post instanceof WP_Post || !in_array($post->post_type, ['post', 'page'], true)) {
		return;
	}
	// Only the public host owns the key; a local or staging copy must not announce its URLs.
	if (wp_parse_url(home_url(), PHP_URL_HOST) !== 'blog.jclee.me') {
		return;
	}
	$response = wp_remote_post('https://api.indexnow.org/indexnow', [
		'timeout' => 5,
		'headers' => ['Content-Type' => 'application/json; charset=utf-8'],
		'body' => wp_json_encode([
			'host' => (string) wp_parse_url(home_url(), PHP_URL_HOST),
			'key' => BLOG_INDEXNOW_KEY,
			'keyLocation' => home_url('/' . BLOG_INDEXNOW_KEY . '.txt'),
			'urlList' => [(string) get_permalink($post)],
		]),
	]);
	$code = is_wp_error($response) ? $response->get_error_message() : wp_remote_retrieve_response_code($response);
	if (!in_array($code, [200, 202], true)) {
		error_log(sprintf('blog: IndexNow ping for post %d failed: %s', $post->ID, (string) $code));
	}
}, 10, 3);
