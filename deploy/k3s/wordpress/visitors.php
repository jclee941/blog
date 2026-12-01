<?php
// Visitor report to the blog's Telegram topic (CronJob "blog-visitors", deploy/k3s/jobs.yaml).
// Reads GA4 through blog_visitor_stats() (mu-plugin blog-analytics.php, Site Kit inside WordPress),
// so it needs no Google credential of its own. Site Kit checks capabilities while plugins load, so
// the admin user is set on plugins_loaded before wp-load.php runs. Telegram settings come from Secret "blog-telegram" mounted as files; the
// token is never printed. A GA4 visitor failure exits non-zero so the job retries.
// Search figures include fixed URL inspection checkpoints and search and tool-click metrics.
// Inspect at most ten URLs per run; fixed checkpoints take priority over the rotating sample.
declare(strict_types=1);

$secrets = '/run/secrets/blog-telegram';
$read = static function (string $key) use ($secrets): string {
	$value = @file_get_contents("$secrets/$key");
	if ($value === false || trim($value) === '') {
		fwrite(STDERR, "visitors: missing $key\n");
		exit(2);
	}
	return trim($value);
};
$token = $read('TELEGRAM_BOT_TOKEN');
$chat = $read('TELEGRAM_CHAT_ID');
// A forum topic is optional: without TELEGRAM_THREAD_ID the report goes to the chat itself (a direct
// chat with the bot, or a group without topics).
$thread = trim((string) @file_get_contents("$secrets/TELEGRAM_THREAD_ID"));

$GLOBALS['wp_filter'] = ['plugins_loaded' => [0 => [[
	'function' => static function (): void {
		wp_set_current_user(1);
	},
	'accepted_args' => 0,
]]]];
require '/var/www/html/wp-load.php';

// GA4 processes hits hours late, so the report leads with yesterday's settled day (compared with the
// day before) and adds today's figure so far as a preview.
$zone = new DateTimeZone('Asia/Seoul');
$now = new DateTimeImmutable('now', $zone);
$today = $now->format('Y-m-d');
$yesterday = $now->modify('-1 day')->format('Y-m-d');
$dayBefore = $now->modify('-2 days')->format('Y-m-d');
$cohort = blog_visibility_cohort($now);
$stats = blog_visitor_stats($yesterday, $yesterday);
$before = blog_visitor_stats($dayBefore, $dayBefore);
$sofar = blog_visitor_stats($today, $today);
$gaError = is_wp_error($stats) || is_wp_error($before) || is_wp_error($sofar);
$lines = ["오늘의 온도 방문자 (어제 $yesterday)"];
if ($gaError) {
	$lines[] = 'GA4 방문자 통계 확인 실패';
	fwrite(STDERR, "visitors: GA4 visitor report unavailable\n");
} else {
	$channels = array_map(static fn (array $c): string => $c['channel'] . ' ' . $c['sessions'], $stats['channels']);
	$pages = array_map(static fn (array $p): string => '- ' . $p['title'] . ' (' . $p['views'] . ')', $stats['pages']);
	['users' => $users, 'sessions' => $sessions, 'views' => $views] = $stats['totals'];
	$usersBefore = $before['totals']['users'];
	$lines[] = "방문자 {$users}명 (그제 {$usersBefore}명) · 세션 {$sessions} · 페이지뷰 {$views}";
	$lines[] = '유입: ' . ($channels ? implode(', ', $channels) : '없음');
	if ($pages) {
		$lines[] = '많이 본 글:';
		array_push($lines, ...$pages);
	}
}
$settled = blog_search_final_day($now);
if (!is_wp_error($settled)) {
	$weekFrom = $settled->modify('-6 days')->format('Y-m-d');
	$to = $settled->format('Y-m-d');
}
$search = is_wp_error($settled) ? $settled : blog_search_stats($weekFrom, $to);
if (is_wp_error($search)) {
	fwrite(STDERR, 'visitors: search report failed (' . ($search->get_error_data()['upstream'] ?? '-') . ")\n");
	$lines[] = is_wp_error($settled) ? '구글 검색: 확정 기준일 확인 불가' : '구글 검색: 확인 실패';
} else {
	$lines[] = "구글 검색 확정 7일 ($weekFrom~$to, 미국 태평양시간): 노출 {$search['totals']['impressions']}회 · 클릭 {$search['totals']['clicks']}회";
	if ($search['queries']) {
		$top = array_map(static fn (array $row): string => $row['query'] . ' ' . number_format($row['impressions']) . '회', array_slice($search['queries'], 0, 3));
		$scope = $search['queryLimit'] ? '조회한 1,000개 중 노출순' : '노출순';
		$lines[] = "공개 검색어 ($scope): " . implode(', ', $top);
	} elseif ($search['totals']['impressions'] > 0) {
		$lines[] = '공개 검색어 없음';
	}
}
$index = blog_index_stats(10 - $cohort['attempted']);
if (is_wp_error($index)) {
	fwrite(STDERR, 'visitors: index report failed (' . ($index->get_error_data()['upstream'] ?? '-') . ")\n");
	$lines[] = '구글 색인: 확인 실패';
} elseif ($index['checked'] > 0) {
	// Why the others are missing, in Google's own words ("발견됨 - 현재 색인이 생성되지 않음 7").
	$missing = array_map(static fn (string $state, int $count): string => "$state $count", array_keys($index['states']), $index['states']);
	$lines[] = "구글 색인: 최근 글 {$index['checked']}편 중 {$index['indexed']}편" . ($missing ? ' (' . implode(', ', $missing) . ')' : '');
}
if (!$gaError) {
	$lines[] = "오늘($today) KST " . $now->format('H:i') . "까지 방문자 {$sofar['totals']['users']}명 (잠정)";
}

if ($cohort['observations']) {
	$lines[] = "고정 URL 색인 (미확인 {$cohort['pending']}건)";
	foreach ($cohort['observations'] as $entry) {
		$values = [];
		foreach ($entry['checks'] as $day => $result) {
			$values[] = "D+$day " . $result['coverage'] . ' (' . substr($result['date'], 5) . ')';
		}
		$lines[] = $entry['label'] . ': ' . implode(' · ', $values ?: ['확인 대기']);
	}
}

// Wait until the last date is final before saving the pilot's first complete window.
$windows = [];
if (!is_wp_error($settled)) {
	$from = $settled->modify('-27 days')->format('Y-m-d');
	$rolling = blog_visibility_window($from, $to);
	$windows = ['확정 28일' => $rolling];
	$start = new DateTimeImmutable($cohort['start'], $zone);
	$postFrom = $start->modify('+1 day')->format('Y-m-d');
	$postTo = $start->modify('+28 days')->format('Y-m-d');
	if ($postTo <= $to && !get_option('blog_visibility_first_28_days')) {
		$fixed = $postTo === $to ? $rolling : blog_visibility_window($postFrom, $postTo);
		if ($postTo === $to) {
			$windows = ['배포 후 첫 28일' => $fixed];
		} else {
			$windows['배포 후 첫 28일'] = $fixed;
		}
	}
}
foreach ($windows as $label => $window) {
	$pages = $window['pages'] === null ? '확인 실패' : $window['pages'] . ($window['pageLimit'] ? '개 이상' : '개');
	$minimum = $window['queryLimit'] ? ' 이상' : '';
	$housing = $window['housingQueries'] === null ? '확인 실패' : "{$window['housingQueries']}개$minimum · 해당 URL {$window['housingPages']}개$minimum (청약·분양 {$window['subscriptionPages']}개$minimum) · URL별 노출 합 {$window['housingImpressions']}회$minimum";
	$lines[] = "$label ({$window['from']}~{$window['to']}) 구글 노출 URL $pages · 공개된 주거 검색어 $housing" . ($window['queryLimit'] ? ' (조회 한도 1,000행)' : '');
	if ($window['examples']) {
		$lines[] = '주거 검색어별 URL 노출 합: ' . implode(', ', array_map(static fn ($query, $count): string => "$query {$count}회$minimum", array_keys($window['examples']), $window['examples']));
	}
	$counts = $window['events'];
	if ($window['eventsDays'] === 0) {
		$lines[] = 'GA4 기사→도구 클릭: 측정 시작 전 (시작일 ' . BLOG_TOOL_CLICK_START . ' KST)';
	} else {
		$range = "{$window['eventsFrom']}~{$window['to']} KST · 관측 {$window['eventsDays']}일";
		if ($window['eventsFrom'] === BLOG_TOOL_CLICK_START) {
			$range .= ' · 첫날은 배포 이후';
		}
		$lines[] = "GA4 기사→도구 클릭 ($range): " . ($counts === null ? '관측 데이터 확인 불가' :
			"청약 일정 {$counts['article_tool_schedule_click']} · 청약 가점 {$counts['article_tool_score_click']} · 대출 {$counts['article_tool_loan_click']}");
	}
}

$summary = ['status' => $gaError ? 'partial' : 'succeeded', 'searchFinalThrough' => $to ?? null, 'visibility' => $windows, 'indexCohort' => $cohort] + ($gaError ? [] : $stats['totals']);
if ($gaError) {
	// Preserve the job's GA4 retry and avoid sending duplicate partial reports to Telegram.
	echo wp_json_encode($summary), "\n";
	exit(3);
}
$response = wp_remote_post("https://api.telegram.org/bot$token/sendMessage", [
	'timeout' => 20,
	'body' => [
		'chat_id' => $chat,
		'text' => implode("\n", $lines),
		'disable_web_page_preview' => 'true',
	] + ($thread !== '' ? ['message_thread_id' => $thread] : []),
]);
$body = is_wp_error($response) ? null : json_decode((string) wp_remote_retrieve_body($response), true);
if (!is_array($body) || ($body['ok'] ?? false) !== true) {
	$reason = is_wp_error($response) ? $response->get_error_code() : (string) ($body['description'] ?? wp_remote_retrieve_response_code($response));
	fwrite(STDERR, "visitors: Telegram send failed: $reason\n");
	exit(4);
}
if (isset($fixed) && $fixed['received']) {
	update_option('blog_visibility_first_28_days', $fixed, false);
}
echo wp_json_encode($summary), "\n";
