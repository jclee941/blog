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
