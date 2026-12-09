#!/bin/sh
# One-time and repeatable WordPress bootstrap, run by the PostSync Job "blog-wp-setup" (wp-setup.yaml).
# Idempotent: every step checks state first. Opinionated defaults (theme, comments, permalinks,
# timezone, Site Kit activation) are applied once, recorded in option blog_setup_version, so later
# changes made in wp-admin are not reverted by the next sync. Categories, the publisher account and
# its application password are ensured on every run.
# No secret value is printed or passed on a command line: secrets are read from mounted files and
# passed on stdin or in 0600 files under $work.
set -eu
umask 077

cd /var/www/html
export HOME=/tmp WP_CLI_CACHE_DIR=/tmp/wp-cli-cache
admin=/run/secrets/blog-wp-admin
token_dir=/run/secrets/kubernetes
work=/tmp/handoff
mkdir -p "$work"

site_url=https://blog.jclee.me
wp_service=${WP_SERVICE_URL:-http://blog.blog.svc.cluster.local:8080}
kube_api=${KUBE_API:-https://kubernetes.default.svc}
namespace=${POD_NAMESPACE:?}
secret=blog-wp-publisher
publisher=publisher
app_name=blog-automation
setup_version=2
site_name="오늘의 온도"
tagline="청약 일정과 대출 금리, 생활경제 소식을 정리합니다"
old_site_name="오늘의 키워드"
old_tagline="오늘 많이 찾아본 검색어, 무슨 일인지 정리합니다"

log() { printf 'wp-setup: %s\n' "$*"; }

[ -d wp-content/themes ] || {
	log "wp-content is not populated yet (WordPress pod has not started); retrying"
	exit 1
}

log "waiting for the database"
attempt=0
until php -r '
	mysqli_report(MYSQLI_REPORT_OFF);
	[$host, $port] = array_pad(explode(":", getenv("WORDPRESS_DB_HOST")), 2, "3306");
	$password = trim(file_get_contents(getenv("WORDPRESS_DB_PASSWORD_FILE")));
	exit(@mysqli_connect($host, getenv("WORDPRESS_DB_USER"), $password, getenv("WORDPRESS_DB_NAME"), (int) $port) ? 0 : 1);
'; do
	attempt=$((attempt + 1))
	[ "$attempt" -lt 60 ] || {
		log "database not reachable after 300s"
		exit 1
	}
	sleep 5
done

if wp core is-installed; then
	log "core already installed"
else
	log "installing core"
	# --prompt reads the values from stdin in synopsis order: admin_user, admin_password, admin_email.
	printf '%s\n%s\n%s\n' "$(cat "$admin/WP_ADMIN_USER")" "$(cat "$admin/WP_ADMIN_PASSWORD")" \
		"$(cat "$admin/WP_ADMIN_EMAIL")" |
		wp core install --url="$site_url" --title="$site_name" --locale=ko_KR --skip-email \
			--prompt=admin_user,admin_password,admin_email >/dev/null
	# Remove the generated sample post and page so the new blog starts empty.
	for id in 1 2; do
		if wp post exists "$id" >/dev/null 2>&1; then wp post delete "$id" --force >/dev/null; fi
	done
	# The default category is created before the Korean language pack exists.
	wp term update category 1 --name="미분류" >/dev/null
	log "core installed"
fi

wp language core is-installed ko_KR || wp language core install ko_KR

wp theme is-installed generatepress || wp theme install generatepress
wp plugin is-installed google-site-kit || wp plugin install google-site-kit
wp language theme is-installed generatepress ko_KR || wp language theme install generatepress ko_KR
wp language plugin is-installed google-site-kit ko_KR || wp language plugin install google-site-kit ko_KR

if [ "$(wp option get blog_setup_version 2>/dev/null || true)" != "$setup_version" ]; then
	log "applying first-run defaults"
	wp site switch-language ko_KR
	wp option update blogdescription "$tagline"
	wp option update timezone_string Asia/Seoul
	wp option update default_comment_status closed
	wp option update default_ping_status closed
	wp option update default_pingback_flag 0
	wp rewrite structure '/%postname%/'
	wp theme activate generatepress
	wp plugin activate google-site-kit
	wp eval '
		update_option("widget_block", [
			2 => ["content" => "<!-- wp:search {\"label\":\"검색\",\"showLabel\":true,\"placeholder\":\"검색어를 입력하세요\",\"buttonText\":\"검색\"} /-->"],
			3 => ["content" => "<!-- wp:group --><div class=\"wp-block-group\"><!-- wp:heading --><h2 class=\"wp-block-heading\">최근 글</h2><!-- /wp:heading --><!-- wp:latest-posts /--></div><!-- /wp:group -->"],
			4 => ["content" => "<!-- wp:group --><div class=\"wp-block-group\"><!-- wp:heading --><h2 class=\"wp-block-heading\">카테고리</h2><!-- /wp:heading --><!-- wp:categories /--></div><!-- /wp:group -->"],
			"_multiwidget" => 1,
		]);
		$sidebars = get_option("sidebars_widgets", []);
		if (!is_array($sidebars)) {
			$sidebars = [];
		}
		$sidebars["wp_inactive_widgets"] = [];
		$sidebars["sidebar-1"] = ["block-2", "block-3", "block-4"];
		$sidebars["sidebar-2"] = [];
		$sidebars["array_version"] = 3;
		update_option("sidebars_widgets", $sidebars);
	'
	wp option update blog_setup_version "$setup_version" --autoload=no
fi

current_tagline=$(wp option get blogdescription 2>/dev/null || true)
case "$current_tagline" in
"" | "Just another WordPress site" | "또 다른 워드프레스 사이트" | "$old_tagline" | "지금 가장 뜨거운 이야기를 차분하게 정리합니다")
	wp option update blogdescription "$tagline"
	log "updated blogdescription"
	;;
esac

# The site was renamed from "오늘의 키워드"; only the old name is replaced, so a title set in wp-admin stays.
[ "$(wp option get blogname)" != "$old_site_name" ] || wp option update blogname "$site_name" >/dev/null

# WordPress's English default date format ("November 17, 2026") reads wrong in Korean; only that
# default is replaced, so a format chosen in wp-admin stays.
[ "$(wp option get date_format)" != "F j, Y" ] || wp option update date_format "Y년 n월 j일" >/dev/null

# The Contact page takes inquiries as comments; every comment waits for approval so an inquiry is
# never published on its own.
wp option update comment_moderation 1 >/dev/null

# The optional third argument is the category description: search engines and link previews show it
# for the category archive (blog-hardening.php), and the theme prints it under the archive title.
# It is rewritten only when it differs, so the repository owns the text of the visible categories.
ensure_category() {
	if ! wp term get category "$1" --by=slug --field=term_id >/dev/null 2>&1; then
		wp term create category "$2" --slug="$1" --porcelain >/dev/null
		log "created category $1"
	fi
	[ -n "${3:-}" ] || return 0
	if [ "$(wp term get category "$1" --by=slug --field=description)" != "$3" ]; then
		wp term update category "$(wp term get category "$1" --by=slug --field=term_id)" \
			--description="$3" >/dev/null
		log "updated description of category $1"
	fi
}
ensure_category developer-tools "개발 도구"
ensure_category server-operation "서버 운영"
ensure_category automation "작업 자동화"
ensure_category trends "트렌드"
ensure_category entertainment "연예" "화제가 된 방송, 영화, 음악과 연예계 소식을 배경부터 차분하게 정리합니다."
ensure_category sports "스포츠" "경기 결과와 이적, 대회 소식을 맥락과 함께 알기 쉽게 정리합니다."
ensure_category economy "경제" "주택 청약·분양과 대출 금리, 부동산 세금, 물가와 생활금융 변화를 실용 정보 중심으로 정리합니다."
ensure_category society "사회" "연금·정년·근로 기준과 복지 지원금 등 생활에 직접 닿는 제도 변화를 공식 자료와 함께 정리합니다."
ensure_category tech "IT·과학" "새로운 기술과 서비스, 과학 연구 소식을 어렵지 않게 풀어 정리합니다."
ensure_category life "생활·문화" "날씨, 여행, 음식, 문화 행사처럼 일상과 맞닿은 이야기를 정리합니다."
ensure_category digest "하루 정리" "하루 동안 올라온 글을 저녁마다 한 편으로 묶어 정리합니다."

# Review pages (AdSense): About, Contact, Privacy policy. Bodies are the page-*.html files next to
# this script. A page is created when missing; one this script manages (meta _blog_managed) or the
# draft that WordPress itself creates for the privacy policy is rewritten from the file whenever it
# differs, so edits belong in the repository. A page of the same slug created by hand is left alone.
# A page that already matches is not saved: a save moves its modified time, which is its date in the
# sitemap, and announces its address to IndexNow, so both would report a change on every sync.
cat >"$work/page-state.php" <<'PHP'
<?php
// Prints "same" when saving the file again would store nothing new. The title and the body pass
// through the filters of a save first, so the answer holds whatever those filters do here: WP-CLI
// switches the markup filter (kses) off, which is why a page is stored exactly as its file.
[$id, $file, $title, $comments] = $args;
$post = get_post((int) $id);
$saved = static fn (string $field, string $value): string => (string) wp_unslash(sanitize_post_field($field, wp_slash($value), (int) $id, 'db'));
$same = $post instanceof WP_Post
	&& $post->post_status === 'publish'
	&& $post->comment_status === $comments
	&& $post->post_title === $saved('post_title', $title)
	&& $post->post_content === $saved('post_content', (string) file_get_contents($file));
echo $same ? 'same' : 'differs';
PHP
ensure_page() {
	slug=$1
	title=$2
	comments=${3:-closed}
	file=/scripts/page-$slug.html
	# Drafts are invisible to an anonymous query, so the lookup runs as the admin account.
	id=$(wp --user="$(cat "$admin/WP_ADMIN_USER")" post list --post_type=page --name="$slug" \
		--post_status=any --field=ID | head -n 1)
	if [ -z "$id" ]; then
		id=$(wp post create "$file" --post_type=page --post_status=publish --post_title="$title" \
			--post_name="$slug" --comment_status="$comments" --porcelain)
		wp post meta update "$id" _blog_managed 1 >/dev/null
		log "created page $slug"
	elif [ "$(wp post meta get "$id" _blog_managed 2>/dev/null || true)" = 1 ] ||
		[ "$(wp post get "$id" --field=post_status)" = draft ]; then
		if [ "$(wp eval-file "$work/page-state.php" "$id" "$file" "$title" "$comments")" != same ]; then
			wp post update "$id" "$file" --post_status=publish --post_title="$title" \
				--comment_status="$comments" >/dev/null
			wp post meta update "$id" _blog_managed 1 >/dev/null
			log "updated page $slug"
		fi
	fi
}
ensure_page about "소개"
ensure_page subscribe "구독"
# Tools: the body is the explanation; blog-calculator.php adds the calculator above it and
# blog-opendata.php puts the worker's data blocks where the body says [blog_data name="..."].
ensure_page housing-subscription-schedule "아파트 청약 일정"
ensure_page loan-calculator "대출 이자 계산기"
ensure_page housing-subscription-score "청약 가점 계산기"
ensure_page contact "문의" open
ensure_page privacy-policy "개인정보처리방침"
wp option update wp_page_for_privacy_policy "$(wp post list --post_type=page --name=privacy-policy --field=ID | head -n 1)" >/dev/null

# Menus: the header menu (home + categories that have posts) and the footer menu (review pages).
# Created when missing and assigned to a location only while that location is empty; items that are
# missing are added, nothing an admin added is removed. The header order is set on every run: home,
# the sections by post count, the tools (subscription schedule, calculators), the subscribe page.
cat >"$work/menus.php" <<'PHP'
<?php
function blog_menu(string $name, string $location): int {
	$menu = wp_get_nav_menu_object($name);
	$id = $menu ? (int) $menu->term_id : (int) wp_create_nav_menu($name);
	$locations = get_nav_menu_locations();
	if (empty($locations[$location])) {
		$locations[$location] = $id;
		set_theme_mod('nav_menu_locations', $locations);
	}
	return $id;
}
function blog_menu_item(int $menu, array $item): void {
	foreach (wp_get_nav_menu_items($menu) ?: [] as $existing) {
		$sameObject = $existing->object === $item['object'] && (int) $existing->object_id === $item['object_id'];
		$sameLink = $item['object'] === 'custom' && $existing->url === $item['menu-item-url'];
		if ($sameObject || $sameLink) {
			return;
		}
	}
	wp_update_nav_menu_item($menu, 0, $item + ['menu-item-status' => 'publish']);
}
// Items are only ever appended, so a section that got its first post later would sit behind the
// subscribe page. $keys lists the wanted order ("object:id", or the URL of a custom link); an item
// that is not listed stays behind the listed ones.
function blog_menu_order(int $menu, array $keys): void {
	$items = wp_get_nav_menu_items($menu) ?: [];
	$rank = static function (object $item) use ($keys): int {
		$found = array_search($item->object === 'custom' ? $item->url : $item->object . ':' . $item->object_id, $keys, true);
		return $found === false ? count($keys) : $found;
	};
	usort($items, static fn (object $a, object $b): int => [$rank($a), $a->menu_order] <=> [$rank($b), $b->menu_order]);
	// wp_get_nav_menu_items() renumbers menu_order 1..n in what it returns, whatever is stored (the
	// stored values had gaps and ties: 0, 2, 4, 6, 6, 7, 8, 8, 9 on 2026-11-30). Comparing the
	// returned number left "unmoved" items on their old value next to moved ones on a new one, so a
	// new item landed among the sections. The stored value decides.
	foreach ($items as $position => $item) {
		if ((int) get_post_field('menu_order', (int) $item->ID) !== $position + 1) {
			wp_update_post(['ID' => (int) $item->ID, 'menu_order' => $position + 1]);
		}
	}
}
$main = blog_menu('메인', 'primary');
blog_menu_item($main, [
	'object' => 'custom',
	'object_id' => 0,
	'menu-item-type' => 'custom',
	'menu-item-title' => '홈',
	'menu-item-url' => home_url('/'),
]);
$order = [home_url('/')];
$hidden = blog_nav_hidden_category_ids();
foreach (wp_get_nav_menu_items($main) ?: [] as $existing) {
	if ($existing->object === 'category' && in_array((int) $existing->object_id, $hidden, true)) {
		wp_delete_post((int) $existing->ID, true);
	}
}
$terms = get_terms([
	'taxonomy' => 'category',
	'hide_empty' => true,
	'exclude' => $hidden,
	'orderby' => 'count',
	'order' => 'DESC',
]);
foreach (is_array($terms) ? $terms : [] as $term) {
	blog_menu_item($main, [
		'object' => 'category',
		'object_id' => (int) $term->term_id,
		'menu-item-type' => 'taxonomy',
		'menu-item-object' => 'category',
		'menu-item-object-id' => (int) $term->term_id,
	]);
	$order[] = 'category:' . (int) $term->term_id;
}
foreach (['housing-subscription-schedule', 'housing-subscription-score', 'loan-calculator', 'subscribe'] as $slug) {
	$page = get_page_by_path($slug);
	if ($page instanceof WP_Post) {
		blog_menu_item($main, [
			'object' => 'page',
			'object_id' => (int) $page->ID,
			'menu-item-type' => 'post_type',
			'menu-item-object' => 'page',
			'menu-item-object-id' => (int) $page->ID,
		]);
		$order[] = 'page:' . (int) $page->ID;
	}
}
blog_menu_order($main, $order);
$subscribe = get_page_by_path('subscribe');
$footer = blog_menu('푸터', 'bm_footer');
// The footer has its own subscribe column, so the page this script once listed here is taken out.
foreach (wp_get_nav_menu_items($footer) ?: [] as $existing) {
	if ($subscribe instanceof WP_Post && $existing->object === 'page' && (int) $existing->object_id === (int) $subscribe->ID) {
		wp_delete_post((int) $existing->ID, true);
	}
}
foreach (['about', 'contact', 'privacy-policy'] as $slug) {
	$page = get_page_by_path($slug);
	if ($page instanceof WP_Post) {
		blog_menu_item($footer, [
			'object' => 'page',
			'object_id' => (int) $page->ID,
			'menu-item-type' => 'post_type',
			'menu-item-object' => 'page',
			'menu-item-object-id' => (int) $page->ID,
		]);
	}
}
PHP
wp eval-file "$work/menus.php"

if ! wp user get "$publisher" --field=ID >/dev/null 2>&1; then
	# No --user_pass: WordPress generates a random login password that is never shown (--porcelain
	# prints only the ID). The account is used only through its application password.
	wp user create "$publisher" "publisher@blog.jclee.me" --role=author --display_name=JCLEE \
		--porcelain >/dev/null
	log "created user $publisher"
fi
wp user set-role "$publisher" author >/dev/null

# --- application password, stored in Secret $secret through the Kubernetes API ---
printf 'Authorization: Bearer %s\n' "$(cat "$token_dir/token")" >"$work/kube-auth"
secret_url="$kube_api/api/v1/namespaces/$namespace/secrets/$secret"

# The stored credential is kept only if it still authenticates against the REST API.
stored_valid=false
status=$(curl -sS -o "$work/secret.json" -w '%{http_code}' --cacert "$token_dir/ca.crt" \
	-H "@$work/kube-auth" "$secret_url")
case "$status" in
200)
	if php -r '
		$s = json_decode(file_get_contents($argv[1]), true);
		$u = base64_decode($s["data"]["WP_USER"] ?? "");
		$p = base64_decode($s["data"]["WP_APP_PASSWORD"] ?? "");
		if ($u === "" || $p === "") exit(1);
		file_put_contents($argv[2], "Authorization: Basic " . base64_encode("$u:$p") . "\n");
	' "$work/secret.json" "$work/wp-auth"; then
		code=$(curl -sS -o /dev/null -w '%{http_code}' -H "@$work/wp-auth" \
			-H "Host: ${site_url#https://}" -H 'X-Forwarded-Proto: https' \
			"$wp_service/?rest_route=/wp/v2/users/me")
		[ "$code" = 200 ] && stored_valid=true
		log "stored publisher credential check: HTTP $code"
	fi
	;;
404) log "Secret $secret does not exist yet" ;;
*)
	log "reading Secret $secret failed: HTTP $status"
	exit 1
	;;
esac
rm -f "$work/secret.json" "$work/wp-auth"

if [ "$stored_valid" = true ]; then
	log "publisher application password is valid; nothing to rotate"
else
	# Older passwords are revoked only after the new one is stored, so a failed store never
	# leaves the Secret holding a revoked credential.
	old_uuids=$(wp user application-password list "$publisher" --name="$app_name" --field=uuid)
	wp user application-password create "$publisher" "$app_name" --porcelain >"$work/app-password"
	php -r '
		$body = [
			"apiVersion" => "v1",
			"kind" => "Secret",
			"metadata" => [
				"name" => $argv[2],
				"namespace" => $argv[3],
				"labels" => ["app.kubernetes.io/part-of" => "blog", "app.kubernetes.io/managed-by" => "wp-setup"],
			],
			"type" => "Opaque",
			"data" => [
				"WP_USER" => base64_encode($argv[4]),
				"WP_APP_PASSWORD" => base64_encode(trim(file_get_contents($argv[1]))),
			],
		];
		// apply-patch+yaml is parsed as YAML 1.1, which rejects the \/ escape json_encode emits by default.
		file_put_contents($argv[5], json_encode($body, JSON_UNESCAPED_SLASHES));
	' "$work/app-password" "$secret" "$namespace" "$publisher" "$work/secret-apply.json"
	rm -f "$work/app-password"
	# Server-side apply: creates or replaces the Secret; no last-applied annotation copies the data.
	status=$(curl -sS -o "$work/apply-result.json" -w '%{http_code}' --cacert "$token_dir/ca.crt" \
		-H "@$work/kube-auth" -X PATCH -H 'Content-Type: application/apply-patch+yaml' \
		--data-binary "@$work/secret-apply.json" "$secret_url?fieldManager=wp-setup&force=true")
	rm -f "$work/secret-apply.json"
	case "$status" in
	2??) ;;
	*)
		# Only the reason and the failing field paths: a Status message may quote submitted values.
		log "storing Secret $secret failed: HTTP $status $(php -r '
			$s = json_decode((string) file_get_contents($argv[1]), true);
			if (!is_array($s)) { echo "(non-JSON response)"; exit; }
			$fields = array_map(fn($c) => $c["field"] ?? "?", $s["details"]["causes"] ?? []);
			echo ($s["reason"] ?? "?"), " ", implode(",", $fields);
		' "$work/apply-result.json")"
		rm -f "$work/apply-result.json" "$work/kube-auth"
		exit 1
		;;
	esac
	rm -f "$work/apply-result.json"
	for uuid in $old_uuids; do
		wp user application-password delete "$publisher" "$uuid" >/dev/null
	done
	log "stored a new publisher application password in Secret $secret"
fi
rm -f "$work/kube-auth"
log "done"
