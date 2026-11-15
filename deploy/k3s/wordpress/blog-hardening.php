<?php
/**
 * Plugin Name: Blog hardening and Korean polish (managed in deploy/k3s, read-only mount)
 * Description: Disables XML-RPC and pingbacks; allows application passwords for the in-cluster publisher; configures Korean typography (Pretendard), post list/article styling, GeneratePress footer credit, and front-page meta description.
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
		return '오늘 많이 찾아본 검색어, 무슨 일인지 정리합니다';
	}
	return $value;
});

// Show the site tagline in GeneratePress's header branding block.
add_filter('generate_option_defaults', function ($defaults) {
	if (is_array($defaults)) {
		$defaults['hide_tagline'] = false;
	}
	return $defaults;
});

// Single-author blog: the byline repeats the same name on every post, so only the date is shown.
add_filter('generate_post_author', '__return_false');

// One reading column: no sidebar. Search moves into the header; the list shows category and date
// above the title and nothing below the excerpt; a post ends with its tags and prev/next links.
add_filter('generate_sidebar_layout', function () {
	return 'no-sidebar';
});
add_filter('generate_header_entry_meta_items', function () {
	return ['categories', 'date'];
});
add_filter('generate_footer_entry_meta_items', function () {
	return is_singular() ? ['tags', 'post-navigation'] : [];
});
add_action('generate_after_header_content', function () {
	get_search_form();
});

// Without an assigned menu GeneratePress still renders an empty mobile menu toggle; flag that case
// so the stylesheet below can hide it (assigning a menu in wp-admin brings the toggle back).
add_filter('body_class', function ($classes) {
	if (!has_nav_menu('primary')) {
		$classes[] = 'blog-no-primary-menu';
	}
	return $classes;
});

// Pretendard (OFL) for Korean text; version pinned, dynamic subset so a page loads only its glyphs.
add_action('wp_enqueue_scripts', function () {
	wp_enqueue_style(
		'blog-pretendard',
		'https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css',
		[],
		null
	);
});
add_filter('wp_resource_hints', function ($urls, $relation) {
	if ($relation === 'preconnect') {
		$urls[] = ['href' => 'https://cdn.jsdelivr.net', 'crossorigin' => 'anonymous'];
	}
	return $urls;
}, 10, 2);

// AdSense publisher id. Site Kit's AdSense module places the loader tag; only ads.txt lives here.
const BLOG_ADSENSE_CLIENT = 'ca-pub-9262018159348215';

// /ads.txt authorizes the publisher id; there is no physical file, so Apache hands the request to
// WordPress and it is answered before routing would turn it into a 404. The zone apex is routed
// here too (infra/cloudflare) because AdSense verifies jclee.me: it gets ads.txt, every other apex
// request is sent permanently to the same path on the blog host.
add_action('init', function () {
	$uri = (string) ($_SERVER['REQUEST_URI'] ?? '/');
	$path = parse_url($uri, PHP_URL_PATH);
	if ($path !== '/ads.txt') {
		if (strtolower((string) ($_SERVER['HTTP_HOST'] ?? '')) === 'jclee.me') {
			header('Location: https://blog.jclee.me' . (str_starts_with($uri, '/') ? $uri : '/'), true, 301);
			exit;
		}
		return;
	}
	header('Content-Type: text/plain; charset=utf-8');
	header('Cache-Control: public, max-age=86400');
	printf("google.com, %s, DIRECT, f08c47fec0942fa0\n", substr(BLOG_ADSENSE_CLIENT, strlen('ca-')));
	exit;
}, 0);

// Replace GeneratePress's default footer credit with the site copyright line.
add_filter('generate_copyright', function () {
	return '<span class="copyright">&copy; 2026 ' . esc_html(get_bloginfo('name')) . '</span>';
});

// Output a clean meta description on the front page and singular posts without a heavy SEO plugin.
add_action('wp_head', function () {
	if (is_front_page() || is_home()) {
		$description = trim(wp_strip_all_tags((string) get_bloginfo('description', 'display')));
		if ($description !== '') {
			printf("<meta name=\"description\" content=\"%s\">\n", esc_attr($description));
		}
		return;
	}
	if (is_singular()) {
		$post = get_queried_object();
		if ($post instanceof WP_Post) {
			$raw = has_excerpt($post)
				? $post->post_excerpt
				: wp_trim_words(wp_strip_all_tags((string) $post->post_content), 36, '…');
			$description = trim((string) preg_replace('/\s+/u', ' ', wp_strip_all_tags((string) $raw)));
			if ($description !== '') {
				printf("<meta name=\"description\" content=\"%s\">\n", esc_attr($description));
			}
		}
	}
}, 1);

// Typography and layout for the single reading column (see the hooks above).
add_action('wp_head', function () {
	?>
	<style id="blog-korean-polish-css">
	:root {
		--blog-selection-bg: rgba(30, 115, 190, 0.16);
		--blog-font: "Pretendard Variable", Pretendard, -apple-system, BlinkMacSystemFont,
			"Apple SD Gothic Neo", "Noto Sans KR", "Malgun Gothic", system-ui, sans-serif;
		--blog-line: rgba(0, 0, 0, 0.08);
		--blog-column: 720px;
	}
	body,
	button,
	input,
	select,
	textarea {
		font-family: var(--blog-font);
	}
	body {
		background: var(--base-3);
		line-height: 1.7;
	}
	::selection {
		background-color: var(--blog-selection-bg);
		color: var(--contrast);
	}
	input,
	textarea,
	[contenteditable="true"] {
		caret-color: var(--accent);
	}
	input::placeholder,
	textarea::placeholder {
		color: var(--contrast-2);
		opacity: 1;
	}
	a {
		text-underline-offset: 0.2em;
		text-decoration-thickness: 1px;
	}
	:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
	body,
	h1, h2, h3, h4, h5, h6,
	p, li, dt, dd, blockquote, figcaption, th, td,
	.main-title, .site-description,
	.entry-title, .entry-content, .entry-summary, .entry-meta {
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
	h1, h2, h3, h4,
	.entry-title {
		text-wrap: balance;
	}
	pre, code, kbd, samp {
		word-break: normal;
	}
	pre {
		overflow-x: auto;
		overflow-wrap: normal;
	}
	:not(pre) > code {
		overflow-wrap: anywhere;
	}
	.blog-no-primary-menu .mobile-menu-control-wrapper,
	.blog-no-primary-menu #site-navigation {
		display: none;
	}

	/* One column for header, content and footer. */
	body .grid-container {
		max-width: calc(var(--blog-column) + 48px);
	}
	.site-content,
	.content-area,
	.site-main,
	.inside-article,
	.entry-header,
	.entry-content,
	.entry-summary {
		min-width: 0;
		max-width: 100%;
	}
	.site-content .content-area {
		width: 100%;
	}
	.site-header {
		border-bottom: 1px solid var(--blog-line);
	}
	.inside-header {
		gap: 16px 24px;
		padding: 28px 24px;
	}
	.site-branding {
		min-width: 0;
	}
	.main-title {
		font-size: 1.5rem;
		line-height: 1.35;
		font-weight: 800;
		letter-spacing: -0.02em;
	}
	.main-title a {
		color: var(--contrast);
		text-decoration: none;
	}
	.site-description {
		margin-top: 4px;
		font-size: 0.875rem;
		line-height: 1.5;
		color: var(--contrast-2);
	}
	.inside-header .search-form {
		position: relative;
		display: flex;
		margin-left: auto;
		width: 220px;
	}
	.inside-header .search-form label {
		flex: 1 1 auto;
		margin: 0;
	}
	.inside-header .search-field {
		width: 100%;
		height: 44px;
		padding: 0 44px 0 16px;
		border: 1px solid var(--blog-line);
		border-radius: 999px;
		background: var(--base-2);
		font-size: 0.9375rem;
		color: var(--contrast);
	}
	.inside-header .search-field:focus {
		background: var(--base-3);
		border-color: var(--contrast-3);
	}
	.inside-header .search-submit {
		position: absolute;
		top: 0;
		right: 0;
		width: 44px;
		height: 44px;
		padding: 0;
		border: 0;
		border-radius: 999px;
		background: transparent;
		color: var(--contrast-2);
		display: grid;
		place-items: center;
	}
	.inside-header .search-submit:hover {
		background: transparent;
		color: var(--contrast);
	}

	/* Posts are rows divided by hairlines, not boxed cards. */
	.separate-containers .site-main {
		margin: 0 0 48px;
	}
	.separate-containers .site-main > * {
		margin-bottom: 0;
	}
	.separate-containers .inside-article {
		padding: 36px 24px;
		background: transparent;
		border-bottom: 1px solid var(--blog-line);
	}
	.separate-containers.single .inside-article {
		padding-top: 48px;
		border-bottom: 0;
	}
	.entry-header .entry-meta {
		margin: 0 0 10px;
		font-size: 0.875rem;
		color: var(--contrast-2);
	}
	.entry-header {
		display: flex;
		flex-direction: column;
	}
	.entry-header .entry-meta {
		order: -1;
	}
	.entry-meta .gp-icon {
		display: none;
	}
	.entry-header .cat-links a {
		color: var(--accent);
		font-weight: 600;
		text-decoration: none;
	}
	.entry-header .cat-links::after {
		content: "\00B7";
		margin: 0 0.45em;
		color: var(--contrast-3);
	}
	.entry-meta a {
		color: var(--contrast-2);
		text-decoration: none;
	}
	.entry-meta a:hover {
		color: var(--accent);
		text-decoration: underline;
	}
	.entry-title {
		font-size: 1.375rem;
		line-height: 1.4;
		font-weight: 700;
		letter-spacing: -0.015em;
	}
	.entry-title a {
		color: var(--contrast);
		text-decoration: none;
	}
	.entry-title a:hover {
		color: var(--accent);
	}
	.single .entry-title,
	.page .entry-title,
	h1 {
		font-size: 2.125rem;
		line-height: 1.3;
		font-weight: 800;
		letter-spacing: -0.025em;
	}
	.entry-summary,
	.entry-summary:not(:first-child) {
		margin-top: 10px;
		color: var(--contrast-2);
	}
	.entry-summary p {
		display: -webkit-box;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		overflow: hidden;
		margin-bottom: 0;
	}

	/* Article body. */
	.single .entry-content {
		margin-top: 32px;
		font-size: 1.0625rem;
		line-height: 1.85;
	}
	.entry-content h2 {
		font-size: 1.5rem;
		line-height: 1.35;
		font-weight: 700;
		margin-top: 2.2em;
		margin-bottom: 0.7em;
	}
	.entry-content h3 {
		font-size: 1.1875rem;
		line-height: 1.45;
		font-weight: 700;
		margin-top: 1.8em;
		margin-bottom: 0.6em;
	}
	.entry-content h4 {
		font-size: 1.0625rem;
		line-height: 1.5;
		font-weight: 700;
		margin-top: 1.5em;
		margin-bottom: 0.5em;
	}
	.entry-content a {
		text-decoration-color: rgba(30, 115, 190, 0.45);
	}
	.entry-content a:hover {
		text-decoration-color: currentColor;
	}
	.entry-content blockquote {
		margin-left: 0;
		padding: 16px 20px;
		border-left: 0;
		border-radius: 8px;
		background: var(--base-2);
		font-style: normal;
	}
	.entry-content :not(pre) > code {
		padding: 0.1em 0.35em;
		border-radius: 4px;
		background: var(--base-2);
		font-size: 0.9em;
	}
	.entry-content pre {
		padding: 16px 20px;
		border-radius: 8px;
		background: var(--base-2);
		font-size: 0.875rem;
		line-height: 1.6;
	}

	/* End of a post: quiet tag chips, then previous/next links. */
	.single footer.entry-meta {
		margin-top: 48px;
		padding-top: 24px;
		border-top: 1px solid var(--blog-line);
	}
	.single .tags-links {
		display: block;
		font-size: 0;
	}
	.single .tags-links a {
		display: inline-block;
		margin: 0 6px 8px 0;
		padding: 4px 12px;
		border-radius: 999px;
		background: var(--base-2);
		font-size: 0.8125rem;
		line-height: 1.6;
		color: var(--contrast-2);
	}
	.single .tags-links a:hover {
		color: var(--contrast);
		text-decoration: none;
	}
	.post-navigation {
		margin-top: 16px;
		font-size: 0.9375rem;
	}
	.post-navigation .nav-previous,
	.post-navigation .nav-next {
		padding: 6px 0;
	}
	.post-navigation a {
		color: var(--contrast);
		text-decoration: none;
	}
	.post-navigation a:hover {
		color: var(--accent);
	}
	/* The meta icons are hidden above, so the direction is spelled out. */
	.post-navigation .nav-previous a::before,
	.post-navigation .nav-next a::before {
		display: block;
		margin-bottom: 2px;
		font-size: 0.8125rem;
		color: var(--contrast-2);
	}
	.post-navigation .nav-previous a::before {
		content: "이전 글";
	}
	.post-navigation .nav-next a::before {
		content: "다음 글";
	}
	.paging-navigation {
		background: transparent;
		padding: 0;
	}
	.site-info {
		background: transparent;
		border-top: 1px solid var(--blog-line);
		font-size: 0.8125rem;
		color: var(--contrast-2);
	}

	@media (max-width: 768px) {
		.inside-header {
			flex-wrap: wrap;
			padding: 20px;
		}
		.inside-header .search-form {
			margin-left: 0;
			width: 100%;
		}
		.separate-containers .inside-article {
			padding: 28px 20px;
		}
		.separate-containers.single .inside-article {
			padding-top: 32px;
		}
		.main-title {
			font-size: 1.375rem;
		}
		.entry-title {
			font-size: 1.25rem;
		}
		.single .entry-title,
		.page .entry-title,
		h1 {
			font-size: 1.625rem;
			line-height: 1.35;
		}
		.single .entry-content {
			margin-top: 24px;
		}
		.entry-content h2 {
			font-size: 1.3125rem;
			margin-top: 1.9em;
		}
		.entry-content h3 {
			font-size: 1.125rem;
		}
	}
	</style>
	<?php
}, 99);
