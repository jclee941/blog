<?php
/**
 * Plugin Name: Blog visitor statistics (managed in deploy/k3s, read-only mount)
 * Description: GA4 visitor and Search Console search figures read through Site Kit, served to administrators as GET /wp-json/blog/v1/visitors?days=N; the visitor part also feeds the nightly Telegram report (scripts/visitors.php).
 */

// Site Kit's own REST routes run the Google API calls with the connected Google account, so no
// Google credential lives here. The caller must already be an administrator.
function blog_sitekit_data(string $module, string $datapoint, array $query): array|WP_Error {
	$request = new WP_REST_Request('GET', "/google-site-kit/v1/modules/$module/data/$datapoint");
	$request->set_query_params($query);
	$response = rest_do_request($request);
	// Site Kit returns the Google client's response object; a JSON round trip gives plain arrays.
	$data = json_decode((string) wp_json_encode($response->get_data()), true);
	if ($response->is_error() || !is_array($data)) {
		return new WP_Error('blog_sitekit_report_failed', "$module report failed", ['status' => 502, 'upstream' => $response->get_status()]);
	}
	return $data;
}

function blog_ga4_rows(array $query): array|WP_Error {
	$data = blog_sitekit_data('analytics-4', 'report', $query);
	return is_wp_error($data) ? $data : ($data['rows'] ?? []);
}

/**
 * Google Search results between two days (Y-m-d, inclusive): totals, one entry per day with
 * impressions, and the ten queries with the most impressions. Search Console reports two to
 * three days late, so the newest days are usually empty.
 */
function blog_search_stats(string $from, string $to): array|WP_Error {
	$range = ['startDate' => $from, 'endDate' => $to];
	$numbers = static fn (array $row): array => [
		'clicks' => (int) ($row['clicks'] ?? 0),
		'impressions' => (int) ($row['impressions'] ?? 0),
		'ctr' => round((float) ($row['ctr'] ?? 0), 4),
		'position' => round((float) ($row['position'] ?? 0), 1),
	];
	$daily = blog_sitekit_data('search-console', 'searchanalytics', $range + ['dimensions' => 'date']);
	$queries = blog_sitekit_data('search-console', 'searchanalytics', $range + ['dimensions' => 'query', 'limit' => 10]);
	foreach ([$daily, $queries] as $rows) {
		if (is_wp_error($rows)) {
			return $rows;
		}
	}
	$clicks = array_sum(array_column($daily, 'clicks'));
	$impressions = array_sum(array_column($daily, 'impressions'));
	$weighted = array_sum(array_map(static fn (array $row): float => (float) ($row['position'] ?? 0) * (float) ($row['impressions'] ?? 0), $daily));
	usort($queries, static fn (array $a, array $b): int => ($b['impressions'] ?? 0) <=> ($a['impressions'] ?? 0));
	return [
		'totals' => [
			'clicks' => (int) $clicks,
			'impressions' => (int) $impressions,
			'ctr' => $impressions ? round($clicks / $impressions, 4) : 0,
			'position' => $impressions ? round($weighted / $impressions, 1) : null,
		],
		'days' => array_values(array_map(
			static fn (array $row): array => ['date' => (string) $row['keys'][0]] + $numbers($row),
			array_filter($daily, static fn (array $row): bool => ($row['impressions'] ?? 0) > 0),
		)),
		'queries' => array_map(static fn (array $row): array => ['query' => (string) $row['keys'][0]] + $numbers($row), $queries),
	];
}

/**
 * Visitors between two Korean calendar days (Y-m-d, inclusive): unique totals, one entry per day
 * (days GA4 leaves out count as zero), sessions by channel and the five most viewed pages.
 */
function blog_visitor_stats(string $from, string $to): array|WP_Error {
	$range = ['startDate' => $from, 'endDate' => $to];
	$metrics = [['name' => 'totalUsers'], ['name' => 'sessions'], ['name' => 'screenPageViews']];
	$numbers = static fn (array $row): array => array_combine(['users', 'sessions', 'views'], array_map('intval', array_column($row['metricValues'], 'value')));

	$total = blog_ga4_rows($range + ['metrics' => $metrics]);
	$daily = blog_ga4_rows($range + ['metrics' => $metrics, 'dimensions' => [['name' => 'date']]]);
	$channels = blog_ga4_rows($range + ['metrics' => [['name' => 'sessions']], 'dimensions' => [['name' => 'sessionDefaultChannelGroup']]]);
	$pages = blog_ga4_rows($range + [
		'metrics' => [['name' => 'screenPageViews']],
		'dimensions' => [['name' => 'pageTitle']],
		'orderby' => [['metric' => ['metricName' => 'screenPageViews'], 'desc' => true]],
		'limit' => 5,
	]);
	foreach ([$total, $daily, $channels, $pages] as $rows) {
		if (is_wp_error($rows)) {
			return $rows;
		}
	}

	$zone = new DateTimeZone('Asia/Seoul');
	$days = [];
	for ($day = new DateTimeImmutable($from, $zone); $day->format('Y-m-d') <= $to; $day = $day->modify('+1 day')) {
		$days[$day->format('Ymd')] = ['date' => $day->format('Y-m-d'), 'users' => 0, 'sessions' => 0, 'views' => 0];
	}
	foreach ($daily as $row) {
		$key = (string) $row['dimensionValues'][0]['value'];
		if (isset($days[$key])) {
			$days[$key] = ['date' => $days[$key]['date']] + $numbers($row);
		}
	}
	return [
		'from' => $from,
		'to' => $to,
		'totals' => $total ? $numbers($total[0]) : ['users' => 0, 'sessions' => 0, 'views' => 0],
		'days' => array_values($days),
		'channels' => array_map(static fn (array $row): array => [
			'channel' => (string) $row['dimensionValues'][0]['value'],
			'sessions' => (int) $row['metricValues'][0]['value'],
		], $channels),
		'pages' => array_map(static fn (array $row): array => [
			'title' => (string) $row['dimensionValues'][0]['value'],
			'views' => (int) $row['metricValues'][0]['value'],
		], $pages),
	];
}

// Visitor figures are business data: administrators only (an application password works, the
// publisher account used by the worker does not). days=1 is today so far.
add_action('rest_api_init', function () {
	register_rest_route('blog/v1', '/visitors', [
		'methods' => 'GET',
		'permission_callback' => static fn (): bool => current_user_can('manage_options'),
		'args' => [
			'days' => ['type' => 'integer', 'default' => 7, 'minimum' => 1, 'maximum' => 90],
		],
		'callback' => static function (WP_REST_Request $request) {
			$zone = new DateTimeZone('Asia/Seoul');
			$today = new DateTimeImmutable('now', $zone);
			$from = $today->modify(sprintf('-%d days', (int) $request['days'] - 1))->format('Y-m-d');
			$stats = blog_visitor_stats($from, $today->format('Y-m-d'));
			$search = blog_search_stats($from, $today->format('Y-m-d'));
			foreach ([$stats, $search] as $result) {
				if (is_wp_error($result)) {
					return $result;
				}
			}
			$response = rest_ensure_response($stats + ['search' => $search]);
			$response->header('Cache-Control', 'private, no-store');
			return $response;
		},
	]);
});
