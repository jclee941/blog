#!/bin/bash
# Daily WordPress backup (CronJob "blog-backup", mariadb image): a consistent InnoDB dump of the
# wordpress database plus a tar of wp-content, written to the blog-backup claim as
# /backup/wordpress/<UTC timestamp>/{db.sql.gz,wp-content.tar.gz,SHA256SUMS}. A set is renamed into
# place only when complete; the newest 7 complete sets are kept.
# Restore: stop WordPress (scale to 0), `gunzip -c db.sql.gz | mariadb -h blog-db -u root -p` and
# untar wp-content.tar.gz into an empty wp-content volume as UID/GID 33, then scale back up.
set -euo pipefail
umask 077

keep=7
root=/backup/wordpress
stamp=$(date -u +%Y%m%dT%H%M%SZ)
partial="$root/.partial-$stamp"

mkdir -p "$root"
rm -rf "$root"/.partial-*
mkdir "$partial"

# Client options file keeps the password off the command line.
printf '[client]\nhost=%s\nport=%s\nuser=%s\npassword="%s"\n' "$DB_HOST" "$DB_PORT" "$DB_USER" \
	"$(cat "$DB_PASSWORD_FILE")" >/tmp/client.cnf

# kube-router adds a new pod's IP to the NetworkPolicy sets only after the container has started;
# until then every connection to MariaDB fails (error 2002). Wait, bounded, for the server to answer.
for attempt in $(seq 1 60); do
	mariadb-admin --defaults-extra-file=/tmp/client.cnf --connect-timeout=3 ping >/dev/null 2>&1 && break
	if [ "$attempt" = 60 ]; then
		echo "backup: MariaDB at $DB_HOST:$DB_PORT unreachable after 60 attempts" >&2
		exit 1
	fi
	sleep 1
done

mariadb-dump --defaults-extra-file=/tmp/client.cnf --single-transaction --quick --routines \
	--triggers --events --databases "$DB_NAME" | gzip -6 >"$partial/db.sql.gz"
rm -f /tmp/client.cnf

tar --create --gzip --file "$partial/wp-content.tar.gz" --directory /wp-content \
	--exclude=./cache --exclude=./upgrade --exclude=./mu-plugins .

(cd "$partial" && sha256sum db.sql.gz wp-content.tar.gz >SHA256SUMS)
mv "$partial" "$root/$stamp"
echo "backup: wrote $root/$stamp ($(du -sh "$root/$stamp" | cut -f1))"

find "$root" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' | sort | head -n "-$keep" |
	while read -r old; do
		rm -rf "${root:?}/$old"
		echo "backup: pruned $old"
	done
