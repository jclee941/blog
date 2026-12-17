<?php
/**
 * Plugin Name: Blog hardening and Korean polish (managed in deploy/k3s, read-only mount)
 * Description: Disables XML-RPC and pingbacks; allows application passwords for the in-cluster publisher; serves ads.txt, the IndexNow key and 410 Gone for retired slugs and news-sitemap.xml; sets the Korean tagline fallback; search engine metadata (description, canonical, Open Graph, JSON-LD), sitemap scope and IndexNow pings. Presentation lives in blog-magazine.php.
 */

// A tag archive with at least this many indexable posts is a topic hub; thinner ones stay noindex.
// mu-plugins load in file name order, so blog-magazine.php can read it too.
if (!defined('BLOG_HUB_MIN_POSTS')) {
	define('BLOG_HUB_MIN_POSTS', 5);
}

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
		return '청약 일정과 대출 금리, 생활경제 소식을 정리합니다';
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
// /news-sitemap.xml is retired and returns 410 Gone after the apex redirect.
add_action('init', function () {
	$uri = (string) ($_SERVER['REQUEST_URI'] ?? '/');
	$path = parse_url($uri, PHP_URL_PATH);
	$files = [
		'/ads.txt' => sprintf("google.com, %s, DIRECT, f08c47fec0942fa0\n", substr(BLOG_ADSENSE_CLIENT, strlen('ca-'))),
		'/' . BLOG_INDEXNOW_KEY . '.txt' => BLOG_INDEXNOW_KEY,
	];
	if (isset($files[$path])) {
		header('Content-Type: text/plain; charset=utf-8');
		header('Cache-Control: public, max-age=86400');
		echo $files[$path];
		exit;
	}
	if (strtolower((string) ($_SERVER['HTTP_HOST'] ?? '')) === 'jclee.me') {
		header('Location: https://blog.jclee.me' . (str_starts_with($uri, '/') ? $uri : '/'), true, 301);
		exit;
	}
	if ($path === '/news-sitemap.xml') {
		status_header(410);
		header('Content-Type: text/plain; charset=utf-8');
		header('X-Robots-Tag: noindex');
		header('Cache-Control: public, max-age=3600');
		echo "Gone\n";
		exit;
	}
}, 0);

// WP-Cron's loopback request would leave through the public URL, Cloudflare and the tunnel, and it
// drops the connection after 0.01 s by design, so cloudflared logs every one as "context canceled".
// Apache in this pod answers it directly; wp-cron.php ignores the client hang-up and finishes.
add_filter('cron_request', function ($request) {
	$query = (string) parse_url((string) $request['url'], PHP_URL_QUERY);
	$request['url'] = 'http://127.0.0.1/wp-cron.php' . ($query !== '' ? '?' . $query : '');
	$request['args']['headers'] = ($request['args']['headers'] ?? []) + [
		'Host' => (string) wp_parse_url(home_url(), PHP_URL_HOST),
		'X-Forwarded-Proto' => 'https',
	];
	return $request;
});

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

// Single housing/loan/IPO intent classifier shared by CTA selection, housing related-post
// filtering, and empty-search/404 page suggestions.
function blog_is_ipo_text(string $text): bool {
	return preg_match('/공모주|공모\s*청약|상장\s*청약|\bIPO\b|증거금/iu', $text) === 1;
}

function blog_finance_intent(string $text): ?string {
	if (blog_is_ipo_text($text)) {
		return null;
	}
	if (preg_match('/(?:청약|당첨)\s*가점/u', $text) === 1) {
		return 'score';
	}
	if (preg_match('/청약홈|견본\s*주택|모델\s*하우스|아파트\s*분양|공공\s*분양|분양가\s*상한제|분상제|입주자\s*모집/u', $text) === 1
		|| (preg_match('/청약|분양(?!가)|일반\s*분양|재공급|특별\s*공급/u', $text) === 1
			&& preg_match('/아파트|공동\s*주택|민영\s*주택|공공\s*주택|주택|주거|주거\s*단지|아파트\s*단지|분양\s*단지|브랜드\s*단지|세대|가구|무주택|계약\s*취소|재건축|재개발/u', $text) === 1)) {
		return 'schedule';
	}
	if (preg_match('/주담대|(?:주택\s*(?:담보\s*)?|전세\s*(?:자금\s*)?|디딤돌\s*|버팀목\s*|신생아\s*특례\s*|사잇돌\s*|신용\s*|가계\s*)대출|보금자리론|햇살론|대출\s*(?:금리|이자|상환|원리금|부담)|(?:월|추가)\s*상환액/u', $text) === 1) {
		return 'loan';
	}
	return null;
}

// Tags with at least BLOG_HUB_MIN_POSTS indexable posts, as term id => that number. Posts in
// unindexed categories (BLOG_CATEGORIES indexed=false) do not count: a tag made of match reports
// would be a hub of noindex pages. One query for all tags, kept until a post or its terms change.
function blog_hub_counts(): array {
	$cached = get_transient('blog_hub_counts');
	if (is_array($cached)) {
		return $cached;
	}
	global $wpdb;
	$excluded = array_map('intval', blog_unindexed_exclusion()['category__not_in'] ?? []);
	$skip = $excluded
		? " AND p.ID NOT IN (SELECT r.object_id FROM {$wpdb->term_relationships} r JOIN {$wpdb->term_taxonomy} x ON x.term_taxonomy_id = r.term_taxonomy_id WHERE x.taxonomy = 'category' AND x.term_id IN (" . implode(',', $excluded) . '))'
		: '';
	$rows = $wpdb->get_results(
		"SELECT tt.term_id AS id, COUNT(*) AS posts FROM {$wpdb->term_relationships} tr"
		. " JOIN {$wpdb->term_taxonomy} tt ON tt.term_taxonomy_id = tr.term_taxonomy_id AND tt.taxonomy = 'post_tag'"
		. " JOIN {$wpdb->posts} p ON p.ID = tr.object_id AND p.post_type = 'post' AND p.post_status = 'publish' AND p.post_password = ''{$skip}"
		. ' GROUP BY tt.term_id HAVING posts >= ' . (int) BLOG_HUB_MIN_POSTS
	);
	$counts = [];
	foreach (is_array($rows) ? $rows : [] as $row) {
		$counts[(int) $row->id] = (int) $row->posts;
	}
	set_transient('blog_hub_counts', $counts, HOUR_IN_SECONDS);
	return $counts;
}
foreach (['set_object_terms', 'transition_post_status', 'deleted_post'] as $hook) {
	add_action($hook, static function (): void {
		delete_transient('blog_hub_counts');
		delete_transient('blog_sitemap_tax_lastmod_category');
		delete_transient('blog_sitemap_tax_lastmod_post_tag');
	});
}

function blog_is_hub(WP_Term $term): bool {
	return isset(blog_hub_counts()[$term->term_id]);
}

// The queried tag when it has enough posts to be a topic hub, otherwise null.
function blog_hub_term(): ?WP_Term {
	$term = is_tag() ? get_queried_object() : null;
	return $term instanceof WP_Term && blog_is_hub($term) ? $term : null;
}

// Keep short menu labels while describing what each tool actually compares in link previews.
function blog_preview_title(string $title, WP_Post $post): string {
	if ($post->post_type !== 'page' || $post->post_parent !== 0) {
		return $title;
	}
	return $title . match ($post->post_name) {
		'housing-subscription-schedule' => ' | 지역별 접수일·분양가·1순위 경쟁률',
		'housing-subscription-score' => ' | 내 점수와 주택형별 당첨 가점 비교',
		'loan-calculator' => ' | 디딤돌·전세대출 금리로 월 상환액 계산',
		default => '',
	};
}
add_filter('single_post_title', 'blog_preview_title', 10, 2);

add_filter('document_title_parts', static function (array $parts): array {
	if (is_home() && is_front_page() && !is_paged()) {
		$parts['tagline'] = '아파트 청약 일정과 가점 계산기, 대출 이자 비교';
	}
	return $parts;
});

function blog_meta_description(): string {
	if (is_home() && is_front_page() && !is_paged()) {
		return '청약홈 공고에서 이번 주와 다음 주 아파트 청약 일정과 분양가를 확인하세요. 내 청약 가점을 최근 당첨 가점과 비교하고, 대출 금리별 월 상환액을 계산할 수 있습니다.';
	} elseif (is_front_page() || is_home()) {
		$raw = (string) get_bloginfo('description', 'display');
	} elseif (is_page('housing-subscription-schedule')) {
		return blog_current_schedule_lead()
			?? '한국부동산원 청약홈의 아파트 청약 접수 일정과 당첨자 발표일, 최근 마감 단지의 1순위 경쟁률을 확인하세요.';
	} elseif (is_page('housing-subscription-score')) {
		return '무주택 기간, 부양가족 수, 청약통장 가입 기간으로 민영주택 청약 가점을 계산하고 최근 한 달간 발표된 단지의 주택형별 최저 당첨 가점과 비교하세요.';
	} elseif (is_page('loan-calculator')) {
		return '디딤돌대출과 은행별 전세자금대출 금리로 월 상환액과 총이자를 계산하세요. 원리금균등·원금균등·만기일시 상환 방식별 차이와 금리 상승 때 늘어나는 부담을 비교할 수 있습니다.';
	} elseif (is_category()) {
		$term = get_queried_object();
		if (!$term instanceof WP_Term) {
			return '';
		}
		// wp-setup.sh gives every visible category a description; one created later by the writer has
		// none yet and still gets a sentence of its own instead of a shared or empty one.
		$raw = trim($term->description) !== ''
			? $term->description
			: sprintf('%s에서 %s 소식을 알기 쉽게 정리한 글을 모았습니다.', get_bloginfo('name'), $term->name);
	} elseif (is_tag()) {
		$term = blog_hub_term();
		if ($term === null) {
			return '';
		}
		$latest = get_posts(['numberposts' => 1, 'post_type' => 'post', 'tag_id' => $term->term_id] + blog_unindexed_exclusion());
		$count = blog_hub_counts()[$term->term_id] ?? $term->count;
		$raw = sprintf('%s 관련 글 %d편, 최근 %s', $term->name, $count, $latest ? get_the_date('n월 j일', $latest[0]) : '');
	} else {
		$post = is_singular() ? get_queried_object() : null;
		if (!$post instanceof WP_Post) {
			return '';
		}
		$raw = has_excerpt($post)
			? $post->post_excerpt
			// A page's [blog_data] marker (blog-opendata.php) is not text to describe the page with.
			: wp_trim_words(wp_strip_all_tags(strip_shortcodes((string) $post->post_content)), 36, '…');
	}
	return trim((string) preg_replace('/\s+/u', ' ', blog_plain_text($raw)));
}

// Address of the current category archive page. Core prints rel=canonical only on singular views;
// page 2 and later list different posts, so each page is its own canonical URL.
function blog_category_url(WP_Term $term): string {
	global $wp_rewrite;
	$url = (string) get_term_link($term);
	$paged = max(1, (int) get_query_var('paged'));
	if ($paged === 1) {
		return $url;
	}
	return $wp_rewrite->using_permalinks()
		? user_trailingslashit(trailingslashit($url) . $wp_rewrite->pagination_base . '/' . $paged, 'paged')
		: add_query_arg('paged', $paged, $url);
}

// schema.org BreadcrumbList from [name, url] pairs, outermost first.
function blog_breadcrumbs(array $trail): array {
	$items = [];
	foreach (array_values($trail) as $index => [$name, $url]) {
		$items[] = ['@type' => 'ListItem', 'position' => $index + 1, 'name' => $name, 'item' => $url];
	}
	return ['@type' => 'BreadcrumbList', 'itemListElement' => $items];
}

// Shortcode names of [blog_data name="..."] blocks embedded in a page, ignoring escaped [[...]].
function blog_page_data_blocks(WP_Post $post): array {
	$blocks = [];
	if (preg_match_all('/' . get_shortcode_regex(['blog_data']) . '/s', $post->post_content, $shortcodes, PREG_SET_ORDER)) {
		foreach ($shortcodes as $code) {
			if ($code[1] === '[' && $code[6] === ']') {
				continue;
			}
			$atts = shortcode_parse_atts($code[3]);
			$name = is_array($atts) ? (string) ($atts['name'] ?? '') : '';
			if (preg_match('/^[a-z-]+$/D', $name)) {
				$blocks[] = $name;
			}
		}
	}
	return array_values(array_unique($blocks));
}

// Latest modification timestamp for a page, including any embedded [blog_data] blocks.
function blog_page_modified_timestamp(WP_Post $post): int {
	$changed = (int) strtotime($post->post_modified_gmt . ' UTC');
	if (function_exists('blog_data_block')) {
		foreach (blog_page_data_blocks($post) as $name) {
			$changed = max($changed, (int) (blog_data_block($name)['changed'] ?? 0));
		}
	}
	return $changed;
}

// Comments are closed, so no comments feed is advertised in <head>. feed_links_extra stays: it
// advertises each category's own feed on category archives.
add_filter('feed_links_show_comments_feed', '__return_false');
add_filter('feed_links_extra_show_post_comments_feed', '__return_false');

// Description, Open Graph / Twitter card (link previews in KakaoTalk, Naver, X) and JSON-LD:
// Article with its breadcrumb on posts (every post explains a current news topic; Google article
// rich results), CollectionPage with its breadcrumb and a canonical link on category archives and on
// tag hubs, WebSite with a search action on the front page.
add_action('wp_head', function () {
	$front = is_front_page() || is_home();
	$queried = get_queried_object();
	$post = is_singular() && $queried instanceof WP_Post ? $queried : null;
	$category = !$front && is_category() && $queried instanceof WP_Term ? $queried : null;
	$tag = $front ? null : blog_hub_term();
	$term = $category ?? $tag;
	if (!$front && $post === null && $term === null) {
		return;
	}
	$site = (string) get_bloginfo('name');
	$home = home_url('/');
	$description = blog_meta_description();
	$article = $post !== null && $post->post_type === 'post';
	if ($post !== null) {
		$url = (string) get_permalink($post);
		$title = blog_plain_text(blog_preview_title(get_the_title($post), $post));
	} elseif ($term !== null) {
		$url = blog_category_url($term);
		$title = blog_plain_text(wp_get_document_title());
	} else {
		// Page 2 and later of the front page list different posts, so each is its own canonical URL.
		$paged = max(1, (int) get_query_var('paged'));
		$url = $paged > 1 ? get_pagenum_link($paged) : $home;
		$title = blog_plain_text(wp_get_document_title());
	}
	// Use the same posts, in the same order, as this page's main loop.
	global $wp_query;
	$thumbnail = false;
	$imageAlt = '';
	foreach ($post !== null ? [$post] : $wp_query->posts as $listed) {
		$attachment = get_post_thumbnail_id($listed);
		if ($attachment && ($thumbnail = wp_get_attachment_image_src($attachment, 'full'))) {
			$imageAlt = trim((string) get_post_meta($attachment, '_wp_attachment_image_alt', true));
			$imageAlt = $imageAlt !== '' ? $imageAlt : blog_plain_text(get_the_title($listed));
			break;
		}
	}
	$image = $thumbnail ? $thumbnail[0] : '';
	$published = $article ? (string) get_post_time('c', true, $post) : '';
	$modified = $article ? (string) get_post_modified_time('c', true, $post) : '';

	if ($description !== '') {
		printf("<meta name=\"description\" content=\"%s\">\n", esc_attr($description));
	}
	// Core prints rel=canonical only for singular views, so archives and the posts index get theirs
	// here; a static front page is singular and already has core's, which must stay the only one.
	if ($term !== null || ($front && !is_singular())) {
		printf("<link rel=\"canonical\" href=\"%s\">\n", esc_url($url));
	}
	// Size and alt text let crawlers and link previews lay out the image without fetching it first.
	$properties = [
		'og:locale' => 'ko_KR',
		'og:site_name' => $site,
		'og:type' => $article ? 'article' : 'website',
		'og:title' => $title,
		'og:url' => $url,
		'og:description' => $description,
		// Pages and posts without a featured image still preview with the site icon (blog-magazine.php).
		'og:image' => $image !== '' ? $image : home_url('/apple-touch-icon.png'),
		'og:image:width' => $thumbnail ? (string) $thumbnail[1] : '',
		'og:image:height' => $thumbnail ? (string) $thumbnail[2] : '',
		'og:image:alt' => $imageAlt,
		'article:published_time' => $published,
		'article:modified_time' => $modified,
	];
	foreach ($properties as $property => $content) {
		if ($content !== '') {
			printf("<meta property=\"%s\" content=\"%s\">\n", esc_attr($property), esc_attr($content));
		}
	}
	$twitterImage = $image !== '' ? $image : home_url('/apple-touch-icon.png');
	$twitterAlt = $imageAlt !== '' ? $imageAlt : $title;
	printf("<meta name=\"twitter:card\" content=\"%s\">\n", $image !== '' ? 'summary_large_image' : 'summary');
	printf("<meta name=\"twitter:title\" content=\"%s\">\n", esc_attr($title));
	if ($description !== '') {
		printf("<meta name=\"twitter:description\" content=\"%s\">\n", esc_attr($description));
	}
	printf("<meta name=\"twitter:image\" content=\"%s\">\n", esc_url($twitterImage));
	printf("<meta name=\"twitter:image:alt\" content=\"%s\">\n", esc_attr($twitterAlt));

	$owner = ['@type' => 'Organization', 'name' => $site, 'url' => $home];
	// Article rich results want a publisher logo; the author points at the About page, which says who
	// writes the blog (no url when the page does not exist).
	$publisher = $owner + ['logo' => ['@type' => 'ImageObject', 'url' => home_url('/apple-touch-icon.png')]];
	$about = get_page_by_path('about');
	$author = $about instanceof WP_Post ? ['url' => (string) get_permalink($about)] + $owner : $owner;
	if ($article) {
		$categories = get_the_category($post->ID);
		$section = $categories ? [[blog_plain_text($categories[0]->name), (string) get_term_link($categories[0])]] : [];
		$imageSchema = [];
		if ($image !== '') {
			$imageSchema = [
				'image' => [
					'@type' => 'ImageObject',
					'url' => $image,
					'width' => (int) $thumbnail[1],
					'height' => (int) $thumbnail[2],
					'caption' => $imageAlt,
				],
			];
		}
		$postTags = get_the_tags($post->ID);
		$keywords = is_array($postTags) && $postTags
			? ['keywords' => array_values(array_map(static fn(WP_Term $t): string => blog_plain_text($t->name), $postTags))]
			: [];
		$graph = [
			[
				'@type' => 'Article',
				'headline' => $title,
				'description' => $description,
				'url' => $url,
				'mainEntityOfPage' => $url,
				'datePublished' => $published,
				'dateModified' => $modified,
				'inLanguage' => 'ko-KR',
				'author' => $author,
				'publisher' => $publisher,
				'articleSection' => wp_list_pluck($categories, 'name'),
			] + $imageSchema + $keywords,
			blog_breadcrumbs(array_merge([['홈', $home]], $section, [[$title, $url]])),
		];
	} elseif ($post !== null && !$front) {
		$modifiedTs = blog_page_modified_timestamp($post);
		$pageModified = $modifiedTs > 0 ? wp_date(DATE_W3C, $modifiedTs) : (string) get_post_modified_time('c', true, $post);
		$website = ['@type' => 'WebSite', 'name' => $site, 'url' => $home];
		$slug = $post->post_name;
		if ($slug === 'loan-calculator' || $slug === 'housing-subscription-score') {
			$pageNode = [
				'@type' => 'WebApplication',
				'name' => $title,
				'description' => $description,
				'url' => $url,
				'inLanguage' => 'ko-KR',
				'applicationCategory' => 'FinanceApplication',
				'operatingSystem' => 'All',
				'isAccessibleForFree' => true,
				'offers' => ['@type' => 'Offer', 'price' => '0', 'priceCurrency' => 'KRW'],
				'dateModified' => $pageModified,
				'isPartOf' => $website,
				'publisher' => $publisher,
			];
		} elseif ($slug === 'housing-subscription-schedule') {
			$pageNode = [
				'@type' => 'CollectionPage',
				'name' => $title,
				'description' => $description,
				'url' => $url,
				'inLanguage' => 'ko-KR',
				'dateModified' => $pageModified,
				'isPartOf' => $website,
				'publisher' => $publisher,
			];
		} else {
			$pageNode = [
				'@type' => 'WebPage',
				'name' => $title,
				'description' => $description,
				'url' => $url,
				'inLanguage' => 'ko-KR',
				'dateModified' => $pageModified,
				'isPartOf' => $website,
				'publisher' => $publisher,
			];
		}
		$graph = [
			$pageNode,
			blog_breadcrumbs([['홈', $home], [$title, $url]]),
		];
	} elseif ($term !== null) {
		$name = blog_plain_text($term->name);
		$graph = [
			[
				'@type' => 'CollectionPage',
				'name' => $title,
				'description' => $description,
				'url' => $url,
				'inLanguage' => 'ko-KR',
				'isPartOf' => ['@type' => 'WebSite', 'name' => $site, 'url' => $home],
				'publisher' => $publisher,
			],
			blog_breadcrumbs([['홈', $home], [$name, (string) get_term_link($term)]]),
		];
	} else {
		$graph = [
			[
				'@type' => 'WebSite',
				'name' => $site,
				'description' => $description,
				'url' => $home,
				'inLanguage' => 'ko-KR',
				'publisher' => $publisher,
				'potentialAction' => [
					'@type' => 'SearchAction',
					'target' => home_url('/?s={search_term_string}'),
					'query-input' => 'required name=search_term_string',
				],
			],
		];
	}
	printf(
		"<script type=\"application/ld+json\">%s</script>\n",
		wp_json_encode(['@context' => 'https://schema.org', '@graph' => $graph], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_HEX_TAG)
	);
}, 1);

// Sitemap: posts, pages, categories and the tag hubs. The users sitemap would publish the author slug
// (the admin login) and tag archives under BLOG_HUB_MIN_POSTS are thin copies of the posts they list.
add_filter('wp_sitemaps_add_provider', function ($provider, $name) {
	return $name === 'users' ? false : $provider;
}, 10, 2);
// The sitemaps are served as plain XML. Core's XSL stylesheet only prettifies them for people, and
// browsers are dropping XSLT (Chrome warns on every sitemap); crawlers never use it.
add_filter('wp_sitemaps_stylesheet_url', '__return_false');
add_filter('wp_sitemaps_stylesheet_index_url', '__return_false');

// A freshly fetched index can still point to child maps last downloaded days earlier.
// Use the registered providers and their normal filters to deliver all URLs in one
// response while they fit on a single WordPress sitemap page. Core handles larger
// sites and continues to serve every child sitemap at its existing address.
function blog_single_sitemap(array $providers, int $limit): ?array {
	$urls = [];
	foreach ($providers as $provider) {
		foreach ($provider->get_sitemap_type_data() as $type) {
			if ($type['pages'] > 1) {
				return null;
			}
			if (!$type['pages']) {
				continue;
			}
			$entries = $provider->get_url_list(1, $type['name']);
			if (!$entries || count($urls) + count($entries) > $limit) {
				return null;
			}
			array_push($urls, ...$entries);
		}
	}
	return $urls ?: null;
}

function blog_render_single_sitemap(): void {
	if (get_query_var('sitemap') !== 'index' || get_query_var('sitemap-stylesheet')) {
		return;
	}
	$server = wp_sitemaps_get_server();
	if (!$server->sitemaps_enabled()) {
		return;
	}
	$urls = blog_single_sitemap(wp_get_sitemap_providers(), wp_sitemaps_get_max_urls('post'));
	if ($urls !== null) {
		$server->renderer->render_sitemap($urls);
		exit;
	}
}
// At the default priority, registration order puts us after redirect_canonical
// (default-filters.php) and before WP_Sitemaps::render_sitemaps (registered on init).
// This lets WordPress canonicalize /sitemap.xml and /?sitemap=index before we emit XML.
add_action('template_redirect', 'blog_render_single_sitemap');

// Single category registry owned by the repository (wp-setup.sh creates/updates terms and
// descriptions; manifests.test.ts verifies alignment with TS schemas and TOPIC_EXCLUDE).
// - indexed: false keeps posts and archives out of search engines, home/search feeds and sitemaps.
// - listed: false hides categories from navigation and taxonomy sitemaps (legacy 'automation'
//   stays indexed at its archive URL while omitted from nav/sitemaps; 'digest' keeps its RSS).
const BLOG_CATEGORIES = [
	'developer-tools' => ['name' => '개발 도구', 'description' => '', 'indexed' => true, 'listed' => true],
	'server-operation' => ['name' => '서버 운영', 'description' => '', 'indexed' => true, 'listed' => true],
	'automation' => ['name' => '작업 자동화', 'description' => '', 'indexed' => true, 'listed' => false],
	'trends' => ['name' => '트렌드', 'description' => '', 'indexed' => false, 'listed' => false],
	'entertainment' => [
		'name' => '연예',
		'description' => '화제가 된 방송, 영화, 음악과 연예계 소식을 배경부터 차분하게 정리합니다.',
		'indexed' => false,
		'listed' => false,
	],
	'sports' => [
		'name' => '스포츠',
		'description' => '경기 결과와 이적, 대회 소식을 맥락과 함께 알기 쉽게 정리합니다.',
		'indexed' => false,
		'listed' => false,
	],
	'economy' => [
		'name' => '경제',
		'description' => '주택 청약·분양과 대출 금리, 부동산 세금, 물가와 생활금융 변화를 실용 정보 중심으로 정리합니다.',
		'indexed' => true,
		'listed' => true,
	],
	'society' => [
		'name' => '사회',
		'description' => '연금·정년·근로 기준과 복지 지원금 등 생활에 직접 닿는 제도 변화를 공식 자료와 함께 정리합니다.',
		'indexed' => true,
		'listed' => true,
	],
	'tech' => [
		'name' => 'IT·과학',
		'description' => '새로운 기술과 서비스, 과학 연구 소식을 어렵지 않게 풀어 정리합니다.',
		'indexed' => false,
		'listed' => false,
	],
	'life' => [
		'name' => '생활·문화',
		'description' => '날씨, 여행, 음식, 문화 행사처럼 일상과 맞닿은 이야기를 정리합니다.',
		'indexed' => false,
		'listed' => false,
	],
	'digest' => [
		'name' => '하루 정리',
		'description' => '하루 동안 올라온 글을 저녁마다 한 편으로 묶어 정리합니다.',
		'indexed' => false,
		'listed' => false,
	],
];

function blog_unindexed_categories(): array {
	return array_keys(array_filter(BLOG_CATEGORIES, static fn (array $meta): bool => !$meta['indexed']));
}

function blog_unlisted_categories(): array {
	return array_keys(array_filter(BLOG_CATEGORIES, static fn (array $meta): bool => !$meta['listed']));
}

function blog_sitemap_excluded_category_ids(): array {
	$exclude = [(int) get_option('default_category')];
	foreach (blog_unlisted_categories() as $slug) {
		$cat = get_category_by_slug($slug);
		if ($cat instanceof WP_Term) {
			$exclude[] = (int) $cat->term_id;
		}
	}
	return array_values(array_unique(array_filter($exclude)));
}

// Only indexable categories and topic hubs appear in taxonomy sitemaps.
add_filter('wp_sitemaps_taxonomies_query_args', function ($args, $taxonomy) {
	if ($taxonomy === 'category') {
		$args['exclude'] = blog_sitemap_excluded_category_ids();
		return $args;
	}
	if ($taxonomy !== 'post_tag') {
		return $args;
	}
	$tags = get_terms(['taxonomy' => 'post_tag', 'hide_empty' => true, 'update_term_meta_cache' => false]);
	$args['include'] = array_values(array_map(
		static fn(WP_Term $term): int => $term->term_id,
		array_filter($tags, 'blog_is_hub')
	)) ?: [0];
	return $args;
}, 10, 2);
// Googlebot keeps fetching the users sitemap it saw in an older sitemap index. 410 says it is gone for
// good, so crawlers drop it sooner than they drop a 404. The tag sitemap lives on as the hub listing.
add_action('init', function () {
	$path = (string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH);
	if (preg_match('#^/wp-sitemap-users-\d+\.xml$#', $path)) {
		status_header(410);
		header('Content-Type: text/plain; charset=utf-8');
		echo "Gone\n";
		exit;
	}
}, 0);

function blog_is_unindexed_post(?WP_Post $post = null): bool {
	return has_category(blog_unindexed_categories(), $post);
}

// Query arguments that leave those categories out. Empty when none of them exists yet.
function blog_unindexed_exclusion(): array {
	$ids = [];
	foreach (blog_unindexed_categories() as $slug) {
		$category = get_category_by_slug($slug);
		if ($category instanceof WP_Term) {
			$ids[] = (int) $category->term_id;
		}
	}
	return $ids ? ['category__not_in' => $ids] : [];
}

add_filter('wp_sitemaps_posts_query_args', function ($args, $post_type) {
	$args['has_password'] = false;
	if ($post_type !== 'post') {
		return $args;
	}
	$args['orderby'] = 'modified';
	$args['order'] = 'DESC';
	return $args + blog_unindexed_exclusion();
}, 10, 2);

function blog_latest_modified_w3c(array $queryArgs): ?string {
	$posts = get_posts($queryArgs + [
		'post_status' => 'publish',
		'has_password' => false,
		'numberposts' => 1,
		'orderby' => 'modified',
		'order' => 'DESC',
		'no_found_rows' => true,
		'update_post_meta_cache' => false,
		'update_post_term_cache' => false,
	]);
	if (!$posts) {
		return null;
	}
	$time = strtotime($posts[0]->post_modified_gmt . ' UTC');
	return $time ? wp_date(DATE_W3C, $time) : null;
}

function blog_latest_taxonomy_modified_w3c(string $taxonomy): ?string {
	if ($taxonomy !== 'category' && $taxonomy !== 'post_tag') {
		return null;
	}
	$cacheKey = "blog_sitemap_tax_lastmod_$taxonomy";
	$cached = get_transient($cacheKey);
	if (is_array($cached) && array_key_exists('value', $cached)) {
		return is_string($cached['value']) ? $cached['value'] : null;
	}
	global $wpdb;
	$excludedPosts = array_map('intval', blog_unindexed_exclusion()['category__not_in'] ?? []);
	$skipPosts = $excludedPosts
		? " AND p.ID NOT IN (SELECT r.object_id FROM {$wpdb->term_relationships} r JOIN {$wpdb->term_taxonomy} x ON x.term_taxonomy_id = r.term_taxonomy_id WHERE x.taxonomy = 'category' AND x.term_id IN (" . implode(',', $excludedPosts) . '))'
		: '';
	$termFilter = '';
	if ($taxonomy === 'category') {
		$excludedTerms = blog_sitemap_excluded_category_ids();
		if ($excludedTerms) {
			$termFilter = ' AND tt.term_id NOT IN (' . implode(',', array_map('intval', $excludedTerms)) . ')';
		}
	} else {
		$hubIds = array_map('intval', array_keys(blog_hub_counts()));
		if (!$hubIds) {
			set_transient($cacheKey, ['value' => null], HOUR_IN_SECONDS);
			return null;
		}
		$termFilter = ' AND tt.term_id IN (' . implode(',', $hubIds) . ')';
	}
	$gmt = $wpdb->get_var($wpdb->prepare(
		"SELECT MAX(p.post_modified_gmt) FROM {$wpdb->term_relationships} tr"
		. " JOIN {$wpdb->term_taxonomy} tt ON tt.term_taxonomy_id = tr.term_taxonomy_id AND tt.taxonomy = %s"
		. " JOIN {$wpdb->posts} p ON p.ID = tr.object_id AND p.post_type = 'post' AND p.post_status = 'publish' AND p.post_password = ''{$skipPosts}{$termFilter}",
		$taxonomy
	));
	$time = is_string($gmt) && $gmt !== '' ? strtotime($gmt . ' UTC') : false;
	$value = $time ? wp_date(DATE_W3C, $time) : null;
	set_transient($cacheKey, ['value' => $value], HOUR_IN_SECONDS);
	return $value;
}

add_filter('wp_sitemaps_index_entry', function ($entry, $object_type, $object_subtype, $page) {
	if ($object_type === 'post' && $object_subtype === 'page') {
		// The pages sitemap includes the homepage and data blocks whose content changes between edits.
		$provider = wp_get_sitemap_providers()['posts'] ?? null;
		if ($provider !== null) {
			$newest = 0;
			foreach ($provider->get_url_list($page, 'page') as $url) {
				$time = strtotime($url['lastmod'] ?? '');
				if ($time !== false && $time > $newest) {
					$newest = $time;
					$entry['lastmod'] = $url['lastmod'];
				}
			}
		}
		return $entry;
	}
	if ($object_type === 'term') {
		$lastmod = blog_latest_taxonomy_modified_w3c((string) $object_subtype);
		if ($lastmod !== null) {
			$entry['lastmod'] = $lastmod;
		}
		return $entry;
	}
	if ($object_type === 'post' && $object_subtype === 'post') {
		$lastmod = blog_latest_modified_w3c(['post_type' => 'post'] + blog_unindexed_exclusion());
		if ($lastmod !== null) {
			$entry['lastmod'] = $lastmod;
		}
	}
	return $entry;
}, 10, 4);

add_filter('wp_sitemaps_taxonomies_entry', function ($entry, $term_id, $taxonomy) {
	$lastmod = blog_latest_modified_w3c([
		'post_type' => 'post',
		'tax_query' => [[
			'taxonomy' => $taxonomy,
			'field' => 'term_id',
			'terms' => [(int) $term_id],
		]],
	] + blog_unindexed_exclusion());
	if ($lastmod !== null) {
		$entry['lastmod'] = $lastmod;
	}
	return $entry;
}, 10, 3);

// Retired single-post slugs (legacy drafted or trashed posts) answer 410 Gone so search crawlers drop them promptly.
function blog_retired_slug_from_path(string $path): ?string {
	if (preg_match('/^\/([a-z0-9][a-z0-9-]{0,199})\/?$/', $path, $match) !== 1) {
		return null;
	}
	return $match[1];
}

function blog_is_retired_post_request(array $context): ?string {
	if (empty($context['is_404'])
		|| !empty($context['logged_in'])
		|| !in_array($context['method'] ?? '', ['GET', 'HEAD'], true)
		|| ($context['query_string'] ?? '') !== '') {
		return null;
	}
	return blog_retired_slug_from_path((string) ($context['path'] ?? ''));
}

add_action('template_redirect', function () {
	$slug = blog_is_retired_post_request([
		'is_404' => is_404(),
		'logged_in' => is_user_logged_in(),
		'method' => (string) ($_SERVER['REQUEST_METHOD'] ?? ''),
		'query_string' => (string) ($_SERVER['QUERY_STRING'] ?? ''),
		'path' => (string) parse_url((string) ($_SERVER['REQUEST_URI'] ?? '/'), PHP_URL_PATH),
	]);
	if ($slug === null) {
		return;
	}
	global $wpdb;
	$found = $wpdb->get_var($wpdb->prepare(
		"SELECT 1 FROM {$wpdb->posts} WHERE post_type = 'post' AND post_name = %s AND post_status IN ('draft', 'trash') LIMIT 1",
		$slug
	));
	if ($found === null) {
		return;
	}
	status_header(410);
	header('Content-Type: text/plain; charset=utf-8');
	header('X-Robots-Tag: noindex');
	header('Cache-Control: public, max-age=3600');
	echo "Gone\n";
	exit;
}, 2);

// Public static and tool pages managed by wp-setup.sh. Explicit allow-list so /contact/ and any
// ad-hoc admin page stay out of the edge cache even when comments are closed.
const BLOG_CACHEABLE_PAGES = [
	'about',
	'subscribe',
	'housing-subscription-schedule',
	'loan-calculator',
	'housing-subscription-score',
	'privacy-policy',
];

// Cache headers for crawlers and the Cloudflare edge. HTML otherwise carries none and is always a
// miss; the short s-maxage keeps new posts and opendata blocks visible within minutes while the
// edge absorbs bursts, and stale-if-error keeps pages up through an origin restart. wp_headers
// runs after core has chosen nocache headers for logged-in users and 404s, so existing
// Cache-Control headers are never overridden. Search, non-hub tags, unlisted or interactive pages
// (contact or open comments), sitemap stylesheets, password-protected entries, 404s and
// query-string requests stay uncached.
function blog_public_cache_control(array $context): ?string {
	if (!empty($context['has_cache_control'])
		|| !empty($context['logged_in'])
		|| !in_array($context['method'] ?? '', ['GET', 'HEAD'], true)) {
		return null;
	}
	if (!empty($context['is_feed'])) {
		// Only the main feed; category feeds (including the digest subscription) keep core's behavior.
		return (empty($context['is_archive']) && empty($context['is_search']) && empty($context['is_singular']) && empty($context['is_comment_feed']))
			? 'public, max-age=300'
			: null;
	}
	if (($context['query_string'] ?? '') !== ''
		|| !empty($context['is_404'])
		|| !empty($context['is_search'])
		|| !empty($context['password_required'])
		|| !empty($context['has_password'])
		|| !empty($context['is_sitemap_stylesheet'])) {
		return null;
	}
	if (!empty($context['is_sitemap'])) {
		// Omit stale-while-revalidate so Googlebot does not receive stale cached XML right after an automated GSC API submit.
		// WP_Sitemaps::send_404() runs on template_redirect and overrides this with nocache_headers().
		return 'public, max-age=300, stale-if-error=86400';
	}
	if (!empty($context['is_front_page'])
		|| !empty($context['is_home'])
		|| !empty($context['is_category'])
		|| !empty($context['is_post'])
		|| (!empty($context['is_cacheable_page']) && empty($context['comments_open']))
		|| !empty($context['is_hub_tag'])) {
		return 'public, max-age=60, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400';
	}
	return null;
}

add_filter('wp_headers', function ($headers) {
	if (!is_array($headers)) {
		return $headers;
	}
	$hasCacheControl = false;
	foreach ($headers as $name => $value) {
		if (strcasecmp((string) $name, 'Cache-Control') === 0 && trim((string) $value) !== '') {
			$hasCacheControl = true;
			break;
		}
	}
	$queried = is_singular() ? get_queried_object() : null;
	$sitemap = get_query_var('sitemap');
	$stylesheet = get_query_var('sitemap-stylesheet');
	$isSitemapStylesheet = is_string($stylesheet) && $stylesheet !== '';
	$cacheControl = blog_public_cache_control([
		'has_cache_control' => $hasCacheControl,
		'logged_in' => is_user_logged_in(),
		'method' => (string) ($_SERVER['REQUEST_METHOD'] ?? ''),
		'is_feed' => is_feed(),
		'is_archive' => is_archive(),
		'is_search' => is_search(),
		'is_singular' => is_singular(),
		'is_comment_feed' => is_comment_feed(),
		'query_string' => (string) ($_SERVER['QUERY_STRING'] ?? ''),
		'is_404' => is_404(),
		'password_required' => post_password_required(),
		'has_password' => $queried instanceof WP_Post && $queried->post_password !== '',
		'is_sitemap_stylesheet' => $isSitemapStylesheet,
		'is_sitemap' => is_string($sitemap) && $sitemap !== '' && !$isSitemapStylesheet,
		'is_front_page' => is_front_page(),
		'is_home' => is_home(),
		'is_category' => is_category(),
		'is_post' => is_singular('post'),
		'is_cacheable_page' => is_page()
			&& $queried instanceof WP_Post
			&& $queried->post_parent === 0
			&& in_array($queried->post_name, BLOG_CACHEABLE_PAGES, true),
		'comments_open' => comments_open(),
		'is_hub_tag' => is_tag() && blog_hub_term() !== null,
	]);
	if ($cacheControl !== null) {
		$headers['Cache-Control'] = $cacheControl;
	}
	return $headers;
});

// Cloudflare would otherwise keep robots.txt for its 4 hour default, hiding a changed Sitemap line.
add_action('do_robotstxt', function () {
	header('Cache-Control: public, max-age=3600');
});

// On a single-author blog the author archive repeats the front page and exposes the login slug
// (also reachable as /?author=1), so it is sent home. Priority 1: core's redirect_canonical runs at
// 10 and would first answer /?author=1 with a Location that spells the slug.
add_action('template_redirect', function () {
	if (is_author()) {
		wp_safe_redirect(home_url('/'), 301);
		exit;
	}
}, 1);
// The REST user list spells the same slugs to anyone. Signed-in requests keep it (the admin screens
// use it), and /users/me, which the worker asks with its application password, is not touched.
add_filter('rest_endpoints', function ($endpoints) {
	if (!is_user_logged_in()) {
		unset($endpoints['/wp/v2/users'], $endpoints['/wp/v2/users/(?P<id>[\d]+)']);
	}
	return $endpoints;
});
// The site is HTTPS only (the tunnel redirects plain HTTP); browsers are told to stay on it.
add_action('send_headers', function () {
	header('Strict-Transport-Security: max-age=31536000');
});

// Thin listings (tags under BLOG_HUB_MIN_POSTS posts, date archives, unindexed categories) and
// the posts in those categories stay out of the index; their links are still followed.
add_filter('wp_robots', function ($robots) {
	if ((is_tag() && blog_hub_term() === null) || is_date() || is_category(blog_unindexed_categories()) || is_search() || is_404() || (is_singular('post') && blog_is_unindexed_post())) {
		$robots['noindex'] = true;
		$robots['follow'] = true;
	}
	return $robots;
});

function blog_indexnow_targets(array $urls, bool $includeHome): array {
	$home = home_url('/');
	$urls = array_values(array_unique(array_filter($urls, static fn ($url) => is_string($url) && str_starts_with($url, $home))));
	// Naver rejects the root URL with 422 even alongside valid pages. A home-only
	// change is still a valid notification for the shared IndexNow endpoint.
	return array_filter([
		'https://api.indexnow.org/indexnow' => $includeHome && $urls ? array_values(array_unique([...$urls, $home])) : $urls,
		'https://searchadvisor.naver.com/indexnow' => array_values(array_diff($urls, [$home])),
	]);
}

function blog_indexnow_ping(array $urls, bool $includeHome = false, string $context = ''): void {
	// Only the public host owns the key; a local or staging copy must not announce its URLs.
	if (wp_parse_url(home_url(), PHP_URL_HOST) !== 'blog.jclee.me') {
		return;
	}
	if ($context === 'deployment') {
		if (!wp_sitemaps_get_server()->sitemaps_enabled()) {
			return;
		}
		$urls = array_filter($urls, 'blog_discovery_public_url');
	}
	$targets = blog_indexnow_targets($urls, $includeHome);
	$host = (string) wp_parse_url(home_url(), PHP_URL_HOST);
	$keyLocation = home_url('/' . BLOG_INDEXNOW_KEY . '.txt');
	foreach ($targets as $endpoint => $urlList) {
		$body = wp_json_encode([
			'host' => $host,
			'key' => BLOG_INDEXNOW_KEY,
			'keyLocation' => $keyLocation,
			'urlList' => $urlList,
		], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
		$response = wp_remote_post($endpoint, [
			'timeout' => 5,
			'headers' => ['Content-Type' => 'application/json; charset=utf-8'],
			'body' => $body,
		]);
		$code = is_wp_error($response) ? $response->get_error_message() : wp_remote_retrieve_response_code($response);
		if (!in_array($code, [200, 202], true)) {
			error_log(sprintf('blog: IndexNow ping to %s%s failed: %s', wp_parse_url($endpoint, PHP_URL_HOST), $context !== '' ? " ($context)" : '', (string) $code));
		}
	}
}

add_action('blog_indexnow_ping_event', 'blog_indexnow_ping', 10, 3);

function blog_indexnow_queue(array $urls, bool $includeHome = false, string $context = '', ?int $when = null): bool {
	if (wp_parse_url(home_url(), PHP_URL_HOST) !== 'blog.jclee.me') {
		return false;
	}
	$urls = array_values(array_unique(array_filter($urls, 'is_string')));
	if (!$urls) {
		return false;
	}
	$args = [$urls, $includeHome, $context];
	if (!wp_next_scheduled('blog_indexnow_ping_event', $args)) {
		$scheduled = wp_schedule_single_event($when ?? time(), 'blog_indexnow_ping_event', $args, true);
		if (is_wp_error($scheduled) || $scheduled === false) {
			error_log(sprintf(
				'blog: failed to schedule IndexNow ping%s: %s',
				$context !== '' ? " ($context)" : '',
				is_wp_error($scheduled) ? $scheduled->get_error_message() : 'false'
			));
			return false;
		}
	}
	if ($when === null) {
		spawn_cron();
	}
	return true;
}

function blog_sitemap_paths_for_post(WP_Post $post): array {
	return ['/wp-sitemap.xml'];
}

$blog_post_was_unindexed = [];
add_action('pre_post_update', static function ($post_id) use (&$blog_post_was_unindexed): void {
	$before = get_post((int) $post_id);
	if ($before instanceof WP_Post && $before->post_type === 'post') {
		$blog_post_was_unindexed[(int) $post_id] = blog_is_unindexed_post($before);
	}
}, 10, 1);

// A post that becomes or stays published (the writer publishes and refreshes through REST) is
// announced to IndexNow at once instead of waiting for the next crawl, together with the listings it
// changed: the front page, its category archives and its tag hubs. wp_after_insert_post runs after REST has saved
// the categories (transition_post_status still sees the default category on a new post). Failed
// pings or queued sitemap submits only delay discovery, so they are logged and the save goes on.
add_action('wp_after_insert_post', function ($post_id, $post, $update = false, $post_before = null) use (&$blog_post_was_unindexed) {
	$id = (int) $post_id;
	$wasUnindexed = $blog_post_was_unindexed[$id] ?? false;
	unset($blog_post_was_unindexed[$id]);
	if (!$post instanceof WP_Post || !in_array($post->post_type, ['post', 'page'], true)) {
		return;
	}
	$isPublicNow = $post->post_status === 'publish'
		&& $post->post_password === ''
		&& ($post->post_type === 'page' || !blog_is_unindexed_post($post));
	$wasPublicBefore = $post_before instanceof WP_Post
		&& $post_before->post_status === 'publish'
		&& $post_before->post_password === ''
		&& ($post_before->post_type === 'page' || !$wasUnindexed);
	$sitemapPaths = blog_sitemap_paths_for_post($post);
	if ($isPublicNow) {
		$urls = [(string) get_permalink($post)];
		if ($post->post_type === 'post') {
			$excludedCategories = blog_sitemap_excluded_category_ids();
			foreach (get_the_category($post->ID) as $term) {
				if (!in_array((int) $term->term_id, $excludedCategories, true)) {
					$link = get_term_link($term);
					if (is_string($link)) {
						$urls[] = $link;
					}
				}
			}
			foreach (get_the_tags($post->ID) ?: [] as $term) {
				if (blog_is_hub($term)) {
					$link = get_term_link($term);
					if (is_string($link)) {
						$urls[] = $link;
					}
				}
			}
		}
		blog_indexnow_ping($urls, $post->post_type === 'post', sprintf('%s %d', $post->post_type, $post->ID));
		if (function_exists('blog_gsc_sitemap_queue')) {
			blog_gsc_sitemap_queue($sitemapPaths, sprintf('%s:%d', $post->post_type, $post->ID));
		}
		return;
	}
	if ($wasPublicBefore && function_exists('blog_gsc_sitemap_queue')) {
		blog_gsc_sitemap_queue($sitemapPaths, sprintf('unpublish:%s:%d', $post->post_type, $post->ID));
	}
}, 10, 4);

add_action('before_delete_post', function ($post_id, $post) {
	if (!$post instanceof WP_Post || !in_array($post->post_type, ['post', 'page'], true)) {
		return;
	}
	if ($post->post_status === 'publish'
		&& $post->post_password === ''
		&& ($post->post_type === 'page' || !blog_is_unindexed_post($post))
		&& function_exists('blog_gsc_sitemap_queue')) {
		blog_gsc_sitemap_queue(blog_sitemap_paths_for_post($post), sprintf('delete:%s:%d', $post->post_type, $post->ID));
	}
}, 10, 2);
