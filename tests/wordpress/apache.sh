#!/usr/bin/env bash
# Runs inside the WordPress Apache image for .cicd/wordpress-check.sh, with the pod's user, mounts
# and read-only root: starts Apache as the wordpress container does and asks it over loopback
#   1. how many workers it may run (mod_status scoreboard), which must be $1, the MaxRequestWorkers
#      of the mounted configuration, so no later include or image default overrides the bound;
#   2. through mod_php, whether each directive of the php.ini files $2... is in force as written
#      (the PHP CLI forces some of them, so only the web server can tell).
# The image entrypoint is skipped: it only copies WordPress core, which core.sh does in production.
set -euo pipefail
workers="$1"
shift

apache2-foreground >/tmp/apache.log 2>&1 &
cat >/var/www/html/blog-gate.php <<'PHP'
<?php
foreach ($_GET['ini'] ?? [] as $file) {
	foreach (parse_ini_file($file) as $key => $value) {
		if (ini_get($key) !== (string) $value) {
			printf("%s: %s = %s is in force as %s\n", $file, $key, $value, var_export(ini_get($key), true));
		}
	}
}
echo "checked\n";
PHP

fail() {
  echo "apache: $*" >&2
  cat /tmp/apache.log >&2
  exit 1
}

for _ in $(seq 300); do
  if status="$(curl -fsS 'http://127.0.0.1/server-status?auto' 2>/dev/null)"; then
    board="$(sed -n 's/^Scoreboard: //p' <<<"$status")"
    [ "${#board}" = "$workers" ] ||
      fail "runs up to ${#board} workers, the configuration says $workers"
    query=()
    for ini in "$@"; do query+=(--data-urlencode "ini[]=$ini"); done
    ini="$(curl -fsS --get "${query[@]}" 'http://127.0.0.1/blog-gate.php')" ||
      fail "PHP did not answer"
    [ "$ini" = checked ] || fail "$ini"
    css_want="$(sha256sum /var/www/html/wp-content/blog-assets/blog-magazine.css | awk '{print $1}')"
    css_got="$(curl -fsS 'http://127.0.0.1/wp-content/mu-plugins/blog-magazine.css' | sha256sum | awk '{print $1}')" ||
      fail "blog-magazine.css Alias did not answer"
    [ "$css_got" = "$css_want" ] ||
      fail "blog-magazine.css mismatch: served $css_got, expected $css_want"
    echo "apache: at most $workers workers; ${*:-no php.ini} in force"
    exit 0
  fi
  sleep 0.1
done
fail "did not answer on 127.0.0.1:80 within 30 s"
