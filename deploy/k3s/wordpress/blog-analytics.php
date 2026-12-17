<?php
/**
 * Plugin Name: Blog visitor statistics (managed in deploy/k3s, read-only mount)
 * Description: GA4 visitor and Search Console search figures read through Site Kit, served to administrators as GET /wp-json/blog/v1/visitors?days=N; also provides Search Console Sitemaps API submission and status helpers and nightly reporting stats (scripts/visitors.php).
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
 * impressions, and up to ten disclosed queries ranked by impressions within the fetched rows.
 * Search Console reports two to three days late, so the newest days are usually empty.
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
	$queryLimit = 1000;
	$queries = blog_sitekit_data('search-console', 'searchanalytics', $range + ['dimensions' => 'query', 'limit' => $queryLimit]);
	foreach ([$daily, $queries] as $rows) {
		if (is_wp_error($rows)) {
			return $rows;
		}
	}
	$clicks = array_sum(array_column($daily, 'clicks'));
	$impressions = array_sum(array_column($daily, 'impressions'));
	$weighted = array_sum(array_map(static fn (array $row): float => (float) ($row['position'] ?? 0) * (float) ($row['impressions'] ?? 0), $daily));
	usort($queries, static fn (array $a, array $b): int =>
		(($b['impressions'] ?? 0) <=> ($a['impressions'] ?? 0))
		?: (($b['clicks'] ?? 0) <=> ($a['clicks'] ?? 0))
		?: strcmp($a['keys'][0], $b['keys'][0]));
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
		'queryLimit' => count($queries) >= $queryLimit,
		'queries' => array_map(static fn (array $row): array => ['query' => (string) $row['keys'][0]] + $numbers($row), array_slice($queries, 0, 10)),
	];
}

const BLOG_INSPECTION_LIMIT = 10;

/**
 * Google's index status of the $sample newest posts, asked one by one from the Search Console URL
 * Inspection API with Site Kit's own Google connection: ['checked' => inspections that returned a
 * result, 'indexed' => of those with verdict PASS, 'states' => Google's coverage state of the
 * posts that are not indexed => count, most frequent first]. Posts younger than two days and digest posts are skipped: Google rarely knows
 * a same-day post yet, and the digest is noindex on purpose, so both would only add noise. Every
 * inspection takes 10 to 15 seconds, so this belongs in the nightly job, never in the REST route.
 */
function blog_index_stats(int $sample = BLOG_INSPECTION_LIMIT, array $skipUrls = []): array|WP_Error {
	$empty = ['checked' => 0, 'indexed' => 0, 'states' => []];
	if ($sample <= 0) {
		return $empty;
	}
	$posts = get_posts([
		'post_type' => 'post',
		'post_status' => 'publish',
		'has_password' => false,
		'numberposts' => $sample + count($skipUrls),
		'orderby' => 'date',
		'order' => 'DESC',
		// A full 'Y-m-d H:i:s' value is compared as given, so the GMT column takes a GMT bound.
		'date_query' => [['column' => 'post_date_gmt', 'before' => gmdate('Y-m-d H:i:s', time() - 2 * DAY_IN_SECONDS), 'inclusive' => true]],
	] + blog_unindexed_exclusion());
	$urls = array_diff(array_map('get_permalink', $posts), $skipUrls);
	if (!$urls) {
		return $empty;
	}
	$checks = blog_inspect_urls(array_slice($urls, 0, $sample));
	if (is_wp_error($checks)) {
		return $checks;
	}
	$states = [];
	$indexed = 0;
	foreach ($checks as $result) {
		if ($result['verdict'] === 'PASS') {
			$indexed++;
		} else {
			$state = $result['coverage'];
			$states[$state] = ($states[$state] ?? 0) + 1;
		}
	}
	arsort($states);
	return ['checked' => count($checks), 'indexed' => $indexed, 'states' => $states];
}

const BLOG_GSC_SITEMAP_PATHS = ['/wp-sitemap.xml'];
const BLOG_GSC_SITEMAP_DELAY = 310;
const BLOG_GSC_SITEMAP_COOLDOWN = 600;
const BLOG_GSC_SITEMAP_RETRY_DELAY = 300;
const BLOG_GSC_SITEMAP_HOOK = 'blog_gsc_sitemap_submit_event';
const BLOG_GSC_SITEMAP_STATE_OPTION = 'blog_gsc_sitemap_state';

function blog_search_connection(): array {
	if (!defined('GOOGLESITEKIT_PLUGIN_MAIN_FILE')
		|| !class_exists('Google\\Site_Kit\\Context')
		|| !class_exists('Google\\Site_Kit\\Core\\Storage\\User_Options')
		|| !class_exists('Google\\Site_Kit\\Core\\Authentication\\Authentication')) {
		return [null, ''];
	}
	$context = new Google\Site_Kit\Context(GOOGLESITEKIT_PLUGIN_MAIN_FILE);
	$settings = get_option('googlesitekit_search-console_settings', []);
	$property = is_array($settings) ? (string) ($settings['propertyID'] ?? '') : '';
	$ownerId = is_array($settings) ? (int) ($settings['ownerID'] ?? 0) : 0;
	// Bind User_Options to the connected admin so WP-Cron (user 0) and REST publisher (user 2) reuse and persist refreshed OAuth tokens.
	$userOptions = $ownerId > 0 ? new Google\Site_Kit\Core\Storage\User_Options($context, $ownerId) : null;
	$client = (new Google\Site_Kit\Core\Authentication\Authentication($context, null, $userOptions))
		->get_oauth_client()
		->get_client();
	if (empty($client->getAccessToken())) {
		return [null, $property];
	}
	return [$client->authorize(), $property];
}

function blog_gsc_sitemap_submit_state(): array {
	$raw = get_option(BLOG_GSC_SITEMAP_STATE_OPTION, []);
	return is_array($raw) ? $raw : [];
}

function blog_gsc_submit_sitemap(string $path, bool $force = false): array|WP_Error {
	if (wp_parse_url(home_url(), PHP_URL_HOST) !== 'blog.jclee.me') {
		return new WP_Error('blog_gsc_sitemap_skipped', 'GSC sitemap submit skipped outside production host');
	}
	if (!in_array($path, BLOG_GSC_SITEMAP_PATHS, true)) {
		return new WP_Error('blog_gsc_sitemap_invalid', 'Invalid sitemap path');
	}
	$now = time();
	$state = blog_gsc_sitemap_submit_state();
	$entry = is_array($state[$path] ?? null) ? $state[$path] : [];
	$lastSuccess = (int) ($entry['lastSuccess'] ?? 0);
	if (!$force && $lastSuccess > 0 && ($now - $lastSuccess) < BLOG_GSC_SITEMAP_COOLDOWN) {
		$nextAt = $lastSuccess + BLOG_GSC_SITEMAP_COOLDOWN;
		if (!wp_next_scheduled(BLOG_GSC_SITEMAP_HOOK, [$path])) {
			wp_schedule_single_event($nextAt, BLOG_GSC_SITEMAP_HOOK, [$path], true);
		}
		return ['path' => $path, 'status' => 'deferred', 'nextAt' => $nextAt];
	}
	$code = 0;
	$errTag = '';
	// Snapshot before the PUT. A change made while the request is in flight still needs delivery.
	$manifest = blog_discovery_manifest();
	if ($manifest === null) {
		return new WP_Error('blog_gsc_sitemap_skipped', 'No public sitemap to submit');
	}
	try {
		[$http, $property] = blog_search_connection();
		if ($http === null || $property === '') {
			$errTag = 'not-connected';
		} else {
			$endpoint = 'https://searchconsole.googleapis.com/webmasters/v3/sites/'
				. rawurlencode($property) . '/sitemaps/' . rawurlencode(home_url($path));
			$response = $http->request('PUT', $endpoint, [
				'http_errors' => false,
				'timeout' => 15,
				'connect_timeout' => 5,
			]);
			$code = (int) $response->getStatusCode();
			if ($code < 200 || $code >= 300) {
				$errTag = "http-$code";
			}
		}
	} catch (Throwable $error) {
		$errTag = $error::class;
	}
	$attemptTime = time();
	$latestState = blog_gsc_sitemap_submit_state();
	$latestEntry = is_array($latestState[$path] ?? null) ? $latestState[$path] : [];
	$retries = (int) ($latestEntry['retries'] ?? 0);
	// Preserve a newer queue anchor if another request scheduled a follow-up event while PUT was in flight.
	$keepFirstQueued = wp_next_scheduled(BLOG_GSC_SITEMAP_HOOK, [$path]) !== false
		? (int) ($latestEntry['firstQueued'] ?? 0)
		: 0;
	if ($errTag === '') {
		$latestState[$path] = [
			'lastSuccess' => $attemptTime,
			'lastAttempt' => $attemptTime,
			'status' => $code,
			'error' => '',
			'retries' => 0,
			'firstQueued' => $keepFirstQueued,
			'manifest' => $manifest,
		];
		update_option(BLOG_GSC_SITEMAP_STATE_OPTION, $latestState, false);
		return ['path' => $path, 'status' => 'submitted', 'httpStatus' => $code];
	}
	$transient = $errTag !== 'not-connected' && ($code === 0 || $code === 429 || $code >= 500);
	$willRetry = !$force && $transient && $retries < 1;
	$latestState[$path] = [
		'lastSuccess' => (int) ($latestEntry['lastSuccess'] ?? 0),
		'manifest' => $latestEntry['manifest'] ?? null,
		'lastAttempt' => $attemptTime,
		'status' => $code,
		'error' => $errTag,
		'retries' => $willRetry ? $retries + 1 : max(1, $retries),
		'firstQueued' => $keepFirstQueued,
	];
	update_option(BLOG_GSC_SITEMAP_STATE_OPTION, $latestState, false);
	error_log(sprintf('blog: GSC sitemap submit %s failed: %s', $path, $errTag));
	if ($willRetry && !wp_next_scheduled(BLOG_GSC_SITEMAP_HOOK, [$path])) {
		wp_schedule_single_event($attemptTime + BLOG_GSC_SITEMAP_RETRY_DELAY, BLOG_GSC_SITEMAP_HOOK, [$path], true);
	}
	return new WP_Error('blog_gsc_sitemap_submit_failed', 'GSC sitemap submit failed', ['status' => 502, 'upstream' => $errTag]);
}

function blog_gsc_sitemap_queue(array $paths, string $context = ''): void {
	if (wp_parse_url(home_url(), PHP_URL_HOST) !== 'blog.jclee.me') {
		return;
	}
	$paths = array_values(array_intersect(BLOG_GSC_SITEMAP_PATHS, $paths));
	if (!$paths) {
		return;
	}
	$now = time();
	$state = blog_gsc_sitemap_submit_state();
	$changed = false;
	foreach ($paths as $path) {
		$entry = is_array($state[$path] ?? null) ? $state[$path] : [];
		$lastSuccess = (int) ($entry['lastSuccess'] ?? 0);
		// Wait past the 300s edge max-age so Googlebot does not download stale cached XML right after PUT.
		$runAt = max($now + BLOG_GSC_SITEMAP_DELAY, $lastSuccess + BLOG_GSC_SITEMAP_COOLDOWN);
		$existing = wp_next_scheduled(BLOG_GSC_SITEMAP_HOOK, [$path]);
		if ($existing !== false) {
			$firstQueued = (int) ($entry['firstQueued'] ?? 0) ?: $now;
			$maxRunAt = max($lastSuccess + BLOG_GSC_SITEMAP_COOLDOWN, $firstQueued + BLOG_GSC_SITEMAP_COOLDOWN);
			$targetAt = min($runAt, $maxRunAt);
			if ($targetAt <= (int) $existing || (($targetAt - (int) $existing) <= 30 && ((int) $existing - $now) >= 305)) {
				if ((int) ($entry['firstQueued'] ?? 0) !== $firstQueued || (int) ($entry['retries'] ?? 0) !== 0) {
					$state[$path] = array_merge($entry, ['retries' => 0, 'firstQueued' => $firstQueued]);
					$changed = true;
				}
				continue;
			}
			$unscheduled = wp_unschedule_event((int) $existing, BLOG_GSC_SITEMAP_HOOK, [$path], true);
			if (is_wp_error($unscheduled) || $unscheduled === false) {
				error_log(sprintf(
					'blog: failed to unschedule GSC sitemap submit %s%s: %s',
					$path,
					$context !== '' ? " ($context)" : '',
					is_wp_error($unscheduled) ? $unscheduled->get_error_code() : 'false'
				));
				continue;
			}
			$scheduled = wp_schedule_single_event($targetAt, BLOG_GSC_SITEMAP_HOOK, [$path], true);
			if (is_wp_error($scheduled) || $scheduled === false) {
				wp_schedule_single_event((int) $existing, BLOG_GSC_SITEMAP_HOOK, [$path]);
			}
		} else {
			$firstQueued = $now;
			$scheduled = wp_schedule_single_event($runAt, BLOG_GSC_SITEMAP_HOOK, [$path], true);
		}
		if (is_wp_error($scheduled) || $scheduled === false) {
			error_log(sprintf(
				'blog: failed to schedule GSC sitemap submit %s%s: %s',
				$path,
				$context !== '' ? " ($context)" : '',
				is_wp_error($scheduled) ? $scheduled->get_error_code() : 'false'
			));
			continue;
		}
		$updated = array_merge($entry, ['retries' => 0, 'firstQueued' => $firstQueued]);
		if ($updated !== $entry) {
			$state[$path] = $updated;
			$changed = true;
		}
	}
	if ($changed) {
		update_option(BLOG_GSC_SITEMAP_STATE_OPTION, $state, false);
	}
}

add_action(BLOG_GSC_SITEMAP_HOOK, static function (string $path): void {
	blog_gsc_submit_sitemap($path);
}, 10, 1);

function blog_gsc_sitemaps_status(): array|WP_Error {
	$upstream = 0;
	try {
		[$http, $property] = blog_search_connection();
		if ($http === null || $property === '') {
			return new WP_Error('blog_gsc_sitemaps_failed', 'sitemaps report failed', ['status' => 502, 'upstream' => 0]);
		}
		$url = 'https://searchconsole.googleapis.com/webmasters/v3/sites/' . rawurlencode($property) . '/sitemaps';
		$response = $http->request('GET', $url, [
			'http_errors' => false,
			'timeout' => 15,
			'connect_timeout' => 5,
		]);
		$upstream = (int) $response->getStatusCode();
		$body = $upstream === 200 ? (string) $response->getBody() : '';
		$data = json_decode($body, true);
		// An empty JSON object is a valid empty list. A malformed response must not
		// cause the nightly reconciliation to interpret a registered site as missing.
		if (!is_array($data) || !str_starts_with(ltrim($body), '{')
			|| ($data !== [] && (!is_array($data['sitemap'] ?? null) || !array_is_list($data['sitemap'])))) {
			return new WP_Error('blog_gsc_sitemaps_failed', 'sitemaps report failed', ['status' => 502, 'upstream' => $upstream]);
		}
		$entries = [];
		foreach ($data['sitemap'] ?? [] as $item) {
			if (!is_array($item) || !is_string($item['path'] ?? null) || $item['path'] === '') {
				return new WP_Error('blog_gsc_sitemaps_failed', 'sitemaps report failed', ['status' => 502, 'upstream' => $upstream]);
			}
			$itemPath = $item['path'];
			$path = (string) wp_parse_url($itemPath, PHP_URL_PATH);
			if ($path === '' || $itemPath !== home_url($path)) {
				continue;
			}
			$contents = is_array($item['contents'] ?? null) ? $item['contents'] : [];
			$selected = null;
			foreach ($contents as $content) {
				if (is_array($content) && ($content['type'] ?? '') === 'web') {
					$selected = $content;
					break;
				}
			}
			if ($selected === null && is_array($contents[0] ?? null)) {
				$selected = $contents[0];
			}
			// contents[].indexed is deprecated. Only URL Inspection provides our index verdicts.
			$entries[$path] = [
				'path' => (string) ($item['path'] ?? ''),
				'lastSubmitted' => is_string($item['lastSubmitted'] ?? null) ? $item['lastSubmitted'] : null,
				'lastDownloaded' => is_string($item['lastDownloaded'] ?? null) ? $item['lastDownloaded'] : null,
				'isPending' => (bool) ($item['isPending'] ?? false),
				'errors' => (int) ($item['errors'] ?? 0),
				'warnings' => (int) ($item['warnings'] ?? 0),
				'submitted' => isset($selected['submitted']) ? (int) $selected['submitted'] : null,
			];
		}
		return $entries;
	} catch (Throwable $error) {
		return new WP_Error('blog_gsc_sitemaps_failed', 'sitemaps report failed', ['status' => 502, 'upstream' => $error::class]);
	}
}

// Keep URL keys so a partial response can never be paired with a different article on retry.
function blog_inspect_urls(array $urls): array|WP_Error {
	$checks = [];
	$upstream = 0;
	try {
		[$http, $property] = blog_search_connection();
		if ($http === null || $property === '') {
			return new WP_Error('blog_index_report_failed', 'index report failed', ['status' => 502, 'upstream' => 0]);
		}
		foreach ($urls as $url) {
			try {
				$response = $http->request('POST', 'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect', [
					'json' => ['inspectionUrl' => $url, 'siteUrl' => $property, 'languageCode' => 'ko'],
					'http_errors' => false,
					'timeout' => 25,
					'connect_timeout' => 8,
				]);
				$upstream = $response->getStatusCode();
				$result = json_decode((string) $response->getBody(), true)['inspectionResult']['indexStatusResult'] ?? [];
				if ($upstream === 200 && isset($result['verdict'])) {
					$checks[$url] = [
						'verdict' => $result['verdict'], 'coverage' => $result['coverageState'] ?? $result['verdict'],
						'lastCrawlTime' => $result['lastCrawlTime'] ?? null,
					];
				}
			} catch (Throwable $error) {
				$upstream = $error::class;
			}
		}
	} catch (Throwable $error) {
		$upstream = $error::class;
	}
	return $checks ?: new WP_Error('blog_index_report_failed', 'index report failed', ['status' => 502, 'upstream' => $upstream]);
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

// Classify GA4 sessions into estimated human, bot, and other using the traffic heuristic.
function blog_visitor_session_split(string $from, string $to): array {
	$limit = 500;
	$data = blog_sitekit_data('analytics-4', 'report', [
		'startDate' => $from,
		'endDate' => $to,
		'metrics' => [['name' => 'sessions']],
		'dimensions' => [
			['name' => 'sessionDefaultChannelGroup'],
			['name' => 'sessionSourceMedium'],
			['name' => 'country'],
			['name' => 'city'],
			['name' => 'browser'],
			['name' => 'operatingSystem'],
		],
		'limit' => $limit,
	]);
	if (is_wp_error($data)) {
		return ['status' => 'error'];
	}
	$rows = is_array($data['rows'] ?? null) ? $data['rows'] : [];
	$rowCount = (int) ($data['rowCount'] ?? count($rows));
	if ($rowCount > $limit) {
		return ['status' => 'truncated', 'rowCount' => $rowCount];
	}
	$total = 0;
	$bot = 0;
	$human = 0;
	foreach ($rows as $row) {
		$dims = array_map(static fn (array $d): string => (string) ($d['value'] ?? ''), $row['dimensionValues'] ?? []);
		if (count($dims) < 6) {
			continue;
		}
		[$ch, $sm, $country, $city, $br, $os] = $dims;
		$sessions = (int) ($row['metricValues'][0]['value'] ?? 0);
		$total += $sessions;
		if (($city === 'Incheon' && $os === 'iOS' && $br === 'Chrome' && ($ch === 'Direct' || $ch === 'Unassigned'))
			|| ($country !== 'South Korea' && $ch === 'Direct')) {
			$bot += $sessions;
		} elseif ($country === 'South Korea' && stripos($sm, 'github') === false) {
			$human += $sessions;
		}
	}
	return [
		'status' => 'ok',
		'total' => $total,
		'human' => $human,
		'bot' => $bot,
		'other' => max(0, $total - $human - $bot),
	];
}

// Article-to-tool click tracking went live on this Korean calendar day.
const BLOG_TOOL_CLICK_START = '2026-12-01';

function blog_tool_clicks(string $from, string $to): ?array {
	$rows = blog_ga4_rows([
		'startDate' => $from, 'endDate' => $to,
		'metrics' => [['name' => 'eventCount']],
		'dimensions' => [['name' => 'eventName']],
		'limit' => 10000,
	]);
	if (is_wp_error($rows) || count($rows) >= 10000) {
		return null;
	}
	$events = ['article_tool_schedule_click' => 0, 'article_tool_score_click' => 0, 'article_tool_loan_click' => 0];
	foreach ($rows as $row) {
		$name = $row['dimensionValues'][0]['value'];
		if (isset($events[$name])) {
			$events[$name] = (int) $row['metricValues'][0]['value'];
		}
	}
	return $events;
}

// Site Kit's searchanalytics route returns rows only. Read Google's freshness metadata directly.
function blog_search_final_day(DateTimeImmutable $now): DateTimeImmutable|WP_Error {
	$zone = new DateTimeZone('America/Los_Angeles');
	$today = $now->setTimezone($zone)->setTime(0, 0);
	$start = $today->modify('-30 days');
	$unavailable = new WP_Error('blog_search_final_day_unavailable', 'Search Console final date unavailable', ['status' => 502]);
	$parse = static function ($value) use ($zone, $start, $today): ?DateTimeImmutable {
		if (!is_string($value) || !preg_match('/^\d{4}-\d{2}-\d{2}$/D', $value)) {
			return null;
		}
		$date = DateTimeImmutable::createFromFormat('!Y-m-d', $value, $zone);
		return $date && $date->format('Y-m-d') === $value && $start <= $date && $date <= $today ? $date : null;
	};
	try {
		[$http, $property] = blog_search_connection();
		if ($http === null || $property === '') {
			return $unavailable;
		}
		$url = 'https://searchconsole.googleapis.com/webmasters/v3/sites/' . rawurlencode($property) . '/searchAnalytics/query';
		$query = static function (string $state, DateTimeImmutable $end) use ($http, $url, $start): ?object {
			$response = $http->request('POST', $url, [
				'json' => ['startDate' => $start->format('Y-m-d'), 'endDate' => $end->format('Y-m-d'),
					'dimensions' => ['date'], 'dataState' => $state, 'rowLimit' => 31],
				'http_errors' => false, 'timeout' => 15, 'connect_timeout' => 5,
			]);
			$data = $response->getStatusCode() === 200 ? json_decode((string) $response->getBody()) : null;
			return is_object($data) ? $data : null;
		};
		$all = $query('all', $today);
		if (!$all || (isset($all->metadata) && !is_object($all->metadata))) {
			return $unavailable;
		}
		if (isset($all->metadata->firstIncompleteDate)) {
			$first = $parse($all->metadata->firstIncompleteDate);
			return $first && $first > $start ? $first->modify('-1 day') : $unavailable;
		}
		// A quiet property may have no incomplete rows. Use its latest observed final date.
		$final = $query('final', $today->modify('-1 day'));
		if (!is_array($final->rows ?? null)) {
			return $unavailable;
		}
		$latest = null;
		foreach ($final->rows as $row) {
			$date = $parse($row->keys[0] ?? null);
			if (!$date || $date >= $today) {
				return $unavailable;
			}
			if (!$latest || $date > $latest) {
				$latest = $date;
			}
		}
		return $latest ?? $unavailable;
	} catch (Throwable $error) {
		return $unavailable;
	}
}

// Search Console only discloses some queries. At the report limit both counts are lower bounds.
function blog_visibility_window(string $from, string $to): array {
	$range = ['startDate' => $from, 'endDate' => $to];
	$pages = blog_sitekit_data('search-console', 'searchanalytics', $range + ['dimensions' => 'page', 'limit' => 1000]);
	$queries = blog_sitekit_data('search-console', 'searchanalytics', $range + ['dimensions' => ['query', 'page'], 'limit' => 1000]);
	$eventsFrom = $to >= BLOG_TOOL_CLICK_START ? max($from, BLOG_TOOL_CLICK_START) : null;
	$zone = new DateTimeZone('Asia/Seoul');
	$eventsDays = $eventsFrom === null ? 0 : 1 + (new DateTimeImmutable($eventsFrom, $zone))->diff(new DateTimeImmutable($to, $zone))->days;
	$events = $eventsFrom === null ? null : blog_tool_clicks($eventsFrom, $to);
	$housing = null;
	$housingPages = [];
	$subscriptionPages = [];
	if (!is_wp_error($queries)) {
		$housing = [];
		foreach ($queries as $row) {
			$query = $row['keys'][0];
			if ($row['impressions'] > 0 && preg_match('/청약|분양|주택|아파트|전세|디딤돌|주담대/u', $query)
				&& !blog_is_ipo_text($query)) {
				$housing[$query] = ($housing[$query] ?? 0) + (int) $row['impressions'];
				$housingPages[$row['keys'][1]] = true;
				if (preg_match('/청약|분양/u', $query)) {
					$subscriptionPages[$row['keys'][1]] = true;
				}
			}
		}
		arsort($housing);
	}
	return [
		'from' => $from, 'to' => $to,
		'pages' => is_wp_error($pages) ? null : count(array_filter($pages, static fn ($row) => $row['impressions'] > 0)),
		'pageLimit' => !is_wp_error($pages) && count($pages) === 1000,
		'housingQueries' => $housing === null ? null : count($housing),
		'housingPages' => $housing === null ? null : count($housingPages),
		'subscriptionPages' => $housing === null ? null : count($subscriptionPages),
		'queryLimit' => !is_wp_error($queries) && count($queries) === 1000,
		'housingImpressions' => $housing === null ? null : array_sum($housing),
		'examples' => $housing === null ? [] : array_slice($housing, 0, 3, true),
		'eventsFrom' => $eventsFrom,
		'eventsDays' => $eventsDays,
		'events' => $events,
		'received' => !is_wp_error($pages) && !is_wp_error($queries) && ($eventsFrom === null || $events !== null),
	];
}

// Continue checking the entry points after their one-off day 7/14 observations.
// Keep the same inspection budget and reuse each response across overlapping groups.
function blog_visibility_inspection_plan(array $due, array $priority): array {
	$urls = array_slice(array_keys($priority + $due), 0, BLOG_INSPECTION_LIMIT);
	return ['urls' => $urls, 'batch' => array_intersect_key($due, array_flip($urls))];
}

function blog_visibility_cohort(DateTimeImmutable $now): array {
	$today = $now->format('Y-m-d');
	$priority = blog_discovery_entry_points();
	$state = get_option('blog_visibility_cohort_v1', []);
	if (!$state) {
		$state = ['start' => $today, 'next' => $today, 'urls' => []];
		foreach ([
			'gochang-desian-regional-apartments' => '고창 기사',
			'jamsil-raemian-ipark-resupply' => '잠실 기사',
		] + BLOG_DISCOVERY_TOOLS as $slug => $label) {
			$state['urls'][home_url("/$slug/")] = ['day' => $today, 'label' => $label, 'checks' => []];
		}
	}
	// Enroll the first indexable post of each finished Korean day. A missed job resumes at next.
	for ($i = 0; $i < 7 && $state['next'] < $today; $i++) {
		$day = $state['next'];
		$posts = get_posts([
			'post_type' => 'post', 'post_status' => 'publish', 'has_password' => false,
			'numberposts' => 1, 'orderby' => ['date' => 'ASC', 'ID' => 'ASC'],
			'date_query' => [['after' => "$day 00:00:00", 'before' => "$day 23:59:59", 'inclusive' => true]],
		] + blog_unindexed_exclusion());
		if ($posts) {
			$post = $posts[0];
			$state['urls'][get_permalink($post)] ??= ['day' => $day, 'post' => $post->ID, 'label' => "#$post->ID", 'checks' => []];
		}
		$state['next'] = (new DateTimeImmutable($day, $now->getTimezone()))->modify('+1 day')->format('Y-m-d');
	}
	$due = [];
	foreach ($state['urls'] as $url => $entry) {
		$age = (int) (new DateTimeImmutable($entry['day'], $now->getTimezone()))->diff($now)->days;
		if (isset($entry['post'], $entry['checks'][14]) && $age > 60) {
			unset($state['urls'][$url]);
			continue;
		}
		if ($age >= 14 && !isset($entry['checks'][7])) {
			// An inspection today cannot reconstruct what Google knew a week ago.
			$state['urls'][$url]['checks'][7] = ['date' => $today, 'coverage' => '미관측'];
		}
		foreach ([7, 14] as $day) {
			if ($age >= $day && !isset($state['urls'][$url]['checks'][$day])) {
				$due[$url] = $day;
				break;
			}
		}
	}
	// Give never-attempted URLs priority over retrying a broken one. Keep the job within its budget.
	$lastAttempt = static fn (string $url): string => ($state['urls'][$url]['attemptDay'] ?? 0) === $due[$url] ? $state['urls'][$url]['attempt'] : '';
	uksort($due, static fn ($a, $b) => strcmp($lastAttempt($a), $lastAttempt($b)));
	['urls' => $urls, 'batch' => $batch] = blog_visibility_inspection_plan($due, $priority);
	$checked = blog_inspect_urls($urls);
	$results = is_wp_error($checked) ? [] : $checked;
	$entryPoints = [];
	foreach ($priority as $url => $label) {
		$entryPoints[$url] = ['label' => $label, 'result' => $results[$url] ?? null];
	}
	$observations = [];
	foreach ($batch as $url => $day) {
		$state['urls'][$url]['attempt'] = $today;
		$state['urls'][$url]['attemptDay'] = $day;
		if (isset($results[$url])) {
			$state['urls'][$url]['checks'][$day] = ['date' => $today] + $results[$url];
		}
	}
	// A retry after Slack fails must still report today's completed observations.
	foreach ($state['urls'] as $url => $entry) {
		if (($entry['attempt'] ?? '') === $today) {
			$observations[$url] = $entry;
		}
	}
	update_option('blog_visibility_cohort_v1', $state, false);
	return [
		'start' => $state['start'], 'observations' => $observations, 'entryPoints' => $entryPoints,
		'attempted' => count($urls), 'pending' => count(array_diff_key($due, $results)),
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
