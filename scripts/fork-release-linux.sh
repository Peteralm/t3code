#!/usr/bin/env bash
# Fork: builds the linux-x64 CLI archive that SSH hosts download from the fork's
# GitHub release v<version>, and publishes it with its SHA256SUMS.
#
#   scripts/fork-release-linux.sh <version> [--publish]
#
# Runs on a Linux x64 host with node (engines.node), cargo, patchelf and
# libatomic1. The version must match the Windows installer built from the same
# commit (scripts/update-release-package-versions.ts sets both).
set -euo pipefail

version="${1:?usage: scripts/fork-release-linux.sh <version> [--publish]}"
publish="${2:-}"
repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"
node_version="$(sed -n 's/.*"node": *"\([0-9.]*\)".*/\1/p' package.json | head -1)"
# The single executable embeds the running node, so it must be engines.node exactly.
export PATH="$HOME/opt/node-v$node_version-linux-x64/bin:$HOME/.cargo/bin:$HOME/.local/bin:$PATH"
if [ "$(node -v)" != "v$node_version" ]; then
  echo "Need node v$node_version (engines.node) first on PATH, found $(node -v)." >&2
  echo "Unpack https://nodejs.org/dist/v$node_version/node-v$node_version-linux-x64.tar.xz into ~/opt." >&2
  exit 1
fi

npx -y -p vite-plus@1.4.0 vp i
# The build steps spawn vp themselves.
export PATH="$repo_root/node_modules/.bin:$PATH"
node scripts/update-release-package-versions.ts "$version"
vp run build:desktop:bundle
node scripts/apply-web-brand-assets.ts production apps/server/dist/client

cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml \
  --target x86_64-unknown-linux-gnu
monitor_dir="$(mktemp -d)"
trap 'rm -rf "$monitor_dir"' EXIT
mkdir -p "$monitor_dir/linux-x64"
cp native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor \
  "$monitor_dir/linux-x64/t3-resource-monitor"

node apps/server/scripts/cli.ts build-exe --verbose
rm -rf release-cli
node scripts/build-cli-archive.ts --platform linux --arch x64 --version "$version" \
  --resource-monitor-dir "$monitor_dir" --output-dir release-cli
node scripts/smoke-cli-archive.ts --archive release-cli/t3-"$version"-linux-x64.tar.gz \
  --expect-version "$version"
(cd release-cli && sha256sum t3-"$version"-linux-x64.tar.gz > SHA256SUMS && cat SHA256SUMS)

if [ "$publish" = "--publish" ]; then
  gh release create "v$version" --repo Peteralm/t3code --target "$(git rev-parse HEAD)" \
    --prerelease --title "Fork $version" \
    --notes "Fork server for SSH hosts. Built from $(git rev-parse --short HEAD)." \
    release-cli/t3-"$version"-linux-x64.tar.gz release-cli/SHA256SUMS
fi
