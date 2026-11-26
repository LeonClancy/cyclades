#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
mkdir -p "$root/.demo"
dir="$(mktemp -d "$root/.demo/run.XXXXXXXX")"

git init --quiet --initial-branch=main "$dir/repo"
git init --quiet --bare --initial-branch=main "$dir/origin.git"
git -C "$dir/repo" config user.name "Cyclades Demo"
git -C "$dir/repo" config user.email "cyclades-demo@example.invalid"
git -C "$dir/repo" config commit.gpgsign false
git -C "$dir/repo" config core.hooksPath /dev/null
git -C "$dir/repo" remote add origin "$dir/origin.git"
printf '# Cyclades demo\n' > "$dir/repo/README.md"
git -C "$dir/repo" add README.md
git -C "$dir/repo" commit --quiet -m '建立 demo fixture'
printf '%s\n' "$dir/repo"
