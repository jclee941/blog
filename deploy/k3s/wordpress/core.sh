#!/bin/sh
# Init step (WordPress image, UID 33) for the wordpress StatefulSet and the wp-setup Job: copies core
# from the pinned image into the docroot emptyDir and seeds wp-content without overwriting anything.
# The image entrypoint would do the same, but as non-root its tar tries to chmod the volume roots it
# does not own and fails; copying entry by entry never touches the mount points themselves.
set -eu
src=/usr/src/wordpress
dst=/var/www/html

for entry in "$src"/* "$src"/.htaccess; do
	name=$(basename "$entry")
	[ "$name" = wp-content ] && continue
	rm -rf "${dst:?}/$name"
	cp -a "$entry" "$dst/$name"
done
# wp-config-docker.php reads every setting from WORDPRESS_* (and *_FILE) at runtime.
cp "$src/wp-config-docker.php" "$dst/wp-config.php"

# Default themes/plugins only where missing; existing (possibly updated) content is left alone.
mkdir -p "$dst/wp-content"
cp -R -n "$src/wp-content/." "$dst/wp-content/"
echo "core: copied WordPress $(sed -n "s/^\$wp_version = '\(.*\)';/\1/p" "$dst/wp-includes/version.php")"
