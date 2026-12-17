<?php
/**
 * Plugin Name: Blog magazine layout (managed in deploy/k3s, read-only mount)
 * Description: News-magazine presentation on top of GeneratePress: header navigation, lead story and card grid, generated cover art for posts without a featured image, related posts, and a footer with the review pages. Styles live in blog-magazine.css.
 */

// Number of palettes in blog-magazine.css (--bm-cover-N-a/-b) and artwork variants in bm_cover_art().
const BM_COVER_PALETTES = 6;
const BM_COVER_ARTS = 3;

// `sizes` for the cover image in each place it renders, matching the CSS grid (blog-magazine.css), so
// the browser picks the 300/768/1024 px file that fits instead of the largest one.
const BM_SIZES_CARD = '(max-width: 640px) calc(100vw - 32px), (max-width: 1024px) calc(50vw - 28px), 368px';
const BM_SIZES_LEAD = '(max-width: 1024px) calc(100vw - 48px), 672px';
const BM_SIZES_POST = '(max-width: 768px) calc(100vw - 32px), 720px';

// Show the site tagline in GeneratePress's header and move the primary menu below the header bar.
add_filter('generate_option_defaults', function ($defaults) {
	if (is_array($defaults)) {
		$defaults['hide_tagline'] = false;
		$defaults['nav_position_setting'] = 'nav-below-header';
	}
	return $defaults;
});

// Single-author blog: the byline repeats the same name on every post, so only category and date show.
add_filter('generate_post_author', '__return_false');
add_filter('generate_sidebar_layout', function () {
	return 'no-sidebar';
});
add_filter('generate_header_entry_meta_items', function () {
	return ['categories', 'date'];
});
// Topic hubs (>= BLOG_HUB_MIN_POSTS) are linked inside bm-hubs; skip per-post tag links here so
// single posts do not link out to hundreds of thin noindex tag archives.
add_filter('generate_footer_entry_meta_items', function () {
	return is_singular('post') ? ['post-navigation'] : [];
});

// GeneratePress uses adjacent queries both to decide whether to show the nav and to build its links.
function bm_adjacent_excluded_terms($excluded) {
	if (!is_singular('post')) {
		return $excluded;
	}
	return array_merge(wp_parse_id_list($excluded), blog_unindexed_exclusion()['category__not_in'] ?? []);
}
add_filter('get_previous_post_excluded_terms', 'bm_adjacent_excluded_terms');
add_filter('get_next_post_excluded_terms', 'bm_adjacent_excluded_terms');

// Front page leaves out the unindexed categories (BLOG_CATEGORIES indexed=false) and shows 1 lead + 15 cards = 5 neat 3-column rows.
// Archives and search show 15 cards per page for shallow crawl depth.
add_action('pre_get_posts', function (WP_Query $query) {
	if (is_admin() || !$query->is_main_query()) {
		return;
	}
	if ($query->is_home()) {
		foreach (blog_unindexed_exclusion() as $key => $value) {
			$query->set($key, $value);
		}
		$page = max(1, (int) $query->get('paged'));
		$query->set('posts_per_page', $page === 1 ? 16 : 15);
		$query->set('offset', $page === 1 ? 0 : 16 + ($page - 2) * 15);
		$query->set('orderby', ['date' => 'DESC', 'ID' => 'DESC']);
		$query->set('ignore_sticky_posts', true);
	} elseif ($query->is_archive() || $query->is_search()) {
		if ($query->is_tag() || $query->is_search()) {
			foreach (blog_unindexed_exclusion() as $key => $value) {
				$query->set($key, array_values(array_unique(array_merge((array) $query->get($key), $value))));
			}
		}
		$query->set('posts_per_page', 15);
	}
});

// WordPress divides by the current page size; home has one extra slot only on its first page.
add_filter('the_posts', function ($posts, WP_Query $query) {
	if (!is_admin() && $query->is_main_query() && $query->is_home()) {
		$query->max_num_pages = $query->found_posts > 0
			? 1 + (int) ceil(max(0, $query->found_posts - 16) / 15)
			: 0;
	}
	return $posts;
}, 10, 2);

// Surface top indexable topic hubs directly from page 1 of the homepage (1-hop internal links).
add_action('generate_before_main_content', function () {
	if (!is_home() || is_paged() || !defined('BLOG_HUB_MIN_POSTS')) {
		return;
	}
	$counts = blog_hub_counts();
	arsort($counts);
	$ids = array_slice(array_keys($counts), 0, 12);
	$hubs = $ids ? get_tags(['include' => $ids, 'orderby' => 'include', 'hide_empty' => true]) : [];
	if (!is_array($hubs) || !$hubs) {
		return;
	}
	echo '<nav class="bm-home-hubs" aria-label="주요 주제"><span class="bm-home-hubs__label">주요 주제</span><ul class="bm-home-hubs__list">';
	foreach ($hubs as $tag) {
		printf('<li><a href="%s">%s<span>%d</span></a></li>', esc_url(get_tag_link($tag)), esc_html($tag->name), $counts[$tag->term_id] ?? $tag->count);
	}
	echo '</ul></nav>';
});

// A topic hub opens with a dated run of the key facts of its latest posts, so the page shows how
// the topic moved instead of only repeating the cards below it. Posts written before the summary
// box existed have no key facts and are left out.
add_action('generate_after_archive_title', function () {
	$term = blog_hub_term();
	if ($term === null || is_paged()) {
		return;
	}
	$posts = get_posts(['numberposts' => 8, 'post_type' => 'post', 'tag_id' => $term->term_id] + blog_unindexed_exclusion());
	$rows = '';
	foreach ($posts as $post) {
		if (!preg_match('/<div class="bm-keypoints".*?<ul>(.*?)<\/ul>/su', $post->post_content, $box)
			|| !preg_match_all('/<li>(.*?)<\/li>/su', $box[1], $points)) {
			continue;
		}
		$facts = '';
		foreach ($points[1] as $point) {
			$facts .= '<li>' . esc_html(blog_plain_text($point)) . '</li>';
		}
		$rows .= sprintf(
			'<li><time datetime="%s">%s</time><a href="%s">%s</a><ul>%s</ul></li>',
			esc_attr(get_the_date('c', $post)),
			esc_html(get_the_date('n월 j일', $post)),
			esc_url(get_permalink($post)),
			esc_html(get_the_title($post)),
			$facts
		);
	}
	if ($rows !== '') {
		echo '<section class="bm-timeline" aria-labelledby="bm-timeline-title"><h2 id="bm-timeline-title">', esc_html($term->name), ' 주요 흐름</h2><ol>', $rows, '</ol></section>'; // phpcs:ignore -- escaped above
	}
}, 20);
add_filter('excerpt_more', function () {
	return '…';
});
add_action('generate_after_header_content', function () {
	get_search_form();
});

// Footer links to the review pages (About, Contact, Privacy) are a menu location of their own.
add_action('after_setup_theme', function () {
	register_nav_menus(['bm_footer' => '푸터 링크']);
});

// Without an assigned menu GeneratePress still renders an empty mobile menu toggle; flag that case
// so the stylesheet can hide it (assigning a menu in wp-admin brings the toggle back).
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
// Noto Serif KR (OFL) for headings and the site title; fontsource build pinned to an exact version,
// split by unicode-range so a page downloads only the slices it uses.
add_action('wp_enqueue_scripts', function () {
	wp_enqueue_style(
		'blog-noto-serif-kr',
		'https://cdn.jsdelivr.net/npm/@fontsource/noto-serif-kr@5.3.1/700.css',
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

add_action('wp_enqueue_scripts', function () {
	wp_enqueue_style(
		'blog-magazine',
		WPMU_PLUGIN_URL . '/blog-magazine.css',
		['generate-style'],
		hash_file('sha256', WP_CONTENT_DIR . '/blog-assets/blog-magazine.css')
	);
}, 99);

// --- Site icon ----------------------------------------------------------------------------------
// The warm dot of the wordmark (accent and surface colors of blog-magazine.css). WordPress would
// otherwise answer /favicon.ico with its own logo. There are no files: the same answer for the SVG
// and for the 256 px PNG (apple-touch-icon, legacy /favicon.ico, Open Graph fallback in
// blog-hardening.php).
const BM_ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#faf6ef"/><circle cx="32" cy="32" r="21" fill="none" stroke="#c4553d" stroke-opacity=".3" stroke-width="4"/><circle cx="32" cy="32" r="13" fill="#c4553d"/></svg>';
const BM_ICON_PNG = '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';

add_action('init', function () {
	$path = parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH);
	$png = ['image/png', base64_decode(BM_ICON_PNG)];
	$icons = ['/favicon.svg' => ['image/svg+xml', BM_ICON_SVG], '/favicon.ico' => $png, '/apple-touch-icon.png' => $png];
	if (!isset($icons[$path])) {
		return;
	}
	header('Content-Type: ' . $icons[$path][0]);
	header('Cache-Control: public, max-age=604800');
	echo $icons[$path][1];
	exit;
}, 0);
add_action('wp_head', function () {
	echo '<link rel="icon" href="', esc_url(home_url('/favicon.svg')), "\" type=\"image/svg+xml\">\n",
		'<link rel="apple-touch-icon" href="', esc_url(home_url('/apple-touch-icon.png')), "\">\n",
		"<meta name=\"theme-color\" content=\"#faf6ef\">\n";
}, 2);

// --- Cover art -----------------------------------------------------------------------------------
// Posts have no featured image. Copying photos from news sources is a copyright problem, so a cover
// is generated from the post itself: a palette and artwork chosen deterministically from the slug,
// the category as a label and the first words of the title as the keyword. A featured image, when
// one is set, always wins.

function bm_cover_keyword(string $title): string {
	$title = trim(html_entity_decode(wp_strip_all_tags($title), ENT_QUOTES, 'UTF-8'));
	$head = preg_split('/[,，、:：·|]/u', $title)[0] ?? $title;
	$words = preg_split('/\s+/u', trim((string) $head), -1, PREG_SPLIT_NO_EMPTY) ?: [];
	return mb_strimwidth(implode(' ', array_slice($words, 0, 3)), 0, 32, '…', 'UTF-8');
}

function bm_cover_art(int $variant): string {
	$art = [
		'<circle cx="320" cy="40" r="60"/><circle cx="320" cy="40" r="110"/><circle cx="320" cy="40" r="160"/><circle cx="320" cy="40" r="210"/>',
		'<path d="M-20 200 L120 -20 M30 220 L170 0 M80 240 L220 20 M130 260 L270 40 M180 280 L320 60 M230 300 L370 80 M280 320 L420 100"/>',
		'<path d="M0 40 H400 M0 80 H400 M0 120 H400 M0 160 H400 M60 0 V250 M120 0 V250 M180 0 V250 M240 0 V250 M300 0 V250 M360 0 V250"/>',
	];
	return '<svg class="bm-cover__art" viewBox="0 0 400 250" preserveAspectRatio="xMidYMid slice" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false">'
		. $art[$variant % count($art)] . '</svg>';
}

// The lead story is the first post on the first page of the home list, and the only result of an
// archive or search (a lone card in a three-column grid looks like a hole).
function bm_is_lead(): bool {
	global $wp_query;
	return $wp_query->current_post === 0 && (($wp_query->is_home() && !is_paged()) || $wp_query->found_posts === 1);
}
add_filter('post_class', function ($classes) {
	if (!is_singular() && in_the_loop() && bm_is_lead()) {
		$classes[] = 'bm-lead';
	}
	return $classes;
});

function bm_cover(WP_Post $post, bool $linked, string $sizes, bool $lcp = false): string {
	$hash = crc32($post->post_name !== '' ? $post->post_name : (string) $post->ID);
	$palette = $hash % BM_COVER_PALETTES;
	if (has_post_thumbnail($post)) {
		// Only the largest-contentful image loads eagerly with high priority; every other cover waits
		// until it nears the viewport so it does not compete with the LCP image for bandwidth.
		$attributes = ['decoding' => 'async', 'sizes' => $sizes, 'loading' => $lcp ? 'eager' : 'lazy'];
		if ($lcp) {
			$attributes['fetchpriority'] = 'high';
		}
		if ($linked) {
			$attributes['alt'] = '';
		} elseif (get_post_meta(get_post_thumbnail_id($post), '_wp_attachment_image_alt', true) === '') {
			$attributes['alt'] = get_the_title($post);
		}
		$inner = get_the_post_thumbnail($post, 'large', $attributes);
		$class = 'bm-cover bm-cover--photo';
		if (!$linked && $inner !== '' && !post_password_required($post)) {
			$caption = wp_strip_all_tags(get_the_post_thumbnail_caption($post));
			if ($caption !== '') {
				return sprintf('<figure class="bm-cover-figure"><div class="%s">%s</div><figcaption>%s</figcaption></figure>', $class, $inner, esc_html($caption));
			}
		}
	} else {
		$categories = get_the_category($post->ID);
		$label = $categories ? '<span class="bm-cover__cat">' . esc_html($categories[0]->name) . '</span>' : '';
		$inner = bm_cover_art(intdiv($hash, BM_COVER_PALETTES) % BM_COVER_ARTS) . $label
			. '<span class="bm-cover__kw">' . esc_html(bm_cover_keyword(get_the_title($post))) . '</span>';
		$class = 'bm-cover bm-cover--' . $palette;
	}
	// List covers repeat the title link and stay decorative; a single-post photo is the article's lead image.
	return $linked
		? sprintf('<a class="%s" href="%s" tabindex="-1" aria-hidden="true">%s</a>', $class, esc_url(get_permalink($post)), $inner)
		: sprintf('<div class="%s"%s>%s</div>', $class, has_post_thumbnail($post) ? '' : ' aria-hidden="true"', $inner);
}

// List cards: the cover leads the article. GeneratePress's own thumbnail output is replaced.
add_action('wp', function () {
	remove_action('generate_after_entry_header', 'generate_post_image');
	// A post shows its featured image once, as bm_cover() below the headline, not also above it.
	remove_action('generate_before_content', 'generate_featured_page_header_inside_single', 10);
});
add_action('generate_before_content', function () {
	$post = get_post();
	if ($post instanceof WP_Post && $post->post_type === 'post' && !is_singular()) {
		// The first card of a list is what the browser paints first; later cards are below the fold.
		echo bm_cover($post, true, bm_is_lead() ? BM_SIZES_LEAD : BM_SIZES_CARD, $GLOBALS['wp_query']->current_post === 0); // phpcs:ignore -- escaped in bm_cover()
	}
});
// A post: the cover sits between the headline block and the text.
add_action('generate_after_entry_header', function () {
	$post = get_post();
	if ($post instanceof WP_Post && is_singular('post')) {
		echo bm_cover($post, false, BM_SIZES_POST, true); // phpcs:ignore -- escaped in bm_cover()
	}
});

// --- Reading -------------------------------------------------------------------------------------

// Reading time under the headline: Korean text is read at roughly 500 characters a minute; the
// source list at the end does not count.
add_action('generate_after_entry_title', function () {
	if (!is_singular('post')) {
		return;
	}
	$text = wp_strip_all_tags(explode('<h2>참고 자료</h2>', (string) get_post_field('post_content'))[0]);
	$characters = mb_strlen((string) preg_replace('/\s+/u', '', $text), 'UTF-8');
	$zone = new DateTimeZone('Asia/Seoul');
	$published = (int) get_post_time('U', true);
	$modified = (int) get_post_modified_time('U', true);
	$stamp = fn (int $time, string $format): string => wp_date($format, $time, $zone);
	$year = $stamp(time(), 'Y');
	$dateFormat = fn (int $time): string => $stamp($time, 'Y') === $year ? 'n월 j일 H:i' : 'Y년 n월 j일 H:i';
	$times = sprintf('<time class="bm-published" datetime="%s">%s 입력</time>', esc_attr($stamp($published, 'c')), esc_html($stamp($published, $dateFormat($published))));
	// A fix within ten minutes of publishing is part of publishing; later edits are shown.
	if ($modified - $published >= 600) {
		$sameDay = $stamp($published, 'Y-m-d') === $stamp($modified, 'Y-m-d');
		$times .= sprintf(' · <time class="bm-updated" datetime="%s">%s 수정</time>', esc_attr($stamp($modified, 'c')), esc_html($stamp($modified, $sameDay && $stamp($modified, 'Y') === $year ? 'H:i' : $dateFormat($modified))));
	}
	printf('<p class="bm-readtime">%s · 읽는 시간 약 %d분</p>', $times, max(1, (int) ceil($characters / 500))); // phpcs:ignore -- escaped above
});

// Tag archive heading: the tag name and how many posts it holds.
add_filter('get_the_archive_title', function ($title) {
	$tag = get_queried_object();
	if (!is_tag() || !$tag instanceof WP_Term) {
		return $title;
	}
	global $wp_query;
	$count = is_main_query()
		? (int) $wp_query->found_posts
		: (function_exists('blog_hub_counts') ? (blog_hub_counts()[$tag->term_id] ?? $tag->count) : $tag->count);
	return sprintf('%s · 글 %d편', esc_html($tag->name), $count);
}, 20);

// Existing posts store the source title in the link and the publisher only in its URL.
function bm_source_publisher(string $url): string {
	$parts = wp_parse_url($url);
	if (!is_array($parts) || !in_array($parts['scheme'] ?? '', ['https', 'http'], true)
		|| empty($parts['host']) || isset($parts['user']) || isset($parts['pass'])) {
		return '';
	}
	$host = strtolower(rtrim($parts['host'], '.'));
	$publishers = [
		'it.chosun.com' => 'IT조선', 'health.chosun.com' => '헬스조선', 'biz.chosun.com' => '조선비즈',
		'chosun.com' => '조선일보', 'yna.co.kr' => '연합뉴스', 'newsis.com' => '뉴시스',
		'hani.co.kr' => '한겨레', 'sports.khan.co.kr' => '스포츠경향', 'einfomax.co.kr' => '연합인포맥스',
		'kbs.co.kr' => 'KBS', 'gukjenews.com' => '국제뉴스', 'kyeonggi.com' => '경기일보',
		'news1.kr' => '뉴스1', 'newspim.com' => '뉴스핌', 'joongang.co.kr' => '중앙일보',
		'seoul.co.kr' => '서울신문', 'kmib.co.kr' => '국민일보', 'munhwa.com' => '문화일보',
		'hankyung.com' => '한국경제', 'donga.com' => '동아일보', 'khan.co.kr' => '경향신문',
		'mk.co.kr' => '매일경제', 'mt.co.kr' => '머니투데이', 'sedaily.com' => '서울경제',
		'asiae.co.kr' => '아시아경제', 'fnnews.com' => '파이낸셜뉴스', 'segye.com' => '세계일보',
		'heraldcorp.com' => '헤럴드경제', 'ohmynews.com' => '오마이뉴스', 'pressian.com' => '프레시안',
		'jtbc.co.kr' => 'JTBC', 'sbs.co.kr' => 'SBS', 'etnews.com' => '전자신문',
		'zdnet.co.kr' => 'ZDNet Korea', 'bloter.net' => '블로터', 'kormedi.com' => '코메디닷컴',
		'sportalkorea.com' => '스포탈코리아', 'mohw.go.kr' => '보건복지부', 'korea.kr' => '정책브리핑',
	];
	for ($domain = $host; str_contains($domain, '.'); $domain = substr($domain, strpos($domain, '.') + 1)) {
		if (isset($publishers[$domain])) {
			return $publishers[$domain];
		}
	}
	return $host;
}

function bm_article_sources(string $content, string $post_url = ''): string {
	$pattern = '~<h2>참고 자료</h2>\s*<ul>(.*?)</ul>~su';
	if (!preg_match($pattern, $content, $section, PREG_OFFSET_CAPTURE)) {
		return $content;
	}
	$list = $section[1][0];
	$sources = [];
	$items = preg_replace_callback('~<li>\s*(<a\b[^>]*>)(.*?)</a>\s*</li>~su', static function ($match) use (&$sources) {
		$link = new WP_HTML_Tag_Processor($match[1]);
		$link->next_tag('A');
		$url = $link->get_attribute('href');
		$publisher = is_string($url) ? bm_source_publisher($url) : '';
		if ($publisher === '') {
			return $match[0];
		}
		$sources[] = $publisher;
		return '<li>' . $match[1] . '<strong>' . esc_html($publisher) . '</strong> · ' . $match[2] . '</a></li>';
	}, $list);
	$replacement = '<h2 id="bm-article-sources" class="bm-sources__title">참고 자료</h2><ul class="bm-sources">' . $items . '</ul>';
	$content = substr_replace($content, $replacement, $section[0][1], strlen($section[0][0]));
	$links = new WP_HTML_Tag_Processor($list);
	if (count($sources) === 1 && $links->next_tag('A') && !$links->next_tag('A')) {
		$content = sprintf('<p class="bm-source-note">%s 원문 한 건을 바탕으로 정리했습니다. 수치의 기준과 전망의 전제는 <a href="%s">참고 자료</a>에서 확인하세요.</p>', esc_html($sources[0]), esc_url($post_url . '#bm-article-sources')) . $content;
	}
	return $content;
}

add_filter('the_content', function ($content) {
	if (!is_singular('post') || !in_the_loop() || !is_main_query() || post_password_required()) {
		return $content;
	}
	return bm_article_sources($content);
});

// Contents list for long posts: four or more sections (the source list does not count) get ids on
// their headings and a list of links after the key-points box, or after the first paragraph. Runs
// after wpautop so the paragraph ends are in the markup. Plain anchors, no script.
add_filter('the_content', function ($content) {
	if (!is_singular('post') || !in_the_loop() || !is_main_query()) {
		return $content;
	}
	$items = [];
	$content = (string) preg_replace_callback('/<h2\b([^>]*)>(.*?)<\/h2>/su', function ($match) use (&$items) {
		$label = trim(wp_strip_all_tags($match[2]));
		if ($label === '참고 자료' || str_contains($match[1], ' id=')) {
			return $match[0];
		}
		$id = 'section-' . (count($items) + 1);
		$items[] = sprintf('<li><a href="#%s">%s</a></li>', $id, esc_html($label));
		return sprintf('<h2 id="%s"%s>%s</h2>', $id, $match[1], $match[2]);
	}, $content);
	if (count($items) < 4) {
		return $content;
	}
	$toc = '<nav class="bm-toc" aria-labelledby="bm-toc-title"><p class="bm-toc__title" id="bm-toc-title">이 글의 구성</p><ol>' . implode('', $items) . '</ol></nav>';
	$at = preg_match('/<div class="bm-keypoints".*?<\/div>|<p\b.*?<\/p>/su', $content, $anchor, PREG_OFFSET_CAPTURE)
		? $anchor[0][1] + strlen($anchor[0][0])
		: false;
	if ($at === false) {
		return $content;
	}
	return substr($content, 0, $at) . $toc . substr($content, $at);
}, 20);

// Illustrations inside the text come from the worker without dimensions or srcset, so the page
// reflows on load and phones fetch full 1536px files. Add width/height, srcset and sizes from WP media.
add_filter('the_content', function ($content) {
	if (!is_singular('post') || !in_the_loop() || !is_main_query()) {
		return $content;
	}
	$uploads = wp_get_upload_dir();
	return (string) preg_replace_callback('/<img\b([^>]*?)\bsrc="([^"]+)"([^>]*)>/', function ($match) use ($uploads) {
		$before = $match[1];
		$src = $match[2];
		$after = $match[3];
		$attrs = $before . $after;
		if (!str_starts_with($src, $uploads['baseurl'])) {
			return $match[0];
		}
		$extra = '';
		if (!str_contains($attrs, 'width=')) {
			$file = str_replace($uploads['baseurl'], $uploads['basedir'], $src);
			$size = wp_getimagesize($file);
			if ($size) {
				$extra .= sprintf(' width="%d" height="%d"', $size[0], $size[1]);
			}
		}
		if (!str_contains($attrs, 'srcset=')) {
			$id = preg_match('/\bwp-image-(\d+)\b/', $attrs, $idMatch) ? (int) $idMatch[1] : attachment_url_to_postid($src);
			$srcset = $id > 0 ? wp_get_attachment_image_srcset($id, 'large') : false;
			if (is_string($srcset) && $srcset !== '') {
				$extra .= sprintf(' srcset="%s" sizes="%s"', esc_attr($srcset), esc_attr(BM_SIZES_POST));
			}
		}
		return $extra === '' ? $match[0] : sprintf('<img%s%s src="%s"%s>', $extra, rtrim($before), $src, $after);
	}, $content);
});

// Link a story to one current tool via the shared classifier in blog-hardening.php.
function bm_article_tool(string $subject): ?array {
	return match (blog_finance_intent($subject)) {
		'score' => ['housing-subscription-score', 'article_tool_score_click', '내 청약 가점 계산하고 최근 당첨 가점과 비교하기'],
		'schedule' => ['housing-subscription-schedule', 'article_tool_schedule_click', '이번 주 아파트 청약 일정과 모집공고 보기'],
		'loan' => ['loan-calculator', 'article_tool_loan_click', '대출 금리로 월 상환액 계산하기'],
		default => null,
	};
}

add_filter('the_content', function ($content) {
	if (!is_singular('post') || !in_the_loop() || !is_main_query() || get_the_ID() !== get_queried_object_id()) {
		return $content;
	}
	$post = get_post();
	if (!$post instanceof WP_Post || post_password_required($post) || blog_is_unindexed_post($post)) {
		return $content;
	}
	$subject = blog_plain_text($post->post_title . '. ' . $post->post_excerpt);
	$tool = bm_article_tool($subject);
	if ($tool === null) {
		return $content;
	}
	[$slug, $event, $label] = $tool;
	$page = get_page_by_path($slug);
	if (!$page instanceof WP_Post || $page->post_status !== 'publish' || $page->post_password !== '') {
		return $content;
	}
	$choices = $slug === 'housing-subscription-schedule' ? blog_article_schedule_notices($subject) : [];
	$links = [];
	$url = get_permalink($page);
	foreach ($choices ?: [['', $label]] as [$fragment, $text]) {
		$links[] = sprintf('<a data-blog-tool="%s" data-blog-event="%s" href="%s">%s</a>', esc_attr($slug), esc_attr($event), esc_url($url . $fragment), esc_html($text));
	}
	// Earlier reports can still surface after their application dates. Keep the dated
	// report intact and put the route to current notices before its historical details.
	$earlier = $slug === 'housing-subscription-schedule' && !$choices
		&& get_the_date('Y-m-d', $post) < (new DateTimeImmutable('monday this week', wp_timezone()))->format('Y-m-d');
	$heading = $earlier ? get_the_date('Y년 n월 j일', $post) . '에 작성한 글입니다' : '함께 확인하기';
	$cta = '<aside class="bm-tool-cta" aria-label="관련 도구"><p class="bm-tool-cta__label">' . esc_html($heading) . '</p>'
		. (count($links) === 1 ? '<p>' . $links[0] . '</p>' : '<ul><li>' . implode('</li><li>', $links) . '</li></ul>')
		. '</aside>';
	if ($earlier) {
		return $cta . $content;
	}
	if (preg_match('/<h2\b[^>]*>\s*참고 자료\s*<\/h2>/u', $content, $match, PREG_OFFSET_CAPTURE)) {
		return substr($content, 0, $match[0][1]) . $cta . substr($content, $match[0][1]);
	}
	return $content . $cta;
}, 25);

// CSS tracks the article body for the reading progress bar.
add_action('wp_footer', function () {
	if (is_singular('post')) {
		echo '<div class="bm-progress" aria-hidden="true"></div>';
		?>
<script>
(function () {
	document.querySelectorAll('.entry-content a[data-blog-tool]').forEach(function (link) {
		link.addEventListener('click', function () {
			if (typeof window.gtag === 'function') {
				window.gtag('event', link.dataset.blogEvent, { tool_slug: link.dataset.blogTool, link_url: link.href });
			}
		});
	});
})();
</script>
		<?php
	}
});

// The review pages are hand-written HTML (page-*.html, kept wrapped by the formatter). wpautop would
// turn every wrapped line into a <br>, so it is skipped for the pages wp-setup.sh manages.
add_action('wp', function () {
	if (is_page() && get_post_meta((int) get_queried_object_id(), '_blog_managed', true) === '1') {
		remove_filter('the_content', 'wpautop');
	}
});

// --- End of a post -------------------------------------------------------------------------------

// Share bar: the device share sheet where the browser has one (KakaoTalk and other apps on phones),
// plain share links otherwise, and link copy. No third-party SDK or tracking script.
add_action('generate_after_entry_content', function () {
	if (!is_singular('post')) {
		return;
	}
	$url = (string) get_permalink();
	$title = blog_plain_text(get_the_title());
	$links = [
		'X' => 'https://x.com/intent/post?' . http_build_query(['url' => $url, 'text' => $title]),
		'페이스북' => 'https://www.facebook.com/sharer/sharer.php?' . http_build_query(['u' => $url]),
		'네이버' => 'https://share.naver.com/web/shareView?' . http_build_query(['url' => $url, 'title' => $title]),
		'밴드' => 'https://band.us/plugin/share?' . http_build_query(['body' => $title . ' ' . $url, 'route' => $url]),
	];
	echo '<div class="bm-share" data-url="', esc_attr($url), '" data-title="', esc_attr($title), '"><p class="bm-share__label">이 글 공유하기</p><div class="bm-share__buttons">',
		'<button type="button" class="bm-share__btn bm-share__native" hidden>공유</button>';
	foreach ($links as $label => $href) {
		printf('<a class="bm-share__btn" href="%s" target="_blank" rel="noopener noreferrer">%s</a>', esc_url($href), esc_html($label));
	}
	echo '<button type="button" class="bm-share__btn bm-share__copy" aria-live="polite">링크 복사</button></div>',
		'<div class="bm-share__manual" hidden><label>이 주소를 복사하세요 <input type="text" readonly value="', esc_attr($url), '"></label></div></div>';
	?>
<script>
(function () {
	var bar = document.currentScript.previousElementSibling;
	var data = { title: bar.dataset.title, url: bar.dataset.url };
	var native = bar.querySelector('.bm-share__native');
	if (navigator.share) {
		native.hidden = false;
		native.addEventListener('click', function () {
			// Rejects with AbortError when the reader closes the sheet; nothing to report then.
			navigator.share(data).catch(function () {});
		});
	}
	var copy = bar.querySelector('.bm-share__copy');
	var manual = bar.querySelector('.bm-share__manual');
	copy.addEventListener('click', async function () {
		try {
			await navigator.clipboard.writeText(data.url);
			manual.hidden = true;
			copy.textContent = '복사했습니다';
		} catch {
			copy.textContent = '링크 복사';
			manual.hidden = false;
			var input = manual.querySelector('input');
			input.focus();
			input.select();
		}
	});
})();
</script>
	<?php
}, 4);

// Digests carry their subscription links in the body, including in feeds.
function bm_digest_subscription(string $content): string {
	$legacy = '<p>매일 저녁 하루 정리를 받아 보고 싶다면 <a href="/subscribe/">구독 안내</a>를 확인해 보세요.</p>';
	$content = str_replace($legacy, '', $content);
	if (str_contains($content, '<p class="bm-digest-subscribe">')) {
		return $content;
	}
	return rtrim($content) . "\n" . sprintf(
		'<p class="bm-digest-subscribe">매일 아침 청약·대출·세금·연금·생활금융 분야의 실용 정보를 골라 정리합니다. <a href="%s">하루 정리 RSS 구독</a> · <a href="%s">전체 글 RSS 구독</a> · <a href="%s">구독 방법 보기</a></p>',
		esc_url(home_url('/category/digest/feed/')), esc_url(get_feed_link()), esc_url(home_url('/subscribe/'))
	);
}

add_filter('the_content', function ($content) {
	if (!is_singular('post') || !in_the_loop() || !is_main_query() || !has_category('digest') || post_password_required()) {
		return $content;
	}
	return bm_digest_subscription($content);
}, 20);

add_action('generate_after_entry_content', function () {
	if (!is_singular('post') || has_category('digest')) {
		return;
	}
	$categories = get_the_category();
	$category = $categories ? $categories[0] : null;
	echo '<aside class="bm-subscribe" aria-labelledby="bm-subscribe-title"><h2 id="bm-subscribe-title">구독하기</h2>',
		'<p>매일 아침 청약·대출·세금·연금·생활금융 분야의 실용 정보를 골라 정리합니다. 새 글이 나오면 RSS로 받아 볼 수 있습니다.</p><div class="bm-subscribe__links">',
		'<a class="bm-subscribe__primary" href="', esc_url(get_feed_link()), '">전체 글 RSS 구독</a>';
	if ($category instanceof WP_Term) {
		printf(
			'<a href="%s">%s 글만 받기</a>',
			esc_url(get_category_feed_link($category)),
			esc_html($category->name)
		);
	}
	$page = get_page_by_path('subscribe');
	if ($page instanceof WP_Post) {
		echo '<a href="', esc_url(get_permalink($page)), '">구독 방법 보기</a>';
	}
	echo '</div></aside>';
}, 4);

// Housing needs a subject match: generic economy tags and IPO "청약" are not housing evidence.
function bm_is_housing_post(WP_Post $post): bool {
	$subject = blog_plain_text($post->post_title . ' ' . $post->post_excerpt);
	return in_array(blog_finance_intent($subject), ['schedule', 'score'], true);
}

// Ordered post intents linked from each interactive tool hub page (primary first, secondary second).
function bm_tool_intents(string $slug): ?array {
	return match ($slug) {
		'housing-subscription-schedule' => ['schedule', 'score'],
		'housing-subscription-score' => ['score', 'schedule'],
		'loan-calculator' => ['loan'],
		default => null,
	};
}

function bm_tool_related_posts(string $slug, array $candidates, int $limit = 6): array {
	$intents = bm_tool_intents($slug);
	if ($intents === null || $limit <= 0) {
		return [];
	}
	$buckets = [];
	foreach ($candidates as $candidate) {
		if (!$candidate instanceof WP_Post) {
			continue;
		}
		$subject = blog_plain_text($candidate->post_title . ' ' . $candidate->post_excerpt);
		$intent = blog_finance_intent($subject);
		if ($intent === null) {
			continue;
		}
		$rank = array_search($intent, $intents, true);
		if ($rank === false) {
			continue;
		}
		$buckets[$rank][] = $candidate;
	}
	ksort($buckets);
	$selected = [];
	foreach ($buckets as $group) {
		foreach ($group as $post) {
			$selected[] = $post;
			if (count($selected) >= $limit) {
				return $selected;
			}
		}
	}
	return $selected;
}

function bm_render_related_cards(string $title, string $headingId, array $posts, string $extraClass = ''): void {
	if (!$posts) {
		return;
	}
	$classes = $extraClass !== '' ? 'bm-related ' . $extraClass : 'bm-related';
	echo '<aside class="', esc_attr($classes), '" aria-labelledby="', esc_attr($headingId), '"><h2 id="', esc_attr($headingId), '">', esc_html($title), '</h2><div class="bm-related__grid">';
	foreach ($posts as $post) {
		if (!$post instanceof WP_Post) {
			continue;
		}
		$categories = get_the_category($post->ID);
		$excerpt = mb_strimwidth(trim(wp_strip_all_tags(get_the_excerpt($post))), 0, 90, '…', 'UTF-8');
		printf(
			'<article class="bm-card">%s<div class="bm-card__meta">%s<time datetime="%s">%s</time></div><h3 class="bm-card__title"><a href="%s">%s</a></h3>%s</article>',
			bm_cover($post, true, BM_SIZES_CARD), // phpcs:ignore -- escaped in bm_cover()
			$categories ? '<span class="bm-card__cat">' . esc_html($categories[0]->name) . '</span>' : '',
			esc_attr(get_the_date('c', $post)),
			esc_html(get_the_date('', $post)),
			esc_url(get_permalink($post)),
			esc_html(get_the_title($post)),
			$excerpt !== '' ? '<p class="bm-card__excerpt">' . esc_html($excerpt) . '</p>' : ''
		);
	}
	echo '</div></aside>';
}

// Other related posts: shared tags first, then same-category posts closest in publish date (before and
// after), then the latest posts; never the current one. Picking by date proximity instead of
// "latest three" gives every post its own neighbors, so older posts keep receiving internal links.
function bm_related_ids(int $current): array {
	$time = (int) get_post_time('U', true, $current);
	$distance = fn (int $id): int => abs((int) get_post_time('U', true, $id) - $time);
	$post = get_post($current);
	if ($post instanceof WP_Post && bm_is_housing_post($post)) {
		// Bound the scan and re-evaluate current text on every request; no saved positive matches.
		$candidates = get_posts([
			'numberposts' => 200, 'post_type' => 'post', 'post_status' => 'publish',
			'exclude' => [$current], 'orderby' => ['date' => 'DESC', 'ID' => 'DESC'],
			'has_password' => false,
			'update_post_meta_cache' => false, 'update_post_term_cache' => false,
		] + blog_unindexed_exclusion());
		$housing = array_map(fn (WP_Post $candidate): int => $candidate->ID,
			array_filter($candidates, 'bm_is_housing_post'));
		usort($housing, fn (int $a, int $b): int => [$distance($a), $a] <=> [$distance($b), $b]);
		return array_slice($housing, 0, 6);
	}
	$ids = [];
	$take = function (array $found) use (&$ids): void {
		$ids = array_slice(array_values(array_unique(array_merge($ids, $found))), 0, 6);
	};

	$exclusion = blog_unindexed_exclusion();
	$tags = wp_get_post_tags($current, ['fields' => 'ids']);
	if (is_array($tags) && $tags) {
		$tagged = get_posts(['numberposts' => 18, 'post_type' => 'post', 'fields' => 'ids', 'exclude' => [$current], 'tag__in' => $tags] + $exclusion);
		$shared = fn (int $id): int => count(array_intersect($tags, wp_get_post_tags($id, ['fields' => 'ids'])));
		usort($tagged, fn ($a, $b) => [$shared($b), $distance($a)] <=> [$shared($a), $distance($b)]);
		$take($tagged);
	}

	if (count($ids) < 6) {
		$categories = wp_get_post_categories($current);
		$base = ['numberposts' => 6, 'post_type' => 'post', 'fields' => 'ids', 'exclude' => array_merge([$current], $ids), 'category__in' => $categories] + $exclusion;
		$date = get_post_time('Y-m-d H:i:s', true, $current);
		$older = get_posts($base + ['orderby' => 'date', 'order' => 'DESC', 'date_query' => [['column' => 'post_date_gmt', 'before' => $date]]]);
		$newer = get_posts($base + ['orderby' => 'date', 'order' => 'ASC', 'date_query' => [['column' => 'post_date_gmt', 'after' => $date]]]);
		$near = array_merge($older, $newer);
		usort($near, fn ($a, $b) => $distance($a) <=> $distance($b));
		$take($near);
	}

	if (count($ids) < 6) {
		$take(get_posts(['numberposts' => 6, 'post_type' => 'post', 'fields' => 'ids', 'exclude' => array_merge([$current], $ids)] + $exclusion));
	}
	return $ids;
}

// Topic chips above the related posts: only tags with enough posts to have a hub page worth opening
// (BLOG_HUB_MIN_POSTS, defined in blog-hardening.php; nothing is shown while it is undefined).
add_action('generate_after_entry_content', function () {
	if (!is_singular('post') || !defined('BLOG_HUB_MIN_POSTS')) {
		return;
	}
	$tags = wp_get_post_tags((int) get_queried_object_id());
	$hubs = is_array($tags) ? array_filter($tags, 'blog_is_hub') : [];
	if (!$hubs) {
		return;
	}
	$counts = blog_hub_counts();
	echo '<aside class="bm-hubs" aria-labelledby="bm-hubs-title"><h2 id="bm-hubs-title">이 주제 더 보기</h2><ul class="bm-hubs__list">';
	foreach ($hubs as $tag) {
		printf('<li><a href="%s">%s<span>%d편</span></a></li>', esc_url(get_tag_link($tag)), esc_html($tag->name), $counts[$tag->term_id] ?? $tag->count);
	}
	echo '</ul></aside>';
}, 2);

// Before the share bar and the subscribe block (priority 4), so the links sit higher on the page.
add_action('generate_after_entry_content', function () {
	if (!is_singular('post')) {
		return;
	}
	$ids = bm_related_ids((int) get_queried_object_id());
	$posts = array_values(array_filter(array_map('get_post', $ids), static fn ($p): bool => $p instanceof WP_Post));
	bm_render_related_cards('함께 읽을 글', 'bm-related-title', $posts);
}, 3);

// Hub-to-spoke internal links below each interactive tool page (content-page.php runs generate_after_content).
add_action('generate_after_content', function () {
	if (!is_page()) {
		return;
	}
	$page = get_queried_object();
	if (!$page instanceof WP_Post || $page->post_parent !== 0 || $page->post_status !== 'publish' || post_password_required($page)) {
		return;
	}
	if (bm_tool_intents($page->post_name) === null) {
		return;
	}
	$candidates = get_posts([
		'numberposts' => 200,
		'post_type' => 'post',
		'post_status' => 'publish',
		'orderby' => ['date' => 'DESC', 'ID' => 'DESC'],
		'has_password' => false,
		'update_post_meta_cache' => false,
		'update_post_term_cache' => false,
	] + blog_unindexed_exclusion());
	$posts = bm_tool_related_posts($page->post_name, $candidates, 6);
	bm_render_related_cards('관련 가이드 글', 'bm-tool-related-title', $posts, 'bm-tool-related');
}, 3);

function bm_article_disclosure(): string {
	// Submit the reference only when a reader opens the form. Do not link a distinct
	// crawlable copy of the contact page from every story. This works without JavaScript.
	return sprintf(
		'<div class="bm-disclosure">이 글은 공공기관 보도자료와 언론 보도를 바탕으로 AI의 도움을 받아 정리한 글입니다. 본문에 연결된 원문 자료를 함께 확인해 주세요. <a href="%s">편집 원칙 보기</a> '
		. '<form method="get" action="%s"><input type="hidden" name="article" value="%d"><button type="submit">잘못된 내용 알리기</button></form></div>',
		esc_url(home_url('/about/')), esc_url(home_url('/contact/') . '#respond'), get_the_ID()
	);
}

add_action('generate_after_entry_content', function () {
	if (is_singular('post') && !has_category('digest') && !post_password_required()) {
		echo bm_article_disclosure(); // phpcs:ignore -- URLs escaped in bm_article_disclosure().
	}
}, 5);

function bm_feed_footer(string $content, bool $full_content = false): string {
	if (get_post_type() !== 'post' || post_password_required()) {
		return $content;
	}
	if (has_category('digest')) {
		// The worker stores category links relative to the site; readers open feeds on other hosts.
		$content = str_replace('href="/category/', 'href="' . esc_url(home_url('/category/')), $content);
		return bm_digest_subscription($content);
	}
	if ($full_content) {
		$content = bm_article_sources($content, get_permalink());
	}
	$disclosure = bm_article_disclosure();
	return str_contains($content, $disclosure) ? $content : $content . "\n" . $disclosure;
}
add_filter('the_content_feed', function ($content) {
	return bm_feed_footer($content, true);
});
add_filter('the_excerpt_rss', function ($excerpt) {
	return get_option('rss_use_excerpt') || is_feed('rss') ? bm_feed_footer($excerpt) : $excerpt;
});

// Coupang Partners dynamic banner (carousel, tracking code AF4097691) under each post, with the
// disclosure the Fair Trade Commission requires next to affiliate links. Width 100% so the widget
// fits phones; Coupang's script builds the iframe. The script is a third-party render blocker, so it
// is injected only when the banner nears the viewport (the reserved min-height keeps layout still).
// Loaded late, g.js would place the widget before the document's last script tag, so the slot is
// passed as its "container" option.
add_action('generate_after_entry_content', function () {
	if (!is_singular('post')) {
		return;
	}
	?>
<aside class="bm-partners" aria-label="쿠팡 추천 상품">
	<div class="bm-partners__slot"></div>
	<script>
(function () {
	var box = document.currentScript.parentNode;
	var slot = box.querySelector('.bm-partners__slot');
	function load() {
		var script = document.createElement('script');
		script.src = 'https://ads-partners.coupang.com/g.js';
		script.onload = function () {
			new PartnersCoupang.G({"id":1051312,"template":"carousel","trackingCode":"AF4097691","width":"100%","height":"140","tsource":"","container":slot});
		};
		document.head.appendChild(script);
	}
	if ('IntersectionObserver' in window) {
		new IntersectionObserver(function (entries, observer) {
			if (entries[0].isIntersecting) {
				observer.disconnect();
				load();
			}
		}, { rootMargin: '300px' }).observe(box);
	} else {
		load();
	}
})();
	</script>
	<p class="bm-partners__note">이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.</p>
</aside>
	<?php
}, 6);

// --- Footer --------------------------------------------------------------------------------------

// Categories left out of the header menu (wp-setup.sh) and the footer list: the default category
// and every unlisted category in BLOG_CATEGORIES (`listed => false`), so navigation reflects the
// focused housing/loan/living-finance archive.
function blog_nav_hidden_category_ids(): array {
	$ids = [(int) get_option('default_category')];
	$hidden = function_exists('blog_unlisted_categories') ? blog_unlisted_categories() : ['automation'];
	foreach ($hidden as $slug) {
		$category = get_category_by_slug($slug);
		if ($category instanceof WP_Term) {
			$ids[] = (int) $category->term_id;
		}
	}
	return array_values(array_unique($ids));
}

add_action('generate_before_copyright', function () {
	echo '<div class="bm-footer"><div class="bm-footer__brand"><p class="bm-footer__name">', esc_html(get_bloginfo('name')), '</p><p>',
		esc_html((string) get_bloginfo('description')), '</p></div>';
	$categories = wp_list_categories([
		'title_li' => '',
		'echo' => false,
		'orderby' => 'count',
		'order' => 'DESC',
		'hide_empty' => true,
		'exclude' => blog_nav_hidden_category_ids(),
	]);
	if (is_string($categories) && trim($categories) !== '' && strpos($categories, 'cat-item-none') === false) {
		echo '<nav class="bm-footer__col" aria-label="카테고리"><p class="bm-footer__head">카테고리</p><ul>', $categories, '</ul></nav>'; // phpcs:ignore -- core markup
	}
	$tools = [];
	foreach ([
		'housing-subscription-schedule' => '아파트 청약 일정',
		'housing-subscription-score' => '청약 가점 계산기',
		'loan-calculator' => '대출 이자 계산기',
	] as $slug => $label) {
		$page = get_page_by_path($slug);
		if ($page instanceof WP_Post && $page->post_status === 'publish' && $page->post_password === '') {
			$tools[] = sprintf('<li><a href="%s">%s</a></li>', esc_url(get_permalink($page)), esc_html($label));
		}
	}
	if ($tools) {
		echo '<nav class="bm-footer__col" aria-label="청약·대출 도구"><p class="bm-footer__head">청약·대출 도구</p><ul>', implode('', $tools), '</ul></nav>'; // phpcs:ignore -- escaped above
	}
	echo '<nav class="bm-footer__col" aria-label="구독"><p class="bm-footer__head">구독</p><ul><li><a href="', esc_url(get_feed_link()), '">RSS 피드</a></li>';
	$subscribe = get_page_by_path('subscribe');
	if ($subscribe instanceof WP_Post) {
		echo '<li><a href="', esc_url(get_permalink($subscribe)), '">구독 방법</a></li>';
	}
	echo '</ul></nav>';
	if (has_nav_menu('bm_footer')) {
		echo '<nav class="bm-footer__col" aria-label="사이트 정보"><p class="bm-footer__head">사이트 정보</p>';
		wp_nav_menu(['theme_location' => 'bm_footer', 'container' => false, 'depth' => 1, 'fallback_cb' => false]);
		echo '</nav>';
	}
	echo '</div>';
}, 5);

add_filter('generate_copyright', function () {
	return '<span class="copyright">&copy; ' . esc_html(wp_date('Y')) . ' ' . esc_html(get_bloginfo('name')) . '</span>';
});

