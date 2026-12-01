<?php
/**
 * Plugin Name: Blog follow-up articles
 * Description: Connects an earlier report and its follow-up when the latter cites a concrete additional detail.
 */

// A shared subject must appear in both headlines and both tag sets. A second tag supplies
// independent context in both excerpts. Normalize spacing because "정년 연장" and "정년연장" have separate term IDs.
function blog_followup_subject(WP_Post $post): array {
	$compact = static fn (string $text): string => mb_strtolower((string) preg_replace('/\s+/u', '', blog_plain_text($text)));
	$tags = get_the_tags($post);
	$names = [];
	foreach (is_array($tags) ? $tags : [] as $tag) {
		$names[] = $compact($tag->name);
	}
	return [
		'title' => $compact($post->post_title),
		'lead' => $compact(preg_split('/(?<=[.!?])\s+/u', $post->post_excerpt, 2)[0]),
		'excerpt' => $compact($post->post_excerpt),
		'tags' => array_unique($names),
	];
}

function blog_followup_related(array $current, array $prior): bool {
	$shared = array_intersect($current['tags'], $prior['tags']);
	if (count($shared) < 2) {
		return false;
	}
	foreach ($shared as $tag) {
		if (mb_strlen($tag) < 4 || !str_contains($current['title'], $tag) || !str_contains($prior['title'], $tag)
			|| !str_contains($current['lead'], $tag) || !str_contains($prior['lead'], $tag)) {
			continue;
		}
		foreach ($shared as $context) {
			if (mb_strlen($context) >= 3 && !str_contains($tag, $context) && !str_contains($context, $tag)
				&& str_contains($current['excerpt'], $context) && str_contains($prior['excerpt'], $context)) {
				return true;
			}
		}
	}
	return false;
}

function blog_followup_detail(WP_Post $post, WP_Post $prior): ?array {
	$parts = explode('<h2>참고 자료</h2>', $post->post_content, 2);
	if (count($parts) !== 2 || !preg_match('/<div class="bm-keypoints"[^>]*>(.*?)<\/div>/su', $parts[0], $box)) {
		return null;
	}
	preg_match_all('/<a href="([^"]+)"/u', $parts[1], $references);
	$summary = blog_plain_text($box[1]);
	$previous = blog_plain_text($prior->post_title . ' ' . $prior->post_excerpt . ' ' . $prior->post_content);
	// Ignore punctuation and units when checking for prior numbers (65살 and 65세, 1,500 and 1500).
	$numbers = static function (string $text): array {
		preg_match_all('/\d+(?:\.\d+)?/u', str_replace(',', '', $text), $matches);
		return $matches[0];
	};
	$new = array_diff($numbers($summary), $numbers($previous));
	if (!$new) {
		return null;
	}
	preg_match_all('/<p\b[^>]*>(.*?)<\/p>/su', $parts[0], $paragraphs);
	foreach ($paragraphs[1] as $paragraph) {
		foreach (preg_split('/(?<=[.!?])\s+/u', $paragraph) as $sentence) {
			if (!preg_match('/<a href="([^"]+)">([^<>]+)<\/a>/u', $sentence, $link)
				|| !in_array($link[1], $references[1], true)) {
				continue;
			}
			$url = blog_plain_text($link[1]);
			if (wp_parse_url($url, PHP_URL_SCHEME) !== 'https' || !wp_parse_url($url, PHP_URL_HOST)
				|| wp_parse_url($url, PHP_URL_HOST) === wp_parse_url(home_url(), PHP_URL_HOST)) {
				continue;
			}
			// A reporting date alone is not a development. Require a quantified measure in the
			// source anchor. A new year qualifies only when attached to the measure it phases in.
			preg_match_all('/(?:(\d{4})년\s*)?(\d[\d,]*(?:\.\d+)?)\s*(?:세|살|명|가구|억원|만원|원|%|퍼센트|건|곳)/u', blog_plain_text($link[2]), $measures, PREG_SET_ORDER);
			foreach ($measures as $measure) {
				if (array_intersect($new, $numbers($measure[0]))) {
					$text = trim(blog_plain_text($sentence));
					if (mb_strlen($text) <= 200 && preg_match('/[.!?]$/u', $text)) {
						return [$text, $url];
					}
				}
			}
		}
	}
	return null;
}

function blog_followup_neighbors(WP_Post $post, int $after, int $before): array {
	$categories = wp_list_pluck(get_the_category($post->ID), 'term_id');
	if (!$categories) {
		return [];
	}
	return get_posts([
		'post_type' => 'post', 'post_status' => 'publish', 'has_password' => false,
		'category__in' => $categories, 'posts_per_page' => 48, 'orderby' => ['date' => 'DESC', 'ID' => 'DESC'],
		'date_query' => [[
			'column' => 'post_date_gmt', 'inclusive' => true,
			'after' => gmdate('Y-m-d H:i:s', $after), 'before' => gmdate('Y-m-d H:i:s', $before),
		]],
	]);
}

function blog_followup_public(WP_Post $post): bool {
	return $post->post_type === 'post' && $post->post_status === 'publish' && $post->post_password === '' && !blog_is_unindexed_post($post);
}

function blog_followup_local_url(WP_Post $post): ?string {
	$url = get_permalink($post);
	return $url && wp_parse_url($url, PHP_URL_HOST) === wp_parse_url(home_url(), PHP_URL_HOST) ? $url : null;
}

function blog_followup_previous(WP_Post $post, array $subject, int $published): ?array {
	foreach (blog_followup_neighbors($post, $published - 2 * DAY_IN_SECONDS, $published - 1) as $prior) {
		if (!blog_followup_public($prior) || !blog_followup_related($subject, blog_followup_subject($prior))) {
			continue;
		}
		$detail = blog_followup_detail($post, $prior);
		$url = blog_followup_local_url($prior);
		return $detail && $url ? ['post' => $prior, 'url' => $url, 'detail' => $detail] : null;
	}
	return null;
}

function blog_followup_content(string $content): string {
	$post = get_post();
	if (!is_singular('post') || !in_the_loop() || !is_main_query() || !$post instanceof WP_Post
		|| $post->ID !== get_queried_object_id() || !blog_followup_public($post)) {
		return $content;
	}
	$subject = blog_followup_subject($post);
	$published = get_post_timestamp($post, 'date');
	if (count($subject['tags']) < 2 || !$published || $published > time()) {
		return $content;
	}
	$previous = blog_followup_previous($post, $subject, $published);
	if ($previous) {
		$content = sprintf('<aside class="bm-followup" aria-label="후속 보도"><p><strong>후속 보도</strong> · 이전 기사 <a href="%s">%s</a></p><p>%s <a href="%s">근거 자료</a></p></aside>',
			esc_url($previous['url']), esc_html(blog_plain_text($previous['post']->post_title)),
			esc_html($previous['detail'][0]), esc_url($previous['detail'][1])) . $content;
	}
	foreach (blog_followup_neighbors($post, $published + 1, $published + 2 * DAY_IN_SECONDS) as $later) {
		$later_date = get_post_timestamp($later, 'date');
		if (!$later_date || $later_date > time() || !blog_followup_public($later)) {
			continue;
		}
		$later_subject = blog_followup_subject($later);
		// Only a possible match needs its own predecessor query. A nearer report can claim the link.
		if (!blog_followup_related($later_subject, $subject)) {
			continue;
		}
		$selected = blog_followup_previous($later, $later_subject, $later_date);
		if (!$selected || $selected['post']->ID !== $post->ID) {
			continue;
		}
		$url = blog_followup_local_url($later);
		if ($url) {
			return sprintf('<aside class="bm-followup" aria-label="이 기사의 후속 보도"><p><strong>후속 보도</strong> · <time datetime="%s">%s</time> <a href="%s">%s</a></p></aside>',
				esc_attr(get_the_date('Y-m-d', $later)), esc_html(get_the_date('Y년 n월 j일', $later)),
				esc_url($url), esc_html(blog_plain_text($later->post_title))) . $content;
		}
	}
	return $content;
}

add_filter('the_content', 'blog_followup_content', 26);
