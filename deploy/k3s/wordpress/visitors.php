<?php
// Visitor report to the blog's Slack channel (CronJob "blog-visitors", deploy/k3s/jobs.yaml).
// Reads GA4 through blog_visitor_stats() (mu-plugin blog-analytics.php, Site Kit inside WordPress),
// so it needs no Google credential of its own. Site Kit checks capabilities while plugins load, so
// the admin user is set on plugins_loaded before wp-load.php runs. Slack settings come from Secret "blog-slack" mounted as files; the
// token is never printed. A GA4 visitor failure exits non-zero so the job retries.
// Search figures include fixed URL inspection checkpoints and search and tool-click metrics.
// Inspect at most ten URLs per run; fixed checkpoints take priority over the rotating sample.
declare(strict_types=1);

$secrets = '/run/secrets/blog-slack';
$read = static function (string $key) use ($secrets): string {
	$value = @file_get_contents("$secrets/$key");
	if ($value === false || trim($value) === '') {
		fwrite(STDERR, "visitors: missing $key\n");
		exit(2);
	}
	return trim($value);
};
$token = $read('SLACK_BOT_TOKEN');
$channel = $read('SLACK_CHANNEL_ID');
// A thread timestamp is optional: without SLACK_THREAD_TS the report posts directly to the channel.
$thread = trim((string) @file_get_contents("$secrets/SLACK_THREAD_TS"));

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
$split = $gaError ? null : blog_visitor_session_split($yesterday, $yesterday);
// Keep external titles and queries on a single line. Shorten labels only if the whole report
// needs it, leaving dates, counts and coverage qualifiers intact in the same Slack message.
$labels = [];
$label = static function (string $value) use (&$labels): string {
	$key = "\x1f" . count($labels) . "\x1f";
	$labels[$key] = trim((string) preg_replace('/[\s\p{Cc}]+/u', ' ', $value));
	return $key;
};
$lines = [(string) get_bloginfo('name') . ' · 방문 보고서', "어제 $yesterday (한국시간)"];
if ($gaError) {
	$lines[] = 'GA4 방문자 통계 확인 실패';
	fwrite(STDERR, "visitors: GA4 visitor report unavailable\n");
} else {
	$channels = array_map(static fn (array $c): string => $label($c['channel']) . ' ' . number_format($c['sessions']), $stats['channels']);
	$pages = array_map(static fn (array $p): string => '• ' . number_format($p['views']) . '회  ' . $label($p['title']), $stats['pages']);
	['users' => $users, 'sessions' => $sessions, 'views' => $views] = $stats['totals'];
	$usersBefore = $before['totals']['users'];
	$delta = $users - $usersBefore;
	$change = $delta === 0 ? '변동 없음' : number_format(abs($delta)) . '명 ' . ($delta > 0 ? '증가' : '감소');
	$lines[] = '방문자 ' . number_format($users) . "명 · 그제 " . number_format($usersBefore) . "명 대비 $change";
	$lines[] = '세션 ' . number_format($sessions) . '회 · 페이지뷰 ' . number_format($views) . '회';
	if ($split['status'] === 'ok') {
		$lines[] = '세션 분류 · 실방문 추정 ' . number_format($split['human']) . '회 · 봇 추정 ' . number_format($split['bot']) . '회 · 기타 ' . number_format($split['other']) . '회';
	} elseif ($split['status'] === 'truncated') {
		$lines[] = '세션 분류 · 확인 불가 (표본 한도 초과)';
		fwrite(STDERR, 'visitors: session split truncated (' . $split['rowCount'] . " rows)\n");
	} else {
		$lines[] = '세션 분류 · 확인 실패';
		fwrite(STDERR, "visitors: session split unavailable\n");
	}
	$lines[] = "오늘 $today " . $now->format('H:i') . " KST까지 방문자 " . number_format($sofar['totals']['users']) . '명 (잠정)';
	$lines[] = '';
	$lines[] = '유입 세션 · ' . ($channels ? implode(', ', $channels) : '없음');
	if ($pages) {
		$lines[] = '많이 본 글 (조회수)';
		array_push($lines, ...$pages);
	}
}
$lines[] = '';
$lines[] = '구글 검색 · 확정 7일';
$settled = blog_search_final_day($now);
if (!is_wp_error($settled)) {
	$weekFrom = $settled->modify('-6 days')->format('Y-m-d');
	$to = $settled->format('Y-m-d');
}
$search = is_wp_error($settled) ? $settled : blog_search_stats($weekFrom, $to);
if (is_wp_error($search)) {
	fwrite(STDERR, 'visitors: search report failed (' . ($search->get_error_data()['upstream'] ?? '-') . ")\n");
	$lines[] = is_wp_error($settled) ? '확정 기준일 확인 불가' : "$weekFrom~$to (미국 태평양시간) · 확인 실패";
} else {
	$lines[] = "$weekFrom~$to (미국 태평양시간)";
	$lines[] = '노출 ' . number_format($search['totals']['impressions']) . '회 · 클릭 ' . number_format($search['totals']['clicks']) . '회';
	if ($search['queries']) {
		$top = array_map(static fn (array $row): string => $label($row['query']) . ' ' . number_format($row['impressions']) . '회', array_slice($search['queries'], 0, 3));
		$scope = $search['queryLimit'] ? '조회한 1,000개 중 노출순' : '노출순';
		$lines[] = "공개 검색어 ($scope): " . implode(', ', $top);
	} elseif ($search['totals']['impressions'] > 0) {
		$lines[] = '공개 검색어 없음';
	}
}
$lines[] = '';
$lines[] = '구글 색인';
foreach ($cohort['entryPoints'] as $entry) {
	$result = $entry['result'];
	$crawled = isset($result['lastCrawlTime']) ? strtotime($result['lastCrawlTime']) : false;
	$last = $crawled === false ? '' : ' · 최근 수집 ' . wp_date('m-d', $crawled, $zone);
	$lines[] = '• ' . $entry['label'] . ' · ' . $label($result['coverage'] ?? '검사 실패') . $last;
}
$index = blog_index_stats(BLOG_INSPECTION_LIMIT - $cohort['attempted'], array_keys($cohort['observations']));
if (is_wp_error($index)) {
	fwrite(STDERR, 'visitors: index report failed (' . ($index->get_error_data()['upstream'] ?? '-') . ")\n");
	$lines[] = '최근 글 표본 · 확인 실패';
} elseif ($index['checked'] > 0) {
	// Why the others are missing, in Google's own words ("발견됨 - 현재 색인이 생성되지 않음 7").
	$missing = array_map(static fn (string $state, int $count): string => $label($state) . " {$count}편", array_keys($index['states']), $index['states']);
	$lines[] = "최근 글 표본 · 확인 {$index['checked']}편 중 색인 {$index['indexed']}편";
	if ($missing) {
		$lines[] = '미색인 상태 · ' . implode(', ', $missing);
	}
} else {
	$lines[] = '최근 글 표본 · 확인한 글 없음';
}
if ($cohort['observations']) {
	$lines[] = "고정 URL 색인 (미확인 {$cohort['pending']}건)";
	foreach ($cohort['observations'] as $entry) {
		$values = [];
		foreach ($entry['checks'] as $day => $result) {
			$values[] = "D+$day " . $label($result['coverage']) . ' (' . substr($result['date'], 5) . ')';
		}
		$lines[] = '• ' . $label($entry['label']) . ' · ' . implode(' · ', $values ?: ['확인 대기']);
	}
}
$sitemaps = function_exists('blog_gsc_sitemaps_status') ? blog_gsc_sitemaps_status() : null;
$requeued = is_array($sitemaps) ? blog_discovery_reconcile($sitemaps) : [];
$sitemapSubmitState = function_exists('blog_gsc_sitemap_submit_state') ? blog_gsc_sitemap_submit_state() : [];
if (is_wp_error($sitemaps)) {
	fwrite(STDERR, 'visitors: sitemaps report failed (' . ($sitemaps->get_error_data()['upstream'] ?? '-') . ")\n");
	$lines[] = '사이트맵 · 확인 실패';
} elseif (is_array($sitemaps)) {
	$fmtDate = static function (?string $iso) use ($zone): string {
		if (!is_string($iso) || $iso === '') {
			return '없음';
		}
		try {
			return (new DateTimeImmutable($iso))->setTimezone($zone)->format('m-d');
		} catch (Throwable) {
			return '없음';
		}
	};
	$parts = [];
	foreach (['/wp-sitemap.xml' => 'wp-sitemap'] as $smPath => $smLabel) {
		$sm = $sitemaps[$smPath] ?? null;
		if (!is_array($sm)) {
			$parts[] = "$smLabel 미등록";
			continue;
		}
		$dl = $sm['lastDownloaded'] ? $fmtDate($sm['lastDownloaded']) : '미수집';
		$warn = $sm['warnings'] > 0 ? " 경고 {$sm['warnings']}" : '';
		$count = $sm['submitted'] === null ? '' : ' / URL ' . number_format($sm['submitted']) . '개';
		$parts[] = "$smLabel 제출 " . $fmtDate($sm['lastSubmitted']) . " / 다운로드 $dl$count / 오류 {$sm['errors']}$warn";
	}
	$lines[] = '사이트맵 · ' . implode(' · ', $parts);
}
foreach ($requeued as $path => $reason) {
	$lines[] = '사이트맵 재제출 예약 · ' . $path . ($reason === 'unregistered' ? ' (미등록)' : ' (변경분 미제출)');
}
foreach ($sitemapSubmitState as $smPath => $smState) {
	if (!in_array((string) $smPath, BLOG_GSC_SITEMAP_PATHS, true) || !is_array($smState)) {
		continue;
	}
	$err = is_string($smState['error'] ?? null) ? trim($smState['error']) : '';
	if ($err !== '' && (int) ($smState['lastAttempt'] ?? 0) >= (int) ($smState['lastSuccess'] ?? 0)) {
		$lines[] = '사이트맵 자동 제출 오류 · ' . $label((string) $smPath) . ' (' . $label($err) . ')';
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
foreach ($windows as $period => $window) {
	$lines[] = '';
	$lines[] = "$period · {$window['from']}~{$window['to']} (검색은 미국 태평양시간)";
	$pages = $window['pages'] === null ? '확인 실패' : number_format($window['pages']) . ($window['pageLimit'] ? '개 이상' : '개');
	$lines[] = "구글 노출 URL $pages";
	$minimum = $window['queryLimit'] ? ' 이상' : '';
	if ($window['housingQueries'] === null) {
		$lines[] = '공개 주거 검색어 · 확인 실패';
	} else {
		$lines[] = "공개 주거 검색어 {$window['housingQueries']}개$minimum · URL별 노출 합 " . number_format($window['housingImpressions']) . "회$minimum";
		$lines[] = "해당 URL {$window['housingPages']}개$minimum · 이 중 청약·분양 {$window['subscriptionPages']}개$minimum" . ($window['queryLimit'] ? ' (조회 한도 1,000행)' : '');
	}
	if ($window['examples']) {
		$lines[] = '검색어별 URL 노출 합 · ' . implode(', ', array_map(static fn ($query, $count): string => $label((string) $query) . ' ' . number_format($count) . "회$minimum", array_keys($window['examples']), $window['examples']));
	}
	$counts = $window['events'];
	if ($window['eventsDays'] === 0) {
		$lines[] = 'GA4 기사→도구 클릭 · 측정 시작 전 (시작일 ' . BLOG_TOOL_CLICK_START . ' KST)';
	} else {
		$lines[] = "GA4 기사→도구 클릭 · {$window['eventsFrom']}~{$window['to']} KST · 관측 {$window['eventsDays']}일" .
			($window['eventsFrom'] === BLOG_TOOL_CLICK_START ? ' (첫날은 배포 이후)' : '');
		$lines[] = $counts === null ? '관측 데이터 확인 불가' :
			"청약 일정 {$counts['article_tool_schedule_click']}회 · 청약 가점 {$counts['article_tool_score_click']}회 · 대출 {$counts['article_tool_loan_click']}회";
	}
}

$summary = [
	'status' => $gaError ? 'partial' : 'succeeded', 'searchFinalThrough' => $to ?? null,
	'searchWeek' => is_wp_error($search) ? null : $search['totals'],
	'visibility' => $windows, 'indexCohort' => $cohort, 'indexSample' => is_wp_error($index) ? null : $index,
	'sitemaps' => is_array($sitemaps) ? $sitemaps : null, 'sitemapSubmitState' => $sitemapSubmitState,
	'sitemapRequeued' => $requeued,
] + ($gaError ? [] : $stats['totals'] + ['sessionSplit' => $split]);
if ($gaError) {
	// Preserve the job's GA4 retry and avoid sending duplicate partial reports to Slack.
	echo wp_json_encode($summary), "\n";
	exit(3);
}
$escapeSlack = static fn (string $value): string => str_replace(['&', '<', '>'], ['&amp;', '&lt;', '&gt;'], $value);
$template = implode("\n", $lines);
$text = $escapeSlack(strtr($template, $labels));
// Shorten only label text until the escaped payload fits comfortably inside Slack's 4,000-char limit.
for ($width = 100; mb_strlen($text, 'UTF-8') > 3900 && $width >= 1; $width = intdiv($width, 2)) {
	$text = $escapeSlack(strtr($template, array_map(static fn ($value): string => mb_strimwidth($value, 0, $width, '…', 'UTF-8'), $labels)));
}
$payload = wp_json_encode([
	'channel' => $channel,
	'text' => $text,
	'mrkdwn' => false,
	'unfurl_links' => false,
	'unfurl_media' => false,
] + ($thread !== '' ? ['thread_ts' => $thread] : []));
if (!is_string($payload)) {
	fwrite(STDERR, "visitors: Slack payload encoding failed\n");
	exit(4);
}
$response = wp_remote_post('https://slack.com/api/chat.postMessage', [
	'timeout' => 20,
	'redirection' => 0,
	'headers' => [
		'Authorization' => "Bearer $token",
		'Content-Type' => 'application/json; charset=utf-8',
	],
	'body' => $payload,
]);
$status = is_wp_error($response) ? 0 : (int) wp_remote_retrieve_response_code($response);
$body = is_wp_error($response) ? null : json_decode((string) wp_remote_retrieve_body($response), true);
if ($status < 200 || $status >= 300 || !is_array($body) || ($body['ok'] ?? false) !== true) {
	$error = is_array($body) && is_string($body['error'] ?? null) && preg_match('/^[a-z0-9_]{1,64}$/', $body['error']) === 1
		? $body['error']
		: null;
	$reason = is_wp_error($response)
		? $response->get_error_code()
		: ($error ?? ($status > 0 ? "http-$status" : 'invalid-response'));
	fwrite(STDERR, "visitors: Slack send failed: $reason\n");
	exit(4);
}
if (isset($fixed) && $fixed['received']) {
	update_option('blog_visibility_first_28_days', $fixed, false);
}
echo wp_json_encode($summary), "\n";
