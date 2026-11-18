<?php
// Visitor report to the blog's Telegram topic (CronJob "visitors", deploy/k3s/jobs.yaml).
// Reads GA4 through Site Kit's REST routes inside WordPress, so it needs no Google credential of its
// own. Site Kit checks capabilities while plugins load, so the admin user is set on plugins_loaded
// before wp-load.php runs. Telegram settings come from Secret "blog-telegram" mounted as files; the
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
$thread = $read('TELEGRAM_THREAD_ID');

$GLOBALS['wp_filter'] = ['plugins_loaded' => [0 => [[
	'function' => static function (): void {
		wp_set_current_user(1);
	},
	'accepted_args' => 0,
]]]];
require '/var/www/html/wp-load.php';

function blog_ga4(array $query): array {
	$request = new WP_REST_Request('GET', '/google-site-kit/v1/modules/analytics-4/data/report');
	$request->set_query_params($query);
	$response = rest_do_request($request);
	// Site Kit returns the Google client's response object; a JSON round trip gives plain arrays.
	$data = json_decode((string) wp_json_encode($response->get_data()), true);
	if ($response->is_error() || !is_array($data)) {
		fwrite(STDERR, 'visitors: GA4 report failed (' . $response->get_status() . ")\n");
		exit(3);
	}
	return $data['rows'] ?? [];
}

$zone = new DateTimeZone('Asia/Seoul');
$today = (new DateTimeImmutable('now', $zone))->format('Y-m-d');
$yesterday = (new DateTimeImmutable('yesterday', $zone))->format('Y-m-d');
$metrics = [['name' => 'totalUsers'], ['name' => 'sessions'], ['name' => 'screenPageViews']];

$totals = [$today => [0, 0, 0], $yesterday => [0, 0, 0]];
foreach (blog_ga4(['startDate' => $yesterday, 'endDate' => $today, 'metrics' => $metrics, 'dimensions' => [['name' => 'date']]]) as $row) {
	$day = DateTimeImmutable::createFromFormat('Ymd', (string) $row['dimensionValues'][0]['value'], $zone);
	if ($day) {
		$totals[$day->format('Y-m-d')] = array_map('intval', array_column($row['metricValues'], 'value'));
	}
}
$channels = [];
foreach (blog_ga4(['startDate' => $today, 'endDate' => $today, 'metrics' => [['name' => 'sessions']], 'dimensions' => [['name' => 'sessionDefaultChannelGroup']]]) as $row) {
	$channels[] = $row['dimensionValues'][0]['value'] . ' ' . $row['metricValues'][0]['value'];
}
$pages = [];
foreach (blog_ga4(['startDate' => $today, 'endDate' => $today, 'metrics' => [['name' => 'screenPageViews']], 'dimensions' => [['name' => 'pageTitle']], 'orderby' => [['metric' => ['metricName' => 'screenPageViews'], 'desc' => true]], 'limit' => 5]) as $row) {
	$pages[] = '- ' . $row['dimensionValues'][0]['value'] . ' (' . $row['metricValues'][0]['value'] . ')';
}

[$users, $sessions, $views] = $totals[$today];
[$usersBefore] = $totals[$yesterday];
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
		'message_thread_id' => $thread,
		'text' => implode("\n", $lines),
		'disable_web_page_preview' => 'true',
	],
]);
$body = is_wp_error($response) ? null : json_decode((string) wp_remote_retrieve_body($response), true);
if (!is_array($body) || ($body['ok'] ?? false) !== true) {
	$reason = is_wp_error($response) ? $response->get_error_code() : (string) ($body['description'] ?? wp_remote_retrieve_response_code($response));
	fwrite(STDERR, "visitors: Telegram send failed: $reason\n");
	exit(4);
}
echo json_encode(['status' => 'succeeded', 'users' => $users, 'sessions' => $sessions, 'views' => $views]), "\n";
