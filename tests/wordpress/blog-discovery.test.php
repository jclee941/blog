<?php
// Small sites can publish the exact same entries in one file. Never trim a large
// provider or serve a partial map when WordPress expects another page.
$provider = static fn (array $types, array $entries) => new class ($types, $entries) {
	public function __construct(private array $types, private array $entries) {}
	public function get_sitemap_type_data(): array {
		return $this->types;
	}
	public function get_url_list(int $page, string $name): array {
		return $this->entries[$name][$page];
	}
};
$home = ['loc' => home_url('/'), 'lastmod' => '2026-12-17T01:00:00+00:00'];
$story = ['loc' => home_url('/story/')];
$term = ['loc' => home_url('/category/society/')];
$posts = $provider([['name' => 'post', 'pages' => 1], ['name' => 'page', 'pages' => 1]],
	['post' => [1 => [$story]], 'page' => [1 => [$home]]]);
$terms = $provider([['name' => 'category', 'pages' => 1], ['name' => 'post_tag', 'pages' => 0]],
	['category' => [1 => [$term]]]);
check('one complete map preserves provider entries and lastmod', blog_single_sitemap([$posts, $terms], 3), [$story, $home, $term]);
check('combined entries over the limit keep the index', blog_single_sitemap([$posts, $terms], 2), null);
check('multipage provider keeps the index', blog_single_sitemap([$posts, $provider([['name' => 'tag', 'pages' => 2]], [])], 20), null);
check('missing child entries keep the index', blog_single_sitemap([$posts, $provider([['name' => 'tag', 'pages' => 1]], ['tag' => [1 => []]])], 20), null);
check('empty registry stays with core', blog_single_sitemap([], 10), null);
check('password-protected pages stay out', apply_filters('wp_sitemaps_posts_query_args', [], 'page')['has_password'], false);
check('author sitemap stays disabled', apply_filters('wp_sitemaps_add_provider', $posts, 'users'), false);

// Both core callbacks run at priority 10. The mu-plugin loads between their registrations.
global $wp_test_hooks;
check('sitemap renderer shares the canonical redirect and core renderer priority',
	in_array('blog_render_single_sitemap', array_column($wp_test_hooks['template_redirect'][10] ?? [], 0), true), true);

// The homepage uses the same dates and fragment IDs as the stored schedule, even
// if the notice spans two weeks or the first phase listed has already ended.
$now = new DateTimeImmutable('2026-12-17 10:00', new DateTimeZone('Asia/Seoul'));
$block = [
	'checked' => $now->getTimestamp() - 3600,
	'html' => '<p data-week-start="2026-12-14">이번 주 접수</p>',
];
check('current schedule', blog_current_schedule_lead($block, $now), '이번 주 접수');
check('stale schedule', blog_current_schedule_lead($block, $now->modify('+1 day')), null);
check('future check', blog_current_schedule_lead($block, $now->modify('-2 hours')), null);
$monday = $now->modify('next Monday');
check('prior week after midnight', blog_current_schedule_lead(['checked' => $monday->getTimestamp() - 60] + $block, $monday), null);

$card = static fn (string $key, string $phases, string $week = '2026-12-14'): string =>
	"<article class=\"bm-apt\" id=\"housing-week-$week-$key\" data-complex-key=\"$key\" data-complex-name=\"단지 &amp; $key\"><dl>$phases</dl></article>";
$phase = static fn (string $kind, string $from, string $to): string =>
	"<div data-event-key=\"$kind\" data-start=\"$from\" data-end=\"$to\"><dt>$kind</dt><dd>$from~$to</dd></div>";
$today = $phase('rank2-local-other', '2026-12-17', '2026-12-17');
$tomorrow = $phase('rank1-local', '2026-12-18', '2026-12-18');
$active = $phase('special', '2026-12-16', '2026-12-17');
$ended = $phase('special', '2026-12-15', '2026-12-16');
$later = $phase('reception', '2026-12-21', '2026-12-22');
$notices = blog_home_schedule_notices(
	$card('1-1', $later) . $card('2-2', $tomorrow . $today . $ended)
	. $card('3-3', $ended . $active) . $card('3-3', $active . $later, '2026-12-21')
	. $card('4-4', $tomorrow), '2026-12-17');
check('up to three distinct notices by next reception', array_column($notices, 'name'), ['단지 & 3-3', '단지 & 2-2', '단지 & 4-4']);
check('exact first fragment across two lists', $notices[0]['id'], 'housing-week-2026-12-14-3-3');
check('preserve reception phase and date text', [$notices[1]['label'], $notices[1]['dates']], ['rank2-local-other', '2026-12-17~2026-12-17']);
check('no ended, results, contract or invalid links', blog_home_schedule_notices(
	$card('1', $ended) . $card('2', $phase('winner', '2026-12-18', '2026-12-18'))
	. $card('3', $phase('contract', '2026-12-18', '2026-12-20'))
	. str_replace('data-complex-key="4"', 'data-complex-key="5"', $card('4', $today)), '2026-12-17'), []);
check('fallback reception event with no breakdown', blog_home_schedule_notices($card('1', $later), '2026-12-17')[0]['label'], 'reception');

$parts = ['title' => '블로그', 'tagline' => '기본 설명'];
wp_test_request(['is' => ['front_page', 'home']]);
check('home keeps site name', apply_filters('document_title_parts', $parts)['title'], $parts['title']);
check('home describes the tools', apply_filters('document_title_parts', $parts)['tagline'] !== $parts['tagline'], true);
wp_test_request(['is' => ['front_page', 'home', 'paged']]);
check('paged archive stays distinct', apply_filters('document_title_parts', $parts), $parts);
foreach (['housing-subscription-schedule', 'housing-subscription-score', 'loan-calculator'] as $slug) {
	$fields = ['post_name' => $slug, 'post_type' => 'page'];
	$page = new WP_Post($fields);
	$title = apply_filters('single_post_title', '도구', $page);
	check("tool preview: $slug", str_starts_with($title, '도구 | '), true);
	check("child page: $slug", blog_preview_title('원문', new WP_Post(['post_parent' => 1] + $fields)), '원문');
	check("article: $slug", blog_preview_title('원문', new WP_Post(['post_name' => $slug])), '원문');
}

wp_test_request(['queried' => new WP_Post(['ID' => 234])]);
$disclosure = \Dom\HTMLDocument::createFromString('<!doctype html><body>' . bm_article_disclosure(), LIBXML_NOERROR, 'UTF-8');
check('no article-specific contact link', $disclosure->querySelector('a[href*="?article="]'), null);
check('correction form keeps its landing point', $disclosure->querySelector('form[method=get]')?->getAttribute('action'), home_url('/contact/#respond'));
check('correction form carries the post ID', $disclosure->querySelector('form input[name=article]')?->getAttribute('value'), '234');

$priority = ['/' => '홈', '/schedule/' => '일정', '/score/' => '가점', '/loan/' => '대출'];
$overlap = blog_visibility_inspection_plan(['/schedule/' => 7, '/story/' => 14], $priority);
check('one inspection per URL across cohorts', $overlap['urls'], ['/', '/schedule/', '/score/', '/loan/', '/story/']);
check('share results without losing checkpoints', $overlap['batch'], ['/schedule/' => 7, '/story/' => 14]);
check('keep checking after day 14', blog_visibility_inspection_plan([], $priority)['urls'], array_keys($priority));
$backlog = array_fill_keys(array_map(static fn ($i) => "/post-$i/", range(1, 12)), 7);
$full = blog_visibility_inspection_plan($backlog, $priority);
check('inspection budget covers priority and backlog', count($full['urls']), 10);
check('carry outstanding checks over in order', $full['batch'], array_slice($backlog, 0, 6, true));
check('no remaining budget never queries recent posts', blog_index_stats(0), ['checked' => 0, 'indexed' => 0, 'states' => []]);

// Only an actual registration gap or a changed public manifest requires another PUT.
$now = 10000;
$acknowledged = ['manifest' => 'old', 'lastAttempt' => 1000];
foreach ([
	'current' => [[], $acknowledged, 'old', null],
	'new URL or date' => [[], $acknowledged, 'new', 'changed'],
	'no registration' => [null, $acknowledged, 'old', 'unregistered'],
	'being processed' => [['isPending' => true], $acknowledged, 'new', null],
	'processing error' => [['errors' => 1], $acknowledged, 'old', null],
	'delivery error' => [null, ['error' => 'http-403'] + $acknowledged, 'new', null],
	'in cooldown' => [null, ['lastAttempt' => $now - 1] + $acknowledged, 'new', null],
	'not indexed' => [['indexed' => 0], $acknowledged, 'old', null],
] as $label => [$remote, $local, $manifest, $reason]) {
	check("sitemap reconciliation: $label", blog_discovery_reason($remote, $local, $manifest, $now), $reason);
}
check('do not submit from a local environment', blog_discovery_reconcile([]), []);
check('skip local PostSync', blog_discovery_after_deploy('http://localhost'), ['status' => 'disabled']);

$url = home_url('/schedule/');
$html = '<!doctype html><html><head><title>일정</title><link rel="canonical" href="' . $url . '">'
	. '<meta name="description" content="이번 주"><meta name="robots" content="index, follow"></head>'
	. '<body><main><h1>청약</h1><div class="entry-content"><a href="/tool/">계산기</a>'
	. '<span class="bm-data__checked">06:40 확인</span><script>const nonce="a";</script></div></main></body></html>';
$hash = blog_discovery_page_hash($html, $url);
check('anonymous page fingerprint', strlen((string) $hash), 64);
check('skip check timestamps and scripts', blog_discovery_page_hash(str_replace(['06:40', 'nonce'], ['20:40', 'token'], $html), $url), $hash);
foreach (['일정', '이번 주', '/tool/', '계산기'] as $detail) {
	check("detect changed public detail $detail", blog_discovery_page_hash(str_replace($detail, 'changed', $html), $url) !== $hash, true);
}
check('noindex is not eligible', blog_discovery_page_hash(str_replace('index, follow', 'NOINDEX, follow', $html), $url), null);
check('duplicated content pointing elsewhere', blog_discovery_page_hash($html, home_url('/alternate/')), null);
check('empty origin response', blog_discovery_page_hash('', $url), null);
$pages = ['/' => 'same', '/tool/' => 'new', '/article/' => 'published'];
check('installation records a baseline without mass IndexNow requests', blog_discovery_changes($pages, []), []);
check('identical render sends nothing', blog_discovery_changes($pages, $pages), []);
check('only changed, still public pages are notified',
	blog_discovery_changes($pages, ['/' => 'same', '/tool/' => 'old', '/gone/' => 'deleted']), ['/tool/']);
$shared = 'https://api.indexnow.org/indexnow';
$naver = 'https://searchadvisor.naver.com/indexnow';
check('home only goes to shared IndexNow', blog_indexnow_targets([home_url('/')], false), [$shared => [home_url('/')]]);
check('filter root, duplicates and unrelated hosts from deployment notices',
	blog_indexnow_targets([$url, $url, home_url('/'), 'https://other.example/test'], false),
	[$shared => [$url, home_url('/')], $naver => [$url]]);
check('post publication still includes home on the shared endpoint', blog_indexnow_targets([$url], true),
	[$shared => [$url, home_url('/')], $naver => [$url]]);
