<?php
/**
 * Plugin Name: Blog public data blocks (managed in deploy/k3s, read-only mount)
 * Description: Keeps the HTML blocks the worker builds from data.go.kr (subscription schedule, winning scores, policy loan rates) and shows one where a page says [blog_data name="..."]. The worker stores a block with POST /wp-json/blog/v1/data/<name> (automation/opendata.ts); the page around it carries the explanation. Styles live in blog-magazine.css.
 */

// The blocks the worker sends; any other name is refused.
const BLOG_DATA_BLOCKS = ['housing-schedule', 'housing-scores', 'loan-didimdol', 'loan-jeonse'];

function blog_data_block(string $name): ?array {
	$block = in_array($name, BLOG_DATA_BLOCKS, true) ? get_option("blog_data_$name") : null;
	return is_array($block) && isset($block['html'], $block['checked'], $block['changed']) ? $block : null;
}

add_action('rest_api_init', function () {
	register_rest_route('blog/v1', '/data/(?P<name>[a-z-]+)', [
		'methods' => 'POST',
		// The worker signs in as the publisher account (role author) with its application password.
		'permission_callback' => static fn (): bool => current_user_can('publish_posts'),
		'args' => [
			'name' => ['type' => 'string', 'enum' => BLOG_DATA_BLOCKS, 'required' => true, 'validate_callback' => 'rest_validate_request_arg'],
			'html' => ['type' => 'string', 'required' => true, 'validate_callback' => 'rest_validate_request_arg'],
		],
		'callback' => static function (WP_REST_Request $request) {
			$name = (string) $request['name'];
			// The worker builds the HTML from an outside API: only the markup a post may hold is kept.
			$html = wp_kses_post((string) $request['html']);
			$stored = blog_data_block($name);
			// `changed` moves only when the block differs, so the page's sitemap date means new content.
			$changed = $stored !== null && $stored['html'] === $html ? (int) $stored['changed'] : time();
			update_option("blog_data_$name", ['html' => $html, 'checked' => time(), 'changed' => $changed], false);
			return rest_ensure_response(['name' => $name, 'changed' => $changed]);
		},
	]);
});

// Nothing is shown until the worker has stored the block, so a block carries its own headings.
add_shortcode('blog_data', static function ($atts): string {
	$block = blog_data_block(is_array($atts) ? (string) ($atts['name'] ?? '') : '');
	return $block === null ? '' : sprintf(
		'<div class="bm-data">%s<p class="bm-data__checked">%s 확인</p></div>',
		$block['html'],
		esc_html(wp_date('Y년 n월 j일 H:i', (int) $block['checked']))
	);
});

add_action('generate_before_main_content', static function () {
	if (!is_home() || is_paged()) {
		return;
	}
	$page = get_page_by_path('housing-subscription-schedule');
	if (!$page instanceof WP_Post || $page->post_status !== 'publish') {
		return;
	}
	$block = blog_data_block('housing-schedule');
	$monday = (new DateTimeImmutable('monday this week', new DateTimeZone('Asia/Seoul')))->format('Y-m-d');
	echo '<section class="bm-home-schedule"><h2><a href="', esc_url(get_permalink($page)), '">아파트 청약 일정 보기</a></h2>';
	// The lead and its week both come from the stored schedule. Old blocks still link without figures.
	if ($block !== null && (int) $block['checked'] >= time() - DAY_IN_SECONDS
		&& preg_match('/^<p data-week-start="([0-9-]+)">(.*?)<\/p>/su', $block['html'], $lead)
		&& $lead[1] === $monday) {
		echo '<p>', esc_html(blog_plain_text($lead[2])), '</p>';
	}
	echo '</section>';
}, 9);

// A page's sitemap entry tells when its data last changed, not only when its text was edited.
add_filter('wp_sitemaps_posts_entry', function ($entry, $post) {
	if (!$post instanceof WP_Post || $post->post_type !== 'page' || !preg_match_all('/\[blog_data name="([a-z-]+)"\]/', $post->post_content, $found)) {
		return $entry;
	}
	$changed = (int) strtotime($post->post_modified_gmt . ' UTC');
	foreach ($found[1] as $name) {
		$changed = max($changed, (int) (blog_data_block($name)['changed'] ?? 0));
	}
	$entry['lastmod'] = wp_date(DATE_W3C, $changed);
	return $entry;
}, 10, 2);
