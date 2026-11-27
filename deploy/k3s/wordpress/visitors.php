<?php
// Visitor report to the blog's Telegram topic (CronJob "blog-visitors", deploy/k3s/jobs.yaml).
// Reads GA4 through blog_visitor_stats() (mu-plugin blog-analytics.php, Site Kit inside WordPress),
// so it needs no Google credential of its own. Site Kit checks capabilities while plugins load, so
// the admin user is set on plugins_loaded before wp-load.php runs. Telegram settings come from Secret "blog-telegram" mounted as files; the
// token is never printed. A GA4 failure exits non-zero.
// Two lines say how the blog does in Google Search: impressions, clicks and top queries of the last
// 7 days (blog_search_stats) and the index status of the newest posts (blog_index_stats, 10 to 15 s
// per inspected post). They are a bonus: when one fails the reason goes to STDERR, the message says
// "확인 실패" and the visitor figures are still sent.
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
$stats = blog_visitor_stats($yesterday, $yesterday);
$before = blog_visitor_stats($dayBefore, $dayBefore);
$sofar = blog_visitor_stats($today, $today);
foreach ([$stats, $before, $sofar] as $result) {
	if (is_wp_error($result)) {
		fwrite(STDERR, 'visitors: GA4 report failed (' . ($result->get_error_data()['upstream'] ?? '-') . ")\n");
		exit(3);
	}
}
$channels = array_map(static fn (array $c): string => $c['channel'] . ' ' . $c['sessions'], $stats['channels']);
$pages = array_map(static fn (array $p): string => '- ' . $p['title'] . ' (' . $p['views'] . ')', $stats['pages']);

['users' => $users, 'sessions' => $sessions, 'views' => $views] = $stats['totals'];
$usersBefore = $before['totals']['users'];
$lines = [
	"오늘의 온도 방문자 (어제 $yesterday 확정)",
	"방문자 {$users}명 (그제 {$usersBefore}명) · 세션 {$sessions} · 페이지뷰 {$views}",
	'유입: ' . ($channels ? implode(', ', $channels) : '없음'),
];
if ($pages) {
	$lines[] = '많이 본 글:';
	array_push($lines, ...$pages);
}
// Search Console reports two to three days late, so the newest days of this window are usually empty.
$search = blog_search_stats($now->modify('-6 days')->format('Y-m-d'), $today);
if (is_wp_error($search)) {
	fwrite(STDERR, 'visitors: search report failed (' . ($search->get_error_data()['upstream'] ?? '-') . ")\n");
	$lines[] = '구글 검색: 확인 실패';
} else {
	$lines[] = "구글 검색 (최근 7일): 노출 {$search['totals']['impressions']}회 · 클릭 {$search['totals']['clicks']}회";
	if ($search['queries']) {
		$lines[] = '검색어: ' . implode(', ', array_column(array_slice($search['queries'], 0, 3), 'query'));
	}
}
$index = blog_index_stats();
if (is_wp_error($index)) {
	fwrite(STDERR, 'visitors: index report failed (' . ($index->get_error_data()['upstream'] ?? '-') . ")\n");
	$lines[] = '구글 색인: 확인 실패';
} elseif ($index['checked'] > 0) {
	// Why the others are missing, in Google's own words ("발견됨 - 현재 색인이 생성되지 않음 7").
	$missing = array_map(static fn (string $state, int $count): string => "$state $count", array_keys($index['states']), $index['states']);
	$lines[] = "구글 색인: 최근 글 {$index['checked']}편 중 {$index['indexed']}편" . ($missing ? ' (' . implode(', ', $missing) . ')' : '');
}
$lines[] = "오늘($today) KST " . $now->format('H:i') . "까지 방문자 {$sofar['totals']['users']}명 (GA4 집계가 늦어 늘어날 수 있습니다)";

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
echo json_encode(['status' => 'succeeded', 'users' => $users, 'sessions' => $sessions, 'views' => $views]), "\n";
