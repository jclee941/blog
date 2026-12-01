<?php
/**
 * Plugin Name: Blog public data blocks (managed in deploy/k3s, read-only mount)
 * Description: Keeps the HTML blocks the worker builds from data.go.kr (subscription schedule, winning scores, policy loan rates) and shows one where a page says [blog_data name="..."]. The worker stores a block with POST /wp-json/blog/v1/data/<name> (automation/opendata.ts); the page around it carries the explanation. Styles live in blog-magazine.css.
 */

// The blocks the worker sends; any other name is refused.
const BLOG_DATA_BLOCKS = ['housing-schedule', 'housing-scores', 'loan-didimdol', 'loan-jeonse'];

function blog_data_block(string $name): ?array {
	$block = in_array($name, BLOG_DATA_BLOCKS, true) ? get_option("blog_data_$name") : null;
	return is_array($block) && isset($block['html'], $block['checked'], $block['changed']) ? $block : null;
}

function blog_current_schedule_lead(): ?string {
	$block = blog_data_block('housing-schedule');
	$now = new DateTimeImmutable('now', new DateTimeZone('Asia/Seoul'));
	if ($block === null || (int) $block['checked'] < $now->getTimestamp() - DAY_IN_SECONDS
		|| (int) $block['checked'] > $now->getTimestamp()
		|| !preg_match('/^<p data-week-start="([0-9-]+)">(.*?)<\/p>/su', $block['html'], $lead)
		|| $lead[1] !== $now->modify('monday this week')->format('Y-m-d')) {
		return null;
	}
	$text = trim((string) preg_replace('/\s+/u', ' ', blog_plain_text($lead[2])));
	return $text === '' ? null : $text;
}

function blog_data_search_key(string $text): string {
	return strtolower((string) preg_replace('/\s+/u', '', $text));
}

// The schedule puts this week's cards first. Keep its first destination for each notice.
function blog_data_complex_index(string $html): array {
	$tags = new WP_HTML_Tag_Processor($html);
	$entries = [];
	while ($tags->next_tag()) {
		$name = $tags->get_attribute('data-complex-name');
		if (!is_string($name) || trim($name) === '') {
			continue;
		}
		$id = $tags->get_attribute('id');
		$key = $tags->get_attribute('data-complex-key');
		if (is_string($key) && $key !== '' && is_string($id) && preg_match('/^housing-[a-z0-9-]+$/D', $id)) {
			$entries[$key . ':' . blog_data_search_key($name)] ??= ['name' => $name, 'key' => $key, 'id' => $id];
		}
	}
	return array_values($entries);
}

add_action('rest_api_init', function () {
	register_rest_route('blog/v1', '/data/(?P<name>[a-z-]+)', [
		'methods' => 'POST',
		// The worker signs in as the publisher account (role author) with its application password.
		'permission_callback' => static fn (): bool => current_user_can('publish_posts'),
		'args' => [
			'name' => ['type' => 'string', 'enum' => BLOG_DATA_BLOCKS, 'required' => true, 'validate_callback' => 'rest_validate_request_arg'],
			'html' => ['type' => 'string', 'required' => true, 'validate_callback' => 'rest_validate_request_arg'],
		],
		'callback' => static function (WP_REST_Request $request) {
			$name = (string) $request['name'];
			// The worker builds the HTML from an outside API: only the markup a post may hold is kept.
			$html = wp_kses_post((string) $request['html']);
			$stored = blog_data_block($name);
			// `changed` moves only when the block differs, so the page's sitemap date means new content.
			$changed = $stored !== null && $stored['html'] === $html ? (int) $stored['changed'] : time();
			$block = ['html' => $html, 'checked' => time(), 'changed' => $changed];
			if ($name === 'housing-schedule' || $name === 'housing-scores') {
				$block['complexes'] = blog_data_complex_index($html);
			}
			update_option("blog_data_$name", $block, false);
			return rest_ensure_response(['name' => $name, 'changed' => $changed]);
		},
	]);
});

// Nothing is shown until the worker has stored the block, so a block carries its own headings.
add_shortcode('blog_data', static function ($atts): string {
	$name = is_array($atts) ? (string) ($atts['name'] ?? '') : '';
	$block = blog_data_block($name);
	$rateTarget = is_page('loan-calculator') && in_array($name, ['loan-didimdol', 'loan-jeonse'], true)
		? ' id="' . esc_attr($name) . '"' : '';
	return $block === null ? '' : sprintf(
		'<div class="bm-data"%s>%s<p class="bm-data__checked">%s 확인</p>%s</div>',
		$rateTarget,
		$block['html'],
		esc_html(wp_date('Y년 n월 j일 H:i', (int) $block['checked'])),
		$name === 'housing-schedule' && str_contains($block['html'], 'data-schedule-week=') ? BLOG_SCHEDULE_FILTER : ''
	);
});

const BLOG_SCHEDULE_FILTER = <<<'HTML'
<template><div class="bm-schedule-filter">
	<label>공급 지역 <select class="bm-schedule-region"><option value="">전체</option></select></label>
	<p class="bm-schedule-status" role="status" aria-atomic="true"></p>
</div></template>
<script>
(() => {
	const script = document.currentScript;
	const block = script.parentElement;
	const nav = block.querySelector('.bm-schedule-nav');
	const lists = ['this', 'next'].map(week => block.querySelector('[data-schedule-week="' + week + '"]'));
	if (!nav || lists.some(list => !list)) return;

	const cards = lists.map(list => [...list.querySelectorAll('.bm-apt')]);
	const regions = new Set(cards.flat().map(card => card.dataset.supplyRegion));
	if (!regions.size || [...regions].some(region => !region)) return;

	const filter = script.previousElementSibling.content.firstElementChild;
	const select = filter.querySelector('select');
	const status = filter.querySelector('[role="status"]');
	for (const region of [...regions].sort((a, b) => a.localeCompare(b, 'ko'))) {
		select.add(new Option(region, region));
	}
	const emptyMessages = lists.map((list, i) => {
		if (!cards[i].length) return null; // The worker already explains a week without notices.
		const message = document.createElement('p');
		message.className = 'bm-schedule-empty';
		message.hidden = true;
		list.after(message);
		return message;
	});
	function update() {
		const region = select.value;
		const counts = cards.map((week, i) => {
			let count = 0;
			for (const card of week) {
				card.hidden = region !== '' && card.dataset.supplyRegion !== region;
				if (!card.hidden) count++;
			}
			const message = emptyMessages[i];
			if (message) {
				message.hidden = count !== 0;
				if (!count) message.textContent = region + ' 지역에서 접수하는 단지가 없습니다.';
			}
			return count;
		});
		status.textContent = '이번 주 ' + counts[0] + '곳 · 다음 주 ' + counts[1] + '곳';
	}
	// History navigation can point back to a card hidden by a later selection.
	function revealTarget() {
		const target = document.getElementById(location.hash.slice(1));
		if (target && target.hidden && cards.some(week => week.includes(target))) {
			select.value = '';
			update();
			target.scrollIntoView();
		}
	}
	nav.after(filter);
	select.addEventListener('change', update);
	window.addEventListener('hashchange', revealTarget);
	window.addEventListener('pageshow', () => { update(); revealTarget(); });
	update();
})();
</script>
<template><details class="bm-schedule-calendar">
	<summary>달력에 저장</summary>
	<fieldset><legend>저장할 일정 선택</legend></fieldset>
	<button type="button" disabled>선택한 일정 다운로드 (.ics)</button>
</details></template>
<script>
(() => {
	const script = document.currentScript;
	const template = script.previousElementSibling;
	const encoder = new TextEncoder();

	function escapeText(text) {
		return text.replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[;,]/g, '\\$&');
	}
	// RFC 5545 counts UTF-8 octets, including the space at the start of each continuation.
	function fold(line) {
		let folded = '';
		let width = 0;
		for (const character of line) {
			const bytes = encoder.encode(character).length;
			if (width + bytes > 75) {
				folded += '\r\n ';
				width = 1;
			}
			folded += character;
			width += bytes;
		}
		return folded;
	}
	function download(card, events) {
		const {complexName, complexKey, asOf} = card.dataset;
		const notice = card.querySelector('h3 a[href]');
		const source = notice && /^https?:$/.test(notice.protocol) ? notice.href : '';
		const description = '자료: 한국부동산원 청약홈 · ' + asOf + ' (KST) 기준'
			+ (source ? '\n모집공고: ' + source : '\n청약홈에서 모집공고를 확인하세요.');
		const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
		const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//오늘의 온도//청약 일정//KO'];
		for (const {row, title} of events) {
			const {eventKey, start, end} = row.dataset;
			const exclusive = new Date(end + 'T00:00:00Z');
			exclusive.setUTCDate(exclusive.getUTCDate() + 1);
			lines.push('BEGIN:VEVENT', 'UID:' + complexKey + '.' + eventKey + '@blog.jclee.me',
				'DTSTAMP:' + stamp, 'DTSTART;VALUE=DATE:' + start.replaceAll('-', ''),
				'DTEND;VALUE=DATE:' + exclusive.toISOString().slice(0, 10).replaceAll('-', ''),
				'SUMMARY:' + escapeText(complexName + ' · ' + title),
				'DESCRIPTION:' + escapeText(description));
			if (source) lines.push('URL:' + source);
			lines.push('END:VEVENT');
		}
		lines.push('END:VCALENDAR');
		const file = new Blob([lines.map(fold).join('\r\n') + '\r\n'], {type: 'text/calendar;charset=utf-8'});
		const link = document.createElement('a');
		link.href = URL.createObjectURL(file);
		link.download = complexName + ' 청약 일정.ics';
		link.click();
		setTimeout(() => URL.revokeObjectURL(link.href), 1000);
	}

	for (const card of script.parentElement.querySelectorAll('.bm-apt[data-complex-key][data-complex-name][data-as-of]')) {
		const rows = card.querySelectorAll('dl > div[data-event-key][data-start][data-end]');
		if (!rows.length) continue;
		const details = template.content.firstElementChild.cloneNode(true);
		const fieldset = details.querySelector('fieldset');
		const button = details.querySelector('button');
		const events = Array.from(rows, row => {
			const title = row.querySelector('dt').textContent;
			const label = document.createElement('label');
			const checkbox = document.createElement('input');
			checkbox.type = 'checkbox';
			label.append(checkbox, ' ' + title + ' · ' + row.querySelector('dd').textContent);
			fieldset.append(label);
			return {row, title, checkbox};
		});
		fieldset.addEventListener('change', () => {
			button.disabled = !events.some(event => event.checkbox.checked);
		});
		button.addEventListener('click', () => download(card, events.filter(event => event.checkbox.checked)));
		card.append(details);
	}
})();
</script>
HTML;

function blog_data_search_page(string $slug): ?WP_Post {
	$page = get_page_by_path($slug, OBJECT, 'page');
	return $page instanceof WP_Post && $page->post_status === 'publish' && $page->post_password === '' ? $page : null;
}

function blog_data_search_tool(string $query): ?WP_Post {
	$slug = match ($query) {
		'청약일정', '아파트청약일정' => 'housing-subscription-schedule',
		'청약가점계산기' => 'housing-subscription-score',
		'대출이자계산기' => 'loan-calculator',
		default => null,
	};
	return $slug === null ? null : blog_data_search_page($slug);
}

// Exclude the promoted page in SQL so later native pages and their counts stay consistent.
add_action('pre_get_posts', static function (WP_Query $query) {
	if (is_admin() || !$query->is_main_query() || !$query->is_search() || $query->is_feed()) {
		return;
	}
	$page = blog_data_search_tool(blog_data_search_key((string) $query->get('s')));
	if ($page !== null) {
		$query->set('post__not_in', array_merge((array) $query->get('post__not_in'), [$page->ID]));
	}
});

add_action('generate_before_main_content', static function () {
	if (!is_main_query() || !is_search() || is_paged()) {
		return;
	}
	$query = blog_data_search_key(get_search_query(false));
	if ($query === '') {
		return;
	}
	$links = [];
	$tool = blog_data_search_tool($query);
	if ($tool !== null) {
		$links[] = [get_permalink($tool), get_the_title($tool)];
	} else {
		foreach (['housing-schedule' => 'housing-subscription-schedule', 'housing-scores' => 'housing-subscription-score'] as $block => $slug) {
			$page = blog_data_search_page($slug);
			if ($page === null) {
				continue;
			}
			foreach (blog_data_block($block)['complexes'] ?? [] as $entry) {
				$matches = ctype_digit($query)
					? in_array($query, explode('-', $entry['key']), true)
					: str_contains(blog_data_search_key($entry['name']), $query);
				if ($matches) {
					$label = $block === 'housing-schedule' ? '청약 일정' : '당첨 가점';
					$links[] = [get_permalink($page) . '#' . $entry['id'], $entry['name'] . ' · ' . $label];
				}
			}
		}
	}
	if (!$links) {
		return;
	}
	generate_do_search_results_title('search');
	remove_action('generate_before_loop', 'generate_do_search_results_title');
	echo '<section class="bm-data-search"><h2>', $tool === null ? '단지 검색 결과' : '도구 바로가기', '</h2><ul>';
	foreach ($links as [$url, $title]) {
		echo '<li><a href="', esc_url($url), '">', esc_html($title), '</a></li>';
	}
	echo '</ul></section>';
	// GeneratePress invokes its empty-state template when only a data or promoted tool result exists.
	add_filter('generate_do_template_part', static fn ($show, $template) => $show && $template !== 'none', 10, 2);
});

add_action('generate_before_main_content', static function () {
	if (!is_home() || is_paged()) {
		return;
	}
	$page = get_page_by_path('housing-subscription-schedule');
	if (!$page instanceof WP_Post || $page->post_status !== 'publish') {
		return;
	}
	$lead = blog_current_schedule_lead();
	echo '<section class="bm-home-schedule"><h2><a href="', esc_url(get_permalink($page)), '">아파트 청약 일정 보기</a></h2>';
	if ($lead !== null) {
		echo '<p>', esc_html($lead), '</p>';
	}
	echo '</section>';
}, 9);

// A page's sitemap entry tells when its data last changed, not only when its text was edited.
add_filter('wp_sitemaps_posts_entry', function ($entry, $post) {
	if (!$post instanceof WP_Post || $post->post_type !== 'page' || !preg_match_all('/\[blog_data name="([a-z-]+)"\]/', $post->post_content, $found)) {
		return $entry;
	}
	$changed = (int) strtotime($post->post_modified_gmt . ' UTC');
	foreach ($found[1] as $name) {
		$changed = max($changed, (int) (blog_data_block($name)['changed'] ?? 0));
	}
	$entry['lastmod'] = wp_date(DATE_W3C, $changed);
	return $entry;
}, 10, 2);
