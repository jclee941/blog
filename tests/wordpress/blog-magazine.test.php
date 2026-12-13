<?php
// bm_article_tool() (blog-magazine.php) offers one tool page from a story's headline and summary.
// "청약" alone also names IPO subscriptions and commercial, pet or land lots, so the apartment
// schedule needs a housing signal and never follows an IPO story.

$stories = [
	'청약 가점 계산 기준 안내' => 'housing-subscription-score',
	'당첨 가점 커트라인 공개' => 'housing-subscription-score',
	'산업단지 인근 아파트 500세대 일반분양' => 'housing-subscription-schedule',
	'호반써밋 에디션 위례 견본주택, 개관 3일간 6000여 명 방문' => 'housing-subscription-schedule',
	'디에이치 반포124 분양가 3.3㎡당 9768만원…분상제 최고' => 'housing-subscription-schedule',
	'디에이치 반포124, 12월 1801가구 일반분양' => 'housing-subscription-schedule',
	'신혼부부 아파트 특별공급 접수 시작' => 'housing-subscription-schedule',
	'사잇돌대출 카드·캐피탈사 확대, 연 3500억 원 추가 공급' => 'loan-calculator',
	'전세자금대출 금리 인하' => 'loan-calculator',
	'상가 일반분양 공고' => null,
	'유기견 분양가 논란' => null,
	'앤트로픽 상장 청약 7배 몰려, 공모가 78달러 넘길까' => null,
	'화성시, 송산그린시티 국가산단 9필지 우선 분양 추천 공모' => null,
	'폭설 피해 농가에 면세유 특별 공급' => null,
	// Each IPO wording on its own, in a headline that would otherwise get the apartment schedule.
	'공모주 열기에 아파트 청약 수요 주춤' => null,
	'리츠 공모 청약, 주택 임대 수익 기대' => null,
	'상장 청약 열기, 아파트 청약 수요 앞질러' => null,
	'IPO 흥행에 아파트 분양 시장 주목' => null,
	'청약 증거금 10조 몰려, 아파트 한 채 값' => null,
];
foreach ($stories as $subject => $slug) {
	$tool = bm_article_tool($subject);
	check("bm_article_tool: $subject", $tool[0] ?? null, $slug);
	if ($tool !== null) {
		check("bm_article_tool: $subject has an event and a label", count(array_filter($tool, static fn($part) => is_string($part) && $part !== '')), 3);
	}
}
