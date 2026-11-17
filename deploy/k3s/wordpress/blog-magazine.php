<?php
/**
 * Plugin Name: Blog magazine layout (managed in deploy/k3s, read-only mount)
 * Description: News-magazine presentation on top of GeneratePress: header navigation, lead story and card grid, generated cover art for posts without a featured image, related posts, and a footer with the review pages. Styles live in blog-magazine.css.
 */

// Number of palettes in blog-magazine.css (--bm-cover-N-a/-b) and artwork variants in bm_cover_art().
const BM_COVER_PALETTES = 6;
const BM_COVER_ARTS = 3;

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
add_filter('generate_footer_entry_meta_items', function () {
	return is_singular('post') ? ['tags', 'post-navigation'] : [];
});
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

add_action('wp_head', function () {
	echo '<style id="blog-magazine-css">', file_get_contents(__DIR__ . '/blog-magazine.css'), "</style>\n";
}, 99);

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

function bm_cover(WP_Post $post, bool $linked): string {
	$hash = crc32($post->post_name !== '' ? $post->post_name : (string) $post->ID);
	$palette = $hash % BM_COVER_PALETTES;
	if (has_post_thumbnail($post)) {
		$inner = get_the_post_thumbnail($post, 'large', ['alt' => '', 'decoding' => 'async']);
		$class = 'bm-cover bm-cover--photo';
	} else {
		$categories = get_the_category($post->ID);
		$label = $categories ? '<span class="bm-cover__cat">' . esc_html($categories[0]->name) . '</span>' : '';
		$inner = bm_cover_art(intdiv($hash, BM_COVER_PALETTES) % BM_COVER_ARTS) . $label
			. '<span class="bm-cover__kw">' . esc_html(bm_cover_keyword(get_the_title($post))) . '</span>';
		$class = 'bm-cover bm-cover--' . $palette;
	}
	// The cover repeats the title link next to it, so it stays out of the tab order and the tree.
	return $linked
		? sprintf('<a class="%s" href="%s" tabindex="-1" aria-hidden="true">%s</a>', $class, esc_url(get_permalink($post)), $inner)
		: sprintf('<div class="%s" aria-hidden="true">%s</div>', $class, $inner);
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
		echo bm_cover($post, true); // phpcs:ignore -- escaped in bm_cover()
	}
});
// A post: the cover sits between the headline block and the text.
add_action('generate_after_entry_header', function () {
	$post = get_post();
	if ($post instanceof WP_Post && is_singular('post')) {
		echo bm_cover($post, false); // phpcs:ignore -- escaped in bm_cover()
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
	printf('<p class="bm-readtime">읽는 시간 약 %d분</p>', max(1, (int) ceil($characters / 500)));
});

// The source list gets its own classes so the stylesheet can mute it.
add_filter('the_content', function ($content) {
	if (!is_singular('post') || !in_the_loop() || !is_main_query()) {
		return $content;
	}
	return str_replace("<h2>참고 자료</h2>\n<ul>", "<h2 class=\"bm-sources__title\">참고 자료</h2>\n<ul class=\"bm-sources\">", $content);
});

// Reading progress: a bar driven by the page scroll in CSS alone (browsers without scroll-driven
// animations do not show it).
add_action('wp_footer', function () {
	if (is_singular('post')) {
		echo '<div class="bm-progress" aria-hidden="true"></div>';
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
		'밴드' => 'https://band.us/plugin/share?' . http_build_query(['body' => $title . "\n" . $url, 'route' => $url]),
	];
	echo '<div class="bm-share" data-url="', esc_attr($url), '" data-title="', esc_attr($title), '"><p class="bm-share__label">이 글 공유하기</p><div class="bm-share__buttons">',
		'<button type="button" class="bm-share__btn bm-share__native" hidden>공유</button>';
	foreach ($links as $label => $href) {
		printf('<a class="bm-share__btn" href="%s" target="_blank" rel="noopener noreferrer">%s</a>', esc_url($href), esc_html($label));
	}
	echo '<button type="button" class="bm-share__btn bm-share__copy">링크 복사</button></div></div>';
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
	copy.addEventListener('click', function () {
		navigator.clipboard.writeText(data.url).then(function () {
			copy.textContent = '복사했습니다';
		}, function () {
			window.prompt('이 주소를 복사하세요', data.url);
		});
	});
})();
</script>
	<?php
}, 4);

add_action('generate_after_entry_content', function () {
	if (!is_singular('post')) {
		return;
	}
	$about = get_page_by_path('about');
	printf(
		'<p class="bm-disclosure">이 글은 Google 트렌드에서 많이 검색된 주제를 뉴스 출처를 근거로 AI가 정리한 글입니다. 본문에 연결된 원문 기사를 함께 확인해 주세요.%s</p>',
		$about instanceof WP_Post ? ' <a href="' . esc_url(get_permalink($about)) . '">편집 원칙 보기</a>' : ''
	);
}, 5);

// Coupang Partners dynamic banner (carousel, tracking code AF4097691) under each post, with the
// disclosure the Fair Trade Commission requires next to affiliate links. Width 100% so the widget
// fits phones; Coupang's script builds the iframe.
add_action('generate_after_entry_content', function () {
	if (!is_singular('post')) {
		return;
	}
	?>
<aside class="bm-partners" aria-label="쿠팡 추천 상품">
	<script src="https://ads-partners.coupang.com/g.js"></script>
	<script>new PartnersCoupang.G({"id":1051312,"template":"carousel","trackingCode":"AF4097691","width":"100%","height":"140","tsource":""});</script>
	<p class="bm-partners__note">이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.</p>
</aside>
	<?php
}, 6);

// Related posts: same category first, topped up with the latest posts, never the current one.
add_action('generate_after_main_content', function () {
	if (!is_singular('post')) {
		return;
	}
	$current = (int) get_queried_object_id();
	$ids = get_posts([
		'numberposts' => 3,
		'post_type' => 'post',
		'fields' => 'ids',
		'exclude' => [$current],
		'category__in' => wp_get_post_categories($current),
	]);
	if (count($ids) < 3) {
		$ids = array_merge($ids, get_posts([
			'numberposts' => 3 - count($ids),
			'post_type' => 'post',
			'fields' => 'ids',
			'exclude' => array_merge([$current], $ids),
		]));
	}
	if (!$ids) {
		return;
	}
	echo '<aside class="bm-related" aria-labelledby="bm-related-title"><h2 id="bm-related-title">함께 읽을 글</h2><div class="bm-related__grid">';
	foreach ($ids as $id) {
		$post = get_post($id);
		if (!$post instanceof WP_Post) {
			continue;
		}
		$categories = get_the_category($id);
		printf(
			'<article class="bm-card">%s<div class="bm-card__meta">%s<time datetime="%s">%s</time></div><h3 class="bm-card__title"><a href="%s">%s</a></h3></article>',
			bm_cover($post, true), // phpcs:ignore -- escaped in bm_cover()
			$categories ? '<span class="bm-card__cat">' . esc_html($categories[0]->name) . '</span>' : '',
			esc_attr(get_the_date('c', $post)),
			esc_html(get_the_date('', $post)),
			esc_url(get_permalink($post)),
			esc_html(get_the_title($post))
		);
	}
	echo '</div></aside>';
});

// --- Footer --------------------------------------------------------------------------------------

// Categories left out of the header menu (wp-setup.sh) and the footer list: the default category and
// the leftover "작업 자동화" from the blog's earlier technical posts. Their posts stay published.
function blog_nav_hidden_category_ids(): array {
	$ids = [(int) get_option('default_category')];
	$automation = get_category_by_slug('automation');
	if ($automation instanceof WP_Term) {
		$ids[] = (int) $automation->term_id;
	}
	return $ids;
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

