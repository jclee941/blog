<?php
/**
 * Plugin Name: Blog public data blocks (managed in deploy/k3s, read-only mount)
 * Description: Keeps the HTML blocks the worker builds from data.go.kr (subscription schedule, winning scores, policy loan rates) and shows one where a page says [blog_data name="..."]. The worker stores a block with POST /wp-json/blog/v1/data/<name> (automation/opendata.ts); the page around it carries the explanation. Styles live in blog-magazine.css.
 */

const BLOG_SUPPLY_REGIONS = [
	'서울' => ['서울특별시', '서울시'],
	'부산' => ['부산광역시', '부산시'],
	'대구' => ['대구광역시', '대구시'],
	'인천' => ['인천광역시', '인천시'],
	'광주' => ['광주광역시'],
	'대전' => ['대전광역시', '대전시'],
	'울산' => ['울산광역시', '울산시'],
	'세종' => ['세종특별자치시', '세종시'],
	'경기' => ['경기도'],
	'강원' => ['강원특별자치도', '강원도'],
	'충북' => ['충청북도', '충북도'],
	'충남' => ['충청남도', '충남도'],
	'전북' => ['전북특별자치도', '전라북도', '전북도'],
	'전남' => ['전라남도', '전남도'],
	'경북' => ['경상북도', '경북도'],
	'경남' => ['경상남도', '경남도'],
	'제주' => ['제주특별자치도', '제주도'],
];
// The blocks the worker sends; any other name is refused.
const BLOG_DATA_BLOCKS = ['housing-schedule', 'housing-scores', 'loan-didimdol', 'loan-jeonse'];

function blog_data_block(string $name): ?array {
	$block = in_array($name, BLOG_DATA_BLOCKS, true) ? get_option("blog_data_$name") : null;
	return is_array($block) && isset($block['html'], $block['checked'], $block['changed']) ? $block : null;
}

function blog_current_schedule_lead(?array $block = null, ?DateTimeImmutable $now = null): ?string {
	$block ??= blog_data_block('housing-schedule');
	$now ??= new DateTimeImmutable('now', new DateTimeZone('Asia/Seoul'));
	if ($block === null || (int) $block['checked'] < $now->getTimestamp() - DAY_IN_SECONDS
		|| (int) $block['checked'] > $now->getTimestamp()
		|| !preg_match('/^<p data-week-start="([0-9-]+)">(.*?)<\/p>/su', $block['html'], $lead)
		|| $lead[1] !== $now->modify('monday this week')->format('Y-m-d')) {
		return null;
	}
	$text = trim((string) preg_replace('/\s+/u', ' ', blog_plain_text($lead[2])));
	return $text === '' ? null : $text;
}

// Use the same dated phases and fragment targets as the full schedule. One notice can
// span both weekly lists. A draw or a contract date is never a reception date.
function blog_home_schedule_notices(string $html, string $today): array {
	$doc = \Dom\HTMLDocument::createFromString('<!doctype html><body>' . $html, LIBXML_NOERROR, 'UTF-8');
	$notices = [];
	foreach ($doc->querySelectorAll('article.bm-apt[data-complex-key]') as $card) {
		$key = $card->getAttribute('data-complex-key');
		$name = trim((string) $card->getAttribute('data-complex-name'));
		if ($name === '' || !preg_match('/^housing-week-\d{4}-\d{2}-\d{2}-([a-z0-9-]+)$/D', $card->id, $id)
			|| $id[1] !== $key) {
			continue;
		}
		foreach ($card->querySelectorAll('dl > div[data-event-key]') as $phase) {
			$kind = $phase->getAttribute('data-event-key');
			if (!preg_match('/^(?:special|reception|rank[12]-[a-z-]+)$/D', $kind)) {
				continue;
			}
			$from = $phase->getAttribute('data-start');
			$to = $phase->getAttribute('data-end');
			$label = trim((string) $phase->querySelector('dt')?->textContent);
			$dates = trim((string) $phase->querySelector('dd')?->textContent);
			if (!$from || !$to || $to < $today || $from > $to || $label === '' || $dates === ''
				|| (isset($notices[$key]) && $notices[$key]['from'] <= $from)) {
				continue;
			}
			$notices[$key] = ['id' => $card->id, 'name' => $name, 'from' => $from, 'dates' => $dates, 'label' => $label];
		}
	}
	usort($notices, static fn ($a, $b) => $a['from'] <=> $b['from']);
	return array_slice($notices, 0, 3);
}

function blog_data_search_key(string $text): string {
	return strtolower((string) preg_replace('/\s+/u', '', $text));
}

// The schedule puts this week's cards first. Keep its first destination for each notice.
function blog_data_complex_index(string $html, string $prefix = 'housing-'): array {
	$tags = new WP_HTML_Tag_Processor($html);
	$entries = [];
	while ($tags->next_tag()) {
		$name = $tags->get_attribute('data-complex-name');
		if (!is_string($name) || trim($name) === '') {
			continue;
		}
		$id = $tags->get_attribute('id');
		$key = $tags->get_attribute('data-complex-key');
		if (is_string($key) && $key !== '' && is_string($id) && str_starts_with($id, $prefix) && preg_match('/^housing-[a-z0-9-]+$/D', $id)) {
			$entries[$key . ':' . blog_data_search_key($name)] ??= ['name' => $name, 'key' => $key, 'id' => $id];
		}
	}
	return array_values($entries);
}

function blog_article_schedule_notices(string $subject): array {
	$block = blog_data_block('housing-schedule');
	if ($block === null || blog_current_schedule_lead($block) === null) {
		return [];
	}
	$notices = [];
	$lot = '[a-z]?\d+(?:-\d+)?(?:블록|단지|BL)';
	$type = '공공분양|민영';
	foreach (blog_data_complex_index($block['html']) as $entry) {
		// A story can name a development without specifying its block or supply type.
		preg_match("/^(.+?)(?:\s+($lot))?(?:\s*\(($type)\))?$/iuD", $entry['name'], $name);
		$base = $name[1] ?? '';
		if (mb_strlen(blog_data_search_key($base)) < 4) {
			continue;
		}
		$words = preg_split('/\s+/u', $base);
		$pattern = implode('\s*', array_map(static fn ($word) => preg_quote($word, '/'), $words));
		// Allow ordinary Korean particles after the name, but no substring of another name.
		if (!preg_match_all("/(?<![\pL\pN])$pattern(?:\s*($lot))?(?:\s*\(?($type)\)?)?(?:에서|으로|은|는|이|가|을|를|의|에|도)?(?![\pL\pN])/iu", $subject, $mentions, PREG_SET_ORDER)) {
			continue;
		}
		// Every explicit qualifier in the headline and summary must agree with this notice.
		$qualified = false;
		foreach ($mentions as $mention) {
			if ((!empty($mention[1]) && strcasecmp($mention[1], $name[2] ?? '') !== 0)
				|| (!empty($mention[2]) && $mention[2] !== ($name[3] ?? ''))) {
				continue 2;
			}
			$qualified = $qualified || !empty($mention[1]) || !empty($mention[2]);
		}
		if (count($words) === 1 && count($name) > 2 && !$qualified) {
			continue;
		}
		$label = match (true) {
			str_starts_with($entry['id'], 'housing-week-') => '청약 일정',
			str_starts_with($entry['id'], 'housing-winners-') => '당첨자 발표',
			str_starts_with($entry['id'], 'housing-closed-') => '마감 경쟁률',
			default => null,
		};
		if ($label !== null) {
			$notices[] = ['#' . $entry['id'], $entry['name'] . ' · ' . $label . ' 보기'];
		}
	}
	return $notices;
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
			$isChanged = $stored === null || $stored['html'] !== $html;
			$changed = $isChanged ? time() : (int) $stored['changed'];
			$block = ['html' => $html, 'checked' => time(), 'changed' => $changed];
			if ($name === 'housing-schedule' || $name === 'housing-scores') {
				$block['complexes'] = blog_data_complex_index($html);
			}
			$saved = $stored === $block ? true : update_option("blog_data_$name", $block, false);
			if (!$saved) {
				return new WP_Error('blog_data_save_failed', 'failed to store data block', ['status' => 500]);
			}
			if ($isChanged && function_exists('blog_indexnow_queue')) {
				$slug = match ($name) {
					'housing-schedule' => 'housing-subscription-schedule',
					'housing-scores' => 'housing-subscription-score',
					'loan-didimdol', 'loan-jeonse' => 'loan-calculator',
					default => null,
				};
				$page = $slug === null ? null : blog_data_search_page($slug);
				if ($page !== null) {
					blog_indexnow_queue([(string) get_permalink($page)], $name === 'housing-schedule', "opendata:$slug");
				}
			}
			if ($isChanged && function_exists('blog_gsc_sitemap_queue')) {
				blog_gsc_sitemap_queue(['/wp-sitemap.xml'], "opendata:$name");
			}
			return rest_ensure_response(['name' => $name, 'changed' => $changed]);
		},
	]);
});

function blog_data_notice_rows(\Dom\HTMLDocument $doc, string $prefix): array {
	$rows = [];
	// fragmentPart() encodes each management and notice ID as digits or hex-encoded bytes.
	$part = '(?:[0-9]+|x(?:[0-9a-f]{2})+)';
	foreach ($doc->querySelectorAll('[id^="' . $prefix . '"]') as $node) {
		$key = substr($node->id, strlen($prefix));
		if (array_key_exists($key, $rows)) {
			$rows[$key] = null;
			continue;
		}
		$cell = $node->firstElementChild;
		$rows[$key] = $node->localName === 'tr' && $cell?->localName === 'td'
			&& $node->getAttribute('data-complex-key') === $key && preg_match("/^$part-$part$/D", $key)
			? $cell : null;
	}
	return $rows;
}

function blog_data_notice_links(string $name, string $html): string {
	$pages = [
		'housing-schedule' => ['housing-subscription-schedule', 'housing-closed-', '1순위 경쟁률 보기'],
		'housing-scores' => ['housing-subscription-score', 'housing-scores-', '당첨 가점 보기'],
	];
	if (!isset($pages[$name]) || !is_page($pages[$name][0])) {
		return $html;
	}
	$source = get_queried_object();
	$other = $name === 'housing-schedule' ? 'housing-scores' : 'housing-schedule';
	[$slug, $prefix, $label] = $pages[$other];
	$page = blog_data_search_page($slug);
	$block = blog_data_block($other);
	if (!$source instanceof WP_Post || $source->post_status !== 'publish' || $source->post_password !== ''
		|| $page === null || $block === null) {
		return $html;
	}
	preg_match_all('/' . get_shortcode_regex(['blog_data']) . '/s', $page->post_content, $shortcodes, PREG_SET_ORDER);
	if (count(array_filter($shortcodes, static fn ($code) => ($code[1] !== '[' || $code[6] !== ']')
		&& (shortcode_parse_atts($code[3])['name'] ?? '') === $other)) !== 1) {
		return $html;
	}
	$document = static fn (string $body) => \Dom\HTMLDocument::createFromString(
		'<!doctype html><html><body>' . $body . '</body></html>', LIBXML_NOERROR, 'UTF-8'
	);
	$doc = $document($html);
	$targets = blog_data_notice_rows($document($block['html']), $prefix);
	$url = get_permalink($page);
	$changed = false;
	foreach (blog_data_notice_rows($doc, $pages[$name][1]) as $key => $cell) {
		if ($cell === null || !isset($targets[$key])) {
			continue;
		}
		$link = $doc->createElement('a');
		$link->setAttribute('href', $url . '#' . $prefix . $key);
		$link->textContent = $label;
		$note = $doc->createElement('small');
		$note->appendChild($link);
		$cell->appendChild($note);
		$changed = true;
	}
	return $changed ? $doc->body->innerHTML : $html;
}

// Nothing is shown until the worker has stored the block, so a block carries its own headings.
add_shortcode('blog_data', static function ($atts): string {
	$name = is_array($atts) ? (string) ($atts['name'] ?? '') : '';
	$block = blog_data_block($name);
	$rateTarget = is_page('loan-calculator') && in_array($name, ['loan-didimdol', 'loan-jeonse'], true)
		? ' id="' . esc_attr($name) . '"' : '';
	return $block === null ? '' : sprintf(
		'<div class="bm-data"%s%s>%s<p class="bm-data__checked">%s 확인</p>%s</div>',
		$rateTarget,
		$name === 'housing-schedule' ? ' data-regions="' . esc_attr(implode(' ', array_keys(BLOG_SUPPLY_REGIONS))) . '"' : '',
		blog_data_notice_links($name, $block['html']),
		esc_html(wp_date('Y년 n월 j일 H:i', (int) $block['checked'])),
		$name === 'housing-schedule' && str_contains($block['html'], 'data-schedule-week=')
			? strtr(BLOG_SCHEDULE_FILTER, [
				'__BLOG_SCHEDULE_PRODID__' => (string) wp_json_encode(
					'PRODID:-//' . (string) get_bloginfo('name') . '//청약 일정//KO',
					JSON_HEX_TAG | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES
				),
			])
			: ''
	);
});

const BLOG_SCHEDULE_FILTER = <<<'HTML'
<template><div class="bm-schedule-filter">
	<label><span>공급 지역</span> <select class="bm-schedule-region"><option value="">전체</option></select></label>
	<p class="bm-schedule-status" role="status" aria-atomic="true"></p>
</div></template>
<script>
(() => {
	const script = document.currentScript;
	const block = script.parentElement;
	const nav = block.querySelector('.bm-schedule-nav');
	if (!nav) return;
	const sections = [
		['[data-schedule-week="this"]', '.bm-apt', '이번 주 접수', '이번 주에 접수하는'],
		['[data-schedule-week="next"]', '.bm-apt', '다음 주 접수', '다음 주에 접수하는'],
		['[data-schedule-results="winners"]', 'tbody tr', '당첨자 발표', '이번 주에 당첨자를 발표하는'],
		['[data-schedule-results="closed"]', 'tbody tr', '마감 경쟁률', '최근 접수를 마감한'],
	].flatMap(([selector, item, label, empty]) => {
		const list = block.querySelector(selector);
		return list ? [{list, items: [...list.querySelectorAll(item)], label, empty}] : [];
	});
	const items = sections.flatMap(section => section.items);
	const regions = new Set(items.map(item => item.dataset.supplyRegion));
	if ([...regions].some(region => !region)) return;
	const fromUrl = () => new URL(location.href).searchParams.get('region') || '';
	const initial = fromUrl();
	if (block.dataset.regions.split(' ').includes(initial)) regions.add(initial);
	if (!regions.size) return;

	const filter = script.previousElementSibling.content.firstElementChild;
	const select = filter.querySelector('select');
	const status = filter.querySelector('[role="status"]');
	// Stored blocks from before result rows carried a region still filter the two reception lists.
	if (block.querySelector('#housing-winners + table, #housing-competition + table')) {
		filter.querySelector('label span').textContent = '접수 일정 공급 지역';
	}
	for (const region of [...regions].sort((a, b) => a.localeCompare(b, 'ko'))) {
		select.add(new Option(region, region));
	}
	const emptyMessages = sections.map(({list, items}) => {
		if (!items.length) return null; // The worker already explains a week without notices.
		const message = document.createElement('p');
		message.className = 'bm-schedule-empty';
		message.hidden = true;
		list.after(message);
		return message;
	});
	function update() {
		const region = select.value;
		const counts = sections.map(({list, items, label, empty}, i) => {
			let count = 0;
			for (const item of items) {
				item.hidden = region !== '' && item.dataset.supplyRegion !== region;
				if (!item.hidden) count++;
			}
			if (list.hasAttribute('data-schedule-results')) list.hidden = count === 0;
			const message = emptyMessages[i];
			if (message) {
				message.hidden = count !== 0;
				if (!count) message.textContent = region + ' 지역에서 ' + empty + ' 단지가 없습니다.';
			}
			return label + ' ' + count + '곳';
		});
		status.textContent = counts.join(' · ');
	}
	// History navigation can point back to a notice hidden by a later selection.
	function revealTarget() {
		const target = document.getElementById(location.hash.slice(1));
		if (!target || !block.contains(target)) return;
		const price = target.matches('details[id^="housing-price-"]');
		const item = price ? target.closest('.bm-apt') : target;
		const hidden = items.includes(item) && item.hidden;
		if (hidden) {
			select.value = '';
			writeRegion();
			update();
		}
		if (price) target.open = true;
		if (price || hidden) target.scrollIntoView();
	}
	nav.after(filter);
	function writeRegion() {
		const url = new URL(location.href);
		if (select.value) url.searchParams.set('region', select.value);
		else url.searchParams.delete('region');
		history.replaceState(history.state, '', url);
	}
	function restore() {
		select.value = regions.has(fromUrl()) ? fromUrl() : '';
		update();
		revealTarget();
	}
	select.addEventListener('change', () => { update(); writeRegion(); });
	// Following the current fragment again does not emit hashchange.
	document.addEventListener('click', event => {
		const link = event.target.closest?.('a[href]');
		if (link?.href === location.href && link.hash.startsWith('#housing-price-')) revealTarget();
	});
	window.addEventListener('hashchange', revealTarget);
	window.addEventListener('pageshow', restore);
	window.addEventListener('popstate', restore);
	restore();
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
	const today = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Seoul'}).format(new Date());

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
	function download(complex, events) {
		const {complexName, complexKey, asOf} = complex.dataset;
		const notice = complex.querySelector('h3 a[href], td:first-child > a[href]');
		const source = notice && /^https?:$/.test(notice.protocol) ? notice.href : '';
		const description = '자료: 한국부동산원 청약홈 · ' + asOf + ' (KST) 기준'
			+ (source ? '\n모집공고: ' + source : '\n청약홈에서 모집공고를 확인하세요.');
		const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
		const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', __BLOG_SCHEDULE_PRODID__];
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

	for (const complex of script.parentElement.querySelectorAll('[data-complex-key][data-complex-name][data-as-of]')) {
		const rows = complex.querySelectorAll('[data-event-key][data-start][data-end]');
		if (!rows.length) continue;
		const details = template.content.firstElementChild.cloneNode(true);
		const summary = details.querySelector('summary');
		summary.setAttribute('aria-label', complex.dataset.complexName + ' · ' + summary.textContent);
		const fieldset = details.querySelector('fieldset');
		const button = details.querySelector('button');
		const events = Array.from(rows, row => {
			const title = row.dataset.eventLabel ?? row.querySelector('dt').textContent;
			const dates = (row.querySelector('dd') ?? row).textContent;
			const label = document.createElement('label');
			const checkbox = document.createElement('input');
			checkbox.type = 'checkbox';
			const ended = row.dataset.end < today ? ' (종료)' : '';
			label.append(checkbox, ' ' + title + ' · ' + dates + ended);
			fieldset.append(label);
			return {row, title, checkbox};
		});
		fieldset.addEventListener('change', () => {
			button.disabled = !events.some(event => event.checkbox.checked);
		});
		button.addEventListener('click', () => download(complex, events.filter(event => event.checkbox.checked)));
		(complex.querySelector('td:first-child') ?? complex).append(details);
	}
})();
</script>
HTML;

function blog_data_search_page(string $slug): ?WP_Post {
	$page = get_page_by_path($slug, OBJECT, 'page');
	return $page instanceof WP_Post && $page->post_status === 'publish' && $page->post_password === '' ? $page : null;
}

function blog_data_search_region(string $query): ?string {
	if (!preg_match('/^(.+?)(?:아파트)?청약일정$/uD', $query, $parts)) {
		return null;
	}
	foreach (BLOG_SUPPLY_REGIONS as $region => $aliases) {
		if ($parts[1] === $region || in_array($parts[1], $aliases, true)) {
			return $region;
		}
	}
	return null;
}

function blog_data_search_tool(string $query): ?WP_Post {
	$slug = match ($query) {
		'청약일정', '아파트청약일정' => 'housing-subscription-schedule',
		'청약가점계산기', '청약점수계산기', '청약가점계산' => 'housing-subscription-score',
		'대출이자계산기', '상환액계산기', '대출상환액계산기', '월상환액계산기' => 'loan-calculator',
		default => blog_data_search_region($query) ? 'housing-subscription-schedule' : null,
	};
	return $slug === null ? null : blog_data_search_page($slug);
}

function blog_data_complex_results(string $query): array {
	$sections = [
		'housing-schedule' => ['housing-subscription-schedule', '청약 일정'],
		'housing-scores' => ['housing-subscription-score', '당첨 가점'],
	];
	$prefix = '';
	if (preg_match('/^(.+?)\s*(청약\s*일정|일정|당첨자\s*발표|당첨\s*발표|발표|당첨\s*가점|가점|(?:1\s*순위\s*)?경쟁률|분양가)$/u', $query, $parts)) {
		$query = trim($parts[1]);
		$intent = blog_data_search_key($parts[2]);
		if (str_ends_with($intent, '가점')) {
			unset($sections['housing-schedule']);
		} else {
			unset($sections['housing-scores']);
			if (str_ends_with($intent, '발표')) {
				$prefix = 'housing-winners-';
				$sections['housing-schedule'][1] = '당첨자 발표';
			} elseif (str_ends_with($intent, '경쟁률')) {
				$prefix = 'housing-closed-';
				$sections['housing-schedule'][1] = '1순위 경쟁률';
			} elseif ($intent === '분양가') {
				$prefix = 'housing-price-';
				$sections['housing-schedule'][1] = '주택형별 최고 분양가';
			} else {
				$prefix = 'housing-week-';
			}
		}
	}
	$key = blog_data_search_key($query);
	$tokens = preg_split('/\s+/u', strtolower($query), -1, PREG_SPLIT_NO_EMPTY);
	$exact = $partial = [];
	foreach ($sections as $block => [$slug, $label]) {
		$page = blog_data_search_page($slug);
		$data = blog_data_block($block);
		if ($page === null || $data === null) {
			continue;
		}
		// A notice can occur in several sections. Older stored indexes retain only the first row.
		$entries = $prefix !== '' ? blog_data_complex_index($data['html'], $prefix)
			: ($data['complexes'] ?? blog_data_complex_index($data['html']));
		$nameCounts = $prefix === 'housing-price-' ? array_count_values(array_column($entries, 'name')) : [];
		foreach ($entries as $entry) {
			$name = blog_data_search_key($entry['name']);
			if (ctype_digit($key)) {
				if (!in_array($key, explode('-', $entry['key']), true)) {
					continue;
				}
			} elseif (!$tokens || array_filter($tokens, static fn ($token) => !str_contains($name, $token))) {
				continue;
			}
			$notice = ($nameCounts[$entry['name']] ?? 0) > 1 ? ' · 공고 ' . $entry['key'] : '';
			$link = [get_permalink($page) . '#' . $entry['id'], $entry['name'] . $notice . ' · ' . $label];
			if ($name === $key) {
				$exact[] = $link;
			} else {
				$partial[] = $link;
			}
		}
	}
	return array_merge($exact, $partial);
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
	$raw = trim(get_search_query(false));
	$query = blog_data_search_key($raw);
	if ($query === '') {
		return;
	}
	$tool = blog_data_search_tool($query);
	if ($tool !== null) {
		$region = blog_data_search_region($query);
		$links = [[$region ? add_query_arg('region', rawurlencode($region), get_permalink($tool)) : get_permalink($tool),
			($region ? $region . ' · ' : '') . get_the_title($tool)]];
	} else {
		$links = blog_data_complex_results($raw);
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

add_filter('generate_404_title', static fn () => '페이지를 찾을 수 없습니다');
add_filter('generate_404_text', static fn () => '주소를 확인하거나 찾으려는 단지명이나 주제를 검색해 보세요.');

add_action('generate_after_content', static function () {
	global $wp_query;
	$missing = is_404();
	if (!$missing && !(is_search() && is_main_query() && $wp_query->post_count === 0)) {
		return;
	}
	$raw = $missing ? '' : trim(get_search_query(false));
	$query = $missing ? '' : blog_data_search_key($raw);
	$stock = blog_is_ipo_text($raw) || blog_is_ipo_text($query);
	$intent = blog_finance_intent($raw) ?? blog_finance_intent($query);
	$housing = !$stock && in_array($intent, ['schedule', 'score'], true);
	$loan = $intent === 'loan';
	echo '<nav aria-label="다른 페이지 찾기"><h2>', $housing ? '청약 정보를 찾으시나요?' : ($loan ? '대출 정보를 찾으시나요?' : '다른 페이지 둘러보기'), '</h2><ul>';
	foreach (['housing-subscription-schedule', 'housing-subscription-score', 'loan-calculator'] as $slug) {
		if ($stock || ($housing || $loan) && ($slug === 'loan-calculator' ? !$loan : !$housing)) {
			continue;
		}
		$page = blog_data_search_page($slug);
		if ($page !== null) {
			echo '<li><a href="', esc_url(get_permalink($page)), '">', esc_html(get_the_title($page)), '</a></li>';
		}
	}
	if ($missing) {
		$latest = get_posts(['numberposts' => 1, 'post_status' => 'publish', 'has_password' => false] + blog_unindexed_exclusion());
		if ($latest) {
			echo '<li>최신 글 · <a href="', esc_url(get_permalink($latest[0])), '">', esc_html(get_the_title($latest[0])), '</a></li>';
		}
	}
	if ($stock) {
		$category = get_category_by_slug('economy');
		if ($category instanceof WP_Term) {
			echo '<li><a href="', esc_url(get_category_link($category)), '">경제 기사 보기</a></li>';
		}
	}
	echo '<li><a href="', esc_url(home_url('/')), '">홈에서 최신 글 보기</a></li></ul></nav>';
});

add_action('generate_before_main_content', static function () {
	if (!is_home() || is_paged()) {
		return;
	}
	$page = blog_data_search_page('housing-subscription-schedule');
	if ($page === null) {
		return;
	}
	$block = blog_data_block('housing-schedule');
	$now = new DateTimeImmutable('now', new DateTimeZone('Asia/Seoul'));
	$lead = $block === null ? null : blog_current_schedule_lead($block, $now);
	$url = get_permalink($page);
	echo '<section class="bm-home-schedule"><h2><a href="', esc_url($url), '">아파트 청약 일정 보기</a></h2>';
	if ($lead !== null) {
		echo '<p>', esc_html($lead), '</p>';
		$notices = blog_home_schedule_notices($block['html'], $now->format('Y-m-d'));
		if ($notices) {
			printf('<p class="bm-home-notices-title" id="bm-home-notices-title">가까운 접수 일정 <span>청약홈 · %s 확인</span></p>',
				esc_html(wp_date('n월 j일 H:i', (int) $block['checked'])));
			echo '<ul class="bm-home-notices" aria-labelledby="bm-home-notices-title">';
			foreach ($notices as $notice) {
				printf('<li><a href="%s">%s</a><span>%s · %s</span></li>',
					esc_url($url . '#' . $notice['id']), esc_html($notice['name']),
					esc_html($notice['dates']), esc_html($notice['label']));
			}
			echo '</ul>';
		}
	}
	$tools = [];
	foreach ([
		'housing-subscription-score' => ['청약 가점 계산기', '내 가점과 최근 당첨 가점 비교'],
		'loan-calculator' => ['대출 이자 계산기', '디딤돌·전세 금리 월 상환액'],
	] as $slug => [$title, $hint]) {
		$toolPage = blog_data_search_page($slug);
		if ($toolPage !== null) {
			$tools[] = sprintf(
				'<li><a href="%s"><strong>%s</strong> · %s</a></li>',
				esc_url(get_permalink($toolPage)),
				esc_html($title),
				esc_html($hint)
			);
		}
	}
	if ($tools) {
		echo '<ul class="bm-home-tools">', implode('', $tools), '</ul>'; // phpcs:ignore -- escaped above
	}
	echo '</section>';
}, 9);

// Core dates the posts front page by article edits only. Its schedule can change independently.
add_filter('wp_sitemaps_posts_show_on_front_entry', static function ($entry) {
	$block = blog_data_block('housing-schedule');
	if ($block !== null && (int) $block['changed'] > (int) strtotime($entry['lastmod'] ?? '')
		&& blog_current_schedule_lead($block) !== null && blog_data_search_page('housing-subscription-schedule') !== null) {
		$entry['lastmod'] = wp_date(DATE_W3C, (int) $block['changed']);
	}
	return $entry;
});

// A page's sitemap entry tells when its data last changed, not only when its text was edited.
add_filter('wp_sitemaps_posts_entry', function ($entry, $post) {
	if (!$post instanceof WP_Post || $post->post_type !== 'page'
		|| !function_exists('blog_page_data_blocks') || !blog_page_data_blocks($post)) {
		return $entry;
	}
	$changed = function_exists('blog_page_modified_timestamp')
		? blog_page_modified_timestamp($post)
		: (int) strtotime($post->post_modified_gmt . ' UTC');
	if ($changed > 0) {
		$entry['lastmod'] = wp_date(DATE_W3C, $changed);
	}
	return $entry;
}, 10, 2);
