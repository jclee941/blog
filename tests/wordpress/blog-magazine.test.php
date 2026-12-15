<?php
// bm_article_tool() and bm_is_housing_post() (blog-magazine.php) delegate intent classification
// to blog_finance_intent() (blog-hardening.php): "청약" alone also describes IPO subscriptions and
// commercial, pet or land lots, so housing tools and related lists must reject IPO stories.

$stories = json_decode((string) file_get_contents(__DIR__ . '/finance-intent.json'), true, 512, JSON_THROW_ON_ERROR);
$intentToTool = [
	'score' => 'housing-subscription-score',
	'schedule' => 'housing-subscription-schedule',
	'loan' => 'loan-calculator',
];

foreach ($stories as $subject => $intent) {
	$tool = bm_article_tool((string) $subject);
	$wantTool = is_string($intent) ? ($intentToTool[$intent] ?? null) : null;
	check("bm_article_tool: $subject", $tool[0] ?? null, $wantTool);
	if ($tool !== null) {
		check(
			"bm_article_tool: $subject has an event and a label",
			count(array_filter($tool, static fn($part) => is_string($part) && $part !== '')),
			3
		);
	}
	$post = new WP_Post(['post_title' => (string) $subject, 'post_excerpt' => '']);
	check(
		"bm_is_housing_post: $subject",
		bm_is_housing_post($post),
		in_array($intent, ['schedule', 'score'], true)
	);
}

check('bm_tool_intents: schedule', bm_tool_intents('housing-subscription-schedule'), ['schedule', 'score']);
check('bm_tool_intents: score', bm_tool_intents('housing-subscription-score'), ['score', 'schedule']);
check('bm_tool_intents: loan', bm_tool_intents('loan-calculator'), ['loan']);
check('bm_tool_intents: non-tool', bm_tool_intents('about'), null);

$candidates = [
	new WP_Post(['ID' => 1, 'post_title' => '청약 가점 계산 기준과 무주택 기간 산정', 'post_excerpt' => '']),
	new WP_Post(['ID' => 2, 'post_title' => '고창 디에트르 아파트 분양 청약 일정 정리', 'post_excerpt' => '']),
	new WP_Post(['ID' => 3, 'post_title' => '디딤돌 대출 금리 우대 조건 비교', 'post_excerpt' => '']),
	new WP_Post(['ID' => 4, 'post_title' => '공모주 청약 일정과 균등배정 증거금 안내', 'post_excerpt' => '']),
	new WP_Post(['ID' => 5, 'post_title' => '잠실 래미안 아파트 분양 일반공급 안내', 'post_excerpt' => '']),
	new WP_Post(['ID' => 6, 'post_title' => '국민연금 보험료율 인상 정리', 'post_excerpt' => '']),
	new WP_Post(['ID' => 7, 'post_title' => '주택담보대출 월 상환액 계산 포인트', 'post_excerpt' => '']),
];
$idsOf = static fn(array $posts): array => array_map(static fn(WP_Post $p): int => $p->ID, $posts);

check(
	'bm_tool_related_posts: schedule prioritizes schedule then score and excludes loan/IPO/general',
	$idsOf(bm_tool_related_posts('housing-subscription-schedule', $candidates, 6)),
	[2, 5, 1]
);
check(
	'bm_tool_related_posts: score prioritizes score then schedule and respects limit',
	$idsOf(bm_tool_related_posts('housing-subscription-score', $candidates, 2)),
	[1, 2]
);
check(
	'bm_tool_related_posts: loan selects only loan posts',
	$idsOf(bm_tool_related_posts('loan-calculator', $candidates, 6)),
	[3, 7]
);
check(
	'bm_tool_related_posts: non-tool page returns empty',
	$idsOf(bm_tool_related_posts('about', $candidates, 6)),
	[]
);
