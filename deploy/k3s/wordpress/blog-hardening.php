<?php
/**
 * Plugin Name: Blog hardening and Korean polish (managed in deploy/k3s, read-only mount)
 * Description: Disables XML-RPC and pingbacks; allows application passwords for the in-cluster publisher; configures Korean typography, GeneratePress footer credit, and front-page meta description.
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
		return '개발 도구, 서버 운영, 작업 자동화 기술 블로그';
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

// Replace GeneratePress's default footer credit with the site copyright line.
add_filter('generate_copyright', function () {
	return '<span class="copyright">&copy; 2026 JCLEE 블로그</span>';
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

// Output Korean word-break rules, mobile heading scale, and sidebar/search layout polish.
add_action('wp_head', function () {
	?>
	<style id="blog-korean-polish-css">
	:root {
		--blog-selection-bg: rgba(30, 115, 190, 0.16);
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
	.site-branding, .main-title, .site-description,
	.entry-title, .entry-content, .entry-summary, .entry-meta,
	.widget, .widget-title, .wp-block-heading,
	.wp-block-latest-posts, .wp-block-categories, .wp-block-search {
		word-break: keep-all;
		overflow-wrap: anywhere;
	}
	h1, h2, h3, h4,
	.entry-title,
	.widget-title,
	.wp-block-heading {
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
	.inside-header,
	.site-branding-container,
	.site-branding,
	.main-title,
	.main-title a,
	.site-description,
	.site-content,
	.content-area,
	.site-main,
	.inside-article,
	.entry-header,
	.entry-content,
	.entry-summary,
	.sidebar,
	.inside-right-sidebar,
	.widget {
		min-width: 0;
		max-width: 100%;
	}
	.site-branding-container {
		flex-shrink: 1;
	}
	.main-title {
		line-height: 1.35;
	}
	.site-description {
		margin-top: 4px;
		font-size: 0.9375rem;
		line-height: 1.5;
		color: var(--contrast-2);
	}
	body {
		line-height: 1.7;
	}
	h1,
	.single .entry-title,
	.page .entry-title {
		font-size: 2rem;
		line-height: 1.35;
		font-weight: 700;
		letter-spacing: -0.02em;
	}
	h2,
	.entry-title {
		font-size: 1.625rem;
		line-height: 1.35;
		font-weight: 700;
		letter-spacing: -0.015em;
	}
	.entry-content h2 {
		font-size: 1.5rem;
		line-height: 1.35;
		font-weight: 700;
		margin-top: 2em;
		margin-bottom: 0.75em;
	}
	h3,
	.entry-content h3 {
		font-size: 1.25rem;
		line-height: 1.4;
		font-weight: 600;
		margin-top: 1.75em;
		margin-bottom: 0.65em;
	}
	h4,
	.entry-content h4 {
		font-size: 1.125rem;
		line-height: 1.45;
		font-weight: 600;
		margin-top: 1.5em;
		margin-bottom: 0.5em;
	}
	@media (min-width: 769px) {
		.is-right-sidebar {
			align-self: flex-start;
			position: sticky;
			top: 20px;
		}
	}
	.sidebar .widget h2,
	.sidebar .widget .wp-block-heading,
	.sidebar .widget .widget-title,
	.sidebar .wp-block-search__label {
		display: block;
		font-size: 1.125rem;
		line-height: 1.4;
		font-weight: 700;
		color: var(--contrast);
		margin-top: 0;
		margin-bottom: 12px;
	}
	.sidebar .widget ul {
		margin: 0;
		padding-left: 0;
		list-style: none;
	}
	.sidebar .widget ul li {
		margin-bottom: 8px;
		line-height: 1.55;
	}
	.sidebar .widget ul li:last-child {
		margin-bottom: 0;
	}
	.wp-block-search .wp-block-search__inside-wrapper {
		display: flex;
		align-items: stretch;
		gap: 8px;
		width: 100%;
		min-width: 0;
	}
	.wp-block-search .wp-block-search__input {
		flex: 1 1 0%;
		min-width: 0;
		width: 100%;
		margin: 0;
		padding: 8px 12px;
		font-size: 0.9375rem;
	}
	.wp-block-search .wp-block-search__button,
	.widget .search-form button.search-submit {
		flex: 0 1 auto;
		min-width: 0;
		max-width: 100%;
		word-break: keep-all;
		overflow-wrap: anywhere;
		margin-left: 0;
		padding: 8px 16px;
		font-size: 0.9375rem;
		font-weight: 600;
		line-height: 1.4;
	}
	@media (max-width: 768px) {
		.inside-header {
			padding: 20px 24px;
		}
		.main-title {
			font-size: 1.5rem;
			line-height: 1.35;
		}
		.site-description {
			font-size: 0.875rem;
		}
		.separate-containers .inside-article,
		.separate-containers .comments-area,
		.separate-containers .page-header,
		.separate-containers .paging-navigation,
		.widget-area .widget {
			padding: 24px;
		}
		h1,
		.single .entry-title,
		.page .entry-title {
			font-size: 1.625rem;
			line-height: 1.38;
		}
		h2,
		.entry-title {
			font-size: 1.375rem;
			line-height: 1.38;
		}
		.entry-content h2 {
			font-size: 1.25rem;
			line-height: 1.4;
			margin-top: 1.75em;
			margin-bottom: 0.65em;
		}
		h3,
		.entry-content h3 {
			font-size: 1.125rem;
			line-height: 1.42;
		}
	}
	</style>
	<?php
}, 99);

