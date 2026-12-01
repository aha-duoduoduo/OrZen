#!/bin/bash
# Builds the Host the Mac app carries (docs/host-in-app.md) into DerivedData.noindex/host-bundle/:
#   node   Node.js for macOS on Apple silicon, the version Host/macos/node-version pins, checked by its hash
#   host/  a staged runtime of this checkout's Host (Host/scripts/stage-runtime.ts): its dependencies
#          installed, its tunnel's programs for every kind of machine, the identity
# It is built again only when what it is made of changed. Prints the folder.
#   scripts/build-host-bundle.sh
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/DerivedData.noindex/host-bundle"
cache="$HOME/Library/Caches/orzen-node"
read -r version sum < "$root/Host/macos/node-version"

# The tunnel's programs are built once and not kept in git; a worktree takes the main checkout's.
if [ ! -e "$root/Host/tunnel/orzen-tunnel-darwin-arm64" ]; then
  main="$(dirname "$(cd "$root" && git rev-parse --path-format=absolute --git-common-dir)")"
  if [ -e "$main/Host/tunnel/orzen-tunnel-darwin-arm64" ] && [ "$main" != "$root" ]; then ln -s "$main/Host/tunnel" "$root/Host/tunnel"
  else "$root/scripts/build-tunnel.sh" host >&2; fi
fi

# What it is made of, hashed in one go (git's own hashes, so a file changed and not committed counts).
stamp="$( (cd "$root" && git ls-files -co --exclude-standard -- Host Config/identity.xcconfig Host/macos/node-version \
  | grep -v -e '^Host/test/' -e '^Host/protocol/' -e '^Host/tunnel' | sort | git hash-object --stdin-paths; git hash-object Host/tunnel/*) | shasum | cut -c1-16)"
if [ -f "$out/stamp" ] && [ "$(cat "$out/stamp")" = "$stamp" ] && [ -x "$out/node" ] && [ -d "$out/host" ]; then echo "$out"; exit 0; fi

archive="$cache/node-v$version-darwin-arm64.tar.xz"
if [ ! -f "$archive" ] || [ "$(shasum -a 256 "$archive" | cut -d' ' -f1)" != "$sum" ]; then
  mkdir -p "$cache"
  curl -fsSL --retry 3 -o "$archive.part" "https://nodejs.org/dist/v$version/node-v$version-darwin-arm64.tar.xz"
  [ "$(shasum -a 256 "$archive.part" | cut -d' ' -f1)" = "$sum" ] || { echo "Node.js $version 的校验值不对" >&2; rm -f "$archive.part"; exit 1; }
  mv "$archive.part" "$archive"
fi

rm -rf "$out"; mkdir -p "$out"
tar -xJf "$archive" -C "$out" --strip-components 2 "node-v$version-darwin-arm64/bin/node"
staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
staged="$("$out/node" --disable-warning=ExperimentalWarning "$root/Host/scripts/stage-runtime.ts" --source "$root/Host" --root "$staging")"
mv "$staging/versions/$staged" "$out/host"
echo "$stamp" > "$out/stamp"
echo "$out"
