#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

branch="$(git rev-parse --abbrev-ref HEAD)"
if [ "$branch" != "main" ]; then
  echo "install-watch: must run from clean main checkout (current: $branch)" >&2
  exit 1
fi
if [ -n "$(git status --porcelain)" ]; then
  echo "install-watch: working tree is dirty; commit and merge before installing" >&2
  exit 1
fi

install_dir="${XDG_DATA_HOME:-$HOME/.local/share}/blog-auto-loop"
unit_dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$install_dir" "$unit_dir"

tmp_bundle="${install_dir}/watch.js.$$.tmp"
bun build "$repo_root/ops/auto-loop/cli.ts" --target=bun --outfile="$tmp_bundle"
chmod 0644 "$tmp_bundle"
mv -f "$tmp_bundle" "$install_dir/watch.js"
git rev-parse HEAD > "$install_dir/REVISION"

install -m 0644 "$repo_root/ops/auto-loop/blog-auto-loop-watch.service" "$unit_dir/blog-auto-loop-watch.service"
install -m 0644 "$repo_root/ops/auto-loop/blog-auto-loop-watch.timer" "$unit_dir/blog-auto-loop-watch.timer"

systemctl --user daemon-reload
systemctl --user enable --now blog-auto-loop-watch.timer
echo "installed watch.js ($(cat "$install_dir/REVISION")) and enabled blog-auto-loop-watch.timer"
