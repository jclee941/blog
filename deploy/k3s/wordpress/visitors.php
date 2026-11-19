<?php
// Visitor report to the blog's Telegram topic (CronJob "visitors", deploy/k3s/jobs.yaml).
// Reads GA4 through blog_visitor_stats() (mu-plugin blog-analytics.php, Site Kit inside WordPress),
// so it needs no Google credential of its own. Site Kit checks capabilities while plugins load, so
// the admin user is set on plugins_loaded before wp-load.php runs. Telegram settings come from Secret "blog-telegram" mounted as files; the
// token is never printed. Any failure exits non-zero.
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

$zone = new DateTimeZone('Asia/Seoul');
$today = (new DateTimeImmutable('now', $zone))->format('Y-m-d');
$yesterday = (new DateTimeImmutable('yesterday', $zone))->format('Y-m-d');
$stats = blog_visitor_stats($today, $today);
$before = blog_visitor_stats($yesterday, $yesterday);
foreach ([$stats, $before] as $result) {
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
	"오늘의 온도 방문자 ($today, KST " . (new DateTimeImmutable('now', $zone))->format('H:i') . ')',
	"방문자 {$users}명 (어제 {$usersBefore}명) · 세션 {$sessions} · 페이지뷰 {$views}",
	'유입: ' . ($channels ? implode(', ', $channels) : '없음'),
];
if ($pages) {
	$lines[] = '많이 본 글:';
	array_push($lines, ...$pages);
}
$lines[] = 'GA4 집계는 몇 시간 늦을 수 있습니다.';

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
