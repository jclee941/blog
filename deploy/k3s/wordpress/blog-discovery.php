<?php
/**
 * Plugin Name: Blog search submission reconciliation
 * Description: Reuses the publication queues after template changes and checks the submitted sitemap in the visitor report.
 */

const BLOG_DISCOVERY_TOOLS = [
	'housing-subscription-schedule' => '청약 일정',
	'housing-subscription-score' => '가점 계산기',
	'loan-calculator' => '대출 계산기',
];
const BLOG_DISCOVERY_RELEASE = 'blog_discovery_release_v1';

function blog_discovery_entry_points(): array {
	$urls = [home_url('/') => '홈'];
	foreach (BLOG_DISCOVERY_TOOLS as $slug => $label) {
		$page = blog_data_search_page($slug);
		if ($page !== null) {
			$urls[get_permalink($page)] = $label;
		}
	}
	return $urls;
}

// Use exactly the same providers, exclusions and modification dates as the public root.
// Provider ordering alone must not trigger another submission.
function blog_discovery_manifest(): ?string {
	$server = wp_sitemaps_get_server();
	if (!$server->sitemaps_enabled()) {
		return null;
	}
	$entries = blog_single_sitemap(wp_get_sitemap_providers(), wp_sitemaps_get_max_urls('post'))
		?? $server->index->get_sitemap_list();
	if (!$entries) {
		return null;
	}
	$dates = [];
	foreach ($entries as $entry) {
		$dates[$entry['loc']] = $entry['lastmod'] ?? '';
	}
	ksort($dates);
	return hash('sha256', wp_json_encode($dates));
}

// A failed read is not evidence of a missing registration. The submission handler
// owns delivery errors and its bounded retry. Index coverage never drives another PUT.
function blog_discovery_reason(?array $remote, array $local, string $manifest, int $now): ?string {
	if (!empty($remote['isPending']) || !empty($remote['errors']) || !empty($local['error'])
		|| $now - (int) ($local['lastAttempt'] ?? 0) < BLOG_GSC_SITEMAP_COOLDOWN) {
		return null;
	}
	if ($remote === null) {
		return 'unregistered';
	}
	return ($local['manifest'] ?? '') !== $manifest ? 'changed' : null;
}

function blog_discovery_reconcile(array $sitemaps): array {
	$queued = [];
	if (home_url('/') !== 'https://blog.jclee.me/') {
		return $queued;
	}
	$manifest = blog_discovery_manifest();
	if ($manifest === null) {
		return $queued;
	}
	$state = blog_gsc_sitemap_submit_state();
	foreach (BLOG_GSC_SITEMAP_PATHS as $path) {
		$reason = blog_discovery_reason($sitemaps[$path] ?? null, $state[$path] ?? [], $manifest, time());
		if ($reason === null || wp_next_scheduled(BLOG_GSC_SITEMAP_HOOK, [$path])) {
			continue;
		}
		blog_gsc_sitemap_queue([$path], "reconcile:$reason");
		if (wp_next_scheduled(BLOG_GSC_SITEMAP_HOOK, [$path])) {
			$queued[$path] = $reason;
		}
	}
	return $queued;
}

// Capture search-facing text and links from the anonymous response. Do not retain
// page bodies or treat changing JS tokens and routine data check times as edits.
function blog_discovery_page_hash(string $html, string $url): ?string {
	if (trim($html) === '') {
		return null;
	}
	$doc = \Dom\HTMLDocument::createFromString($html, LIBXML_NOERROR, 'UTF-8');
	$heading = $doc->querySelector('main h1, h1.main-title');
	if ($doc->querySelector('link[rel="canonical"]')?->getAttribute('href') !== $url || !$heading) {
		return null;
	}
	foreach ($doc->querySelectorAll('meta[name="robots"], meta[name="googlebot"]') as $meta) {
		if (preg_match('/\b(noindex|none)\b/i', (string) $meta->getAttribute('content'))) {
			return null;
		}
	}
	foreach ($doc->querySelectorAll('script, style, template, .bm-data__checked, .bm-home-notices-title span') as $node) {
		$node->remove();
	}
	$parts = [
		$doc->querySelector('title')?->textContent, $heading->textContent,
		$doc->querySelector('meta[name="description"]')?->getAttribute('content'),
	];
	foreach ($doc->querySelectorAll('main .entry-content, main .bm-home-schedule') as $content) {
		$parts[] = trim((string) preg_replace('/\s+/u', ' ', $content->textContent));
		foreach ($content->querySelectorAll('a[href]') as $link) {
			$parts[] = $link->getAttribute('href');
		}
	}
	return hash('sha256', wp_json_encode($parts));
}

// Publishing and data updates already announce themselves. PostSync covers the
// separate case where PHP changes the visible content without a WordPress save.
function blog_discovery_changes(array $pages, array $previous): array {
	// New URLs have their own publication event. Only compare known public pages.
	return array_keys(array_diff_assoc(array_intersect_key($pages, $previous), $previous));
}

// A page may have been unpublished between PostSync and the end of the cache window.
function blog_discovery_public_url(string $url): bool {
	if ($url === home_url('/')) {
		return true;
	}
	$id = url_to_postid($url);
	$post = $id ? get_post($id) : null;
	return $post instanceof WP_Post && $post->post_status === 'publish' && $post->post_password === ''
		&& get_permalink($post) === $url
		&& ($post->post_type === 'page' || ($post->post_type === 'post' && !blog_is_unindexed_post($post)));
}

function blog_discovery_after_deploy(string $service): array {
	if (home_url('/') !== 'https://blog.jclee.me/') {
		return ['status' => 'disabled'];
	}
	$files = ['hardening', 'magazine', 'opendata', 'calculator', 'followup'];
	$revision = hash('sha256', implode('', array_map(static fn ($name) => hash_file('sha256', __DIR__ . "/blog-$name.php"), $files)));
	$previous = get_option(BLOG_DISCOVERY_RELEASE, []);
	if (($previous['revision'] ?? '') === $revision && empty($previous['missed'])) {
		return ['status' => 'unchanged'];
	}
	$manifest = blog_discovery_manifest();
	if ($manifest === null) {
		return ['status' => 'disabled'];
	}
	$urls = blog_discovery_entry_points();
	$posts = get_posts([
		'numberposts' => 200, 'post_type' => 'post', 'post_status' => 'publish', 'has_password' => false,
		'orderby' => ['date' => 'DESC', 'ID' => 'DESC'],
	] + blog_unindexed_exclusion());
	foreach (BLOG_DISCOVERY_TOOLS as $slug => $label) {
		foreach (bm_tool_related_posts($slug, $posts) as $post) {
			$urls[get_permalink($post)] = $label;
		}
	}
	$pages = [];
	foreach (array_keys($urls) as $url) {
		if (!str_starts_with($url, home_url('/'))) {
			continue;
		}
		$response = wp_remote_get(rtrim($service, '/') . wp_parse_url($url, PHP_URL_PATH), [
			'headers' => ['Host' => 'blog.jclee.me', 'X-Forwarded-Proto' => 'https'],
			'redirection' => 0, 'timeout' => 5,
		]);
		if (wp_remote_retrieve_response_code($response) !== 200
			|| preg_match('/\b(noindex|none)\b/i', (string) wp_remote_retrieve_header($response, 'x-robots-tag'))) {
			continue;
		}
		$hash = blog_discovery_page_hash(wp_remote_retrieve_body($response), $url);
		if ($hash !== null) {
			$pages[$url] = $hash;
		}
	}
	$old = $previous['pages'] ?? [];
	$changed = blog_discovery_changes($pages, $old);
	$missed = count($urls) - count($pages);
	$path = BLOG_GSC_SITEMAP_PATHS[0];
	$scheduled = null;
	if ($changed || (blog_gsc_sitemap_submit_state()[$path]['manifest'] ?? null) !== $manifest) {
		blog_gsc_sitemap_queue(BLOG_GSC_SITEMAP_PATHS, 'deployment');
		$scheduled = wp_next_scheduled(BLOG_GSC_SITEMAP_HOOK, [$path]);
		if (!$scheduled) {
			return ['status' => 'unscheduled'];
		}
		if ($changed && !blog_indexnow_queue($changed, false, 'deployment', $scheduled)) {
			return ['status' => 'indexnow-unscheduled'];
		}
	}
	$state = [
		'revision' => $revision, 'pages' => $pages + array_intersect_key($old, $urls),
		'checked' => time(), 'missed' => $missed, 'changed' => count($changed), 'queuedFor' => $scheduled,
	];
	update_option(BLOG_DISCOVERY_RELEASE, $state, false);
	return ['status' => $scheduled ? 'queued' : 'unchanged', 'checked' => count($pages), 'missed' => $missed, 'changed' => count($changed)];
}
