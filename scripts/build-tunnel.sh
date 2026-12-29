#!/bin/bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT/Tunnel"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH" GOTOOLCHAIN=auto GOFLAGS=-trimpath
WHAT="${1:-all}"
STAMP="$(cd "$ROOT" && files="$(git ls-files -co --exclude-standard -- Tunnel ':!:Tunnel/dist' | sort -u | grep -vxF -f <(git ls-files -d -- Tunnel; echo))" \
  && { echo "$files"; echo "$files" | git hash-object --stdin-paths; } | shasum | cut -c1-16)"
MAIN="$(dirname "$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir)")"

# current <folder> <mark>: the folder was built from these sources, as its mark says. A worktree
# takes a copy of the main checkout's folder when that was built from the same sources, and builds
# its own when not: built only when missing, the programs stayed at the Tailcat of their first
# build after go.mod moved on. A copy, not a link: the main checkout may build again meanwhile,
# and the relay is written into Tunnel/dist. Its mark is checked before and after copying.
current() {
  local folder="$1" mark="$1/$2" copy
  if [ -L "$ROOT/$folder" ]; then rm "$ROOT/$folder"; fi
  [ "$(cat "$ROOT/$mark" 2>/dev/null)" = "$STAMP" ] && return 0
  [ "$MAIN" != "$ROOT" ] && [ "$(cat "$MAIN/$mark" 2>/dev/null)" = "$STAMP" ] || return 1
  copy="$(mktemp -d)"
  if cp -Rc "$MAIN/$folder/" "$copy/" 2>/dev/null && [ "$(cat "$copy/$2" 2>/dev/null)" = "$STAMP" ] \
    && [ "$(cat "$MAIN/$mark" 2>/dev/null)" = "$STAMP" ]; then
    rm -rf "${ROOT:?}/$folder"
    mv "$copy" "$ROOT/$folder"
    return 0
  fi
  rm -rf "$copy"
  return 1
}

host_programs() {
  current Host/tunnel .source && return 0
  mkdir -p "$ROOT/Host/tunnel"
  rm -f "$ROOT/Host/tunnel/.source"
  local target os arch
  for target in darwin/arm64/darwin-arm64 linux/amd64/linux-x64 linux/arm64/linux-arm64; do
    IFS=/ read -r os arch name <<< "$target"
    (cd "$SOURCE" && CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -ldflags='-s -w' -o "$ROOT/Host/tunnel/orzen-tunnel-$name" ./cmd/orzen-tunnel)
  done
  echo "$STAMP" > "$ROOT/Host/tunnel/.source"
}

library() {
  local goos="$1" target="$2" sdk="$3" out="$4"
  local path; path="$(xcrun --sdk "$sdk" --show-sdk-path)"
  mkdir -p "$out"
  (cd "$SOURCE" && CGO_ENABLED=1 GOOS="$goos" GOARCH=arm64 \
    CC="$(xcrun --sdk "$sdk" --find clang)" \
    CGO_CFLAGS="-target $target -isysroot $path" CGO_LDFLAGS="-target $target -isysroot $path" \
    go build -buildmode=c-archive -ldflags='-s -w' -o "$out/libOrZenTunnel.a" ./capi)
  cat > "$out/module.modulemap" <<'MODULE'
module OrZenTunnel {
  header "libOrZenTunnel.h"
  export *
}
MODULE
  mkdir -p "$out/Headers"
  mv "$out/libOrZenTunnel.h" "$out/module.modulemap" "$out/Headers/"
}

app_library() {
  current Tunnel/dist .app-source && return 0
  local dist="$SOURCE/dist" work
  rm -f "$dist/.app-source"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' RETURN
  library darwin arm64-apple-macos26.0 macosx "$work/macos"
  library ios arm64-apple-ios26.0 iphoneos "$work/ios"
  library ios arm64-apple-ios26.0-simulator iphonesimulator "$work/simulator"
  rm -rf "$dist/OrZenTunnel.xcframework"
  mkdir -p "$dist"
  xcodebuild -create-xcframework \
    -library "$work/macos/libOrZenTunnel.a" -headers "$work/macos/Headers" \
    -library "$work/ios/libOrZenTunnel.a" -headers "$work/ios/Headers" \
    -library "$work/simulator/libOrZenTunnel.a" -headers "$work/simulator/Headers" \
    -output "$dist/OrZenTunnel.xcframework" >/dev/null
  echo "$STAMP" > "$dist/.app-source"
}

relay_packages() {
  local work dist="$SOURCE/dist/relay" target goarch arch module folder file
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' RETURN
  # go.mod replaces tailcat with the copy beside it, which the build here needs too.
  cp -R "$SOURCE/go.mod" "$SOURCE/go.sum" "$SOURCE/tailcat" "$work/"
  rm -rf "$dist"; mkdir -p "$dist"
  for target in amd64/x64 arm64/arm64; do
    IFS=/ read -r goarch arch <<< "$target"
    mkdir "$work/$arch"
    (cd "$work" && export GOFLAGS="-trimpath -mod=mod" CGO_ENABLED=0 GOOS=linux GOARCH="$goarch"
      go build -ldflags='-s -w' -o "$arch/derper" tailscale.com/cmd/derper
      go list -deps -f '{{with .Module}}{{.Path}} {{.Version}}|{{.Dir}}{{end}}' tailscale.com/cmd/derper | sort -u > modules
      echo "std|$(go env GOROOT)" >> modules
      while IFS='|' read -r module folder; do
        for file in "$folder"/LICENSE* "$folder"/COPYING* "$folder"/NOTICE*; do
          [ -f "$file" ] && printf '==== %s\n\n%s\n\n' "${module/#std/Go}" "$(cat "$file")"
        done || true
      done < modules > "$arch/LICENSES.txt")
    COPYFILE_DISABLE=1 tar --no-xattrs --uid 0 --gid 0 --uname root --gname root -czf "$dist/OrZen-Relay-linux-$arch.tar.gz" -C "$work/$arch" derper LICENSES.txt
  done
  cp "$SOURCE/install-relay.sh" "$dist/"
}

case "$WHAT" in
  relay) relay_packages ;;
  host) host_programs ;;
  app) app_library ;;
  all) host_programs; app_library ;;
  *) echo "usage: build-tunnel.sh [host|app|relay|all]" >&2; exit 64 ;;
esac
