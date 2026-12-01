#!/bin/bash
# Builds the tunnel (Tunnel/): the program that runs beside a Host, for each kind of machine, into
# Host/tunnel/, from where a version is staged with it; and the library the apps link, into
# Tunnel/dist/OrZenTunnel.xcframework. Neither is in git. Needs Go; the toolchain Tunnel/go.mod asks
# for is fetched by itself. With "host" only the programs, with "app" only the library; "derp" builds
# the relay for Host/scripts/install-derp.sh into Tunnel/dist/, the version the tunnel is built with.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SOURCE="$ROOT/Tunnel"
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH" GOTOOLCHAIN=auto GOFLAGS=-trimpath
WHAT="${1:-all}"

host_programs() {
  mkdir -p "$ROOT/Host/tunnel"
  local target os arch
  for target in darwin/arm64/darwin-arm64 linux/amd64/linux-x64 linux/arm64/linux-arm64; do
    IFS=/ read -r os arch name <<< "$target"
    (cd "$SOURCE" && CGO_ENABLED=0 GOOS="$os" GOARCH="$arch" go build -ldflags='-s -w' -o "$ROOT/Host/tunnel/orzen-tunnel-$name" ./cmd/orzen-tunnel)
  done
}

# One static library: the OS, its compiler target, and the SDK.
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
  local dist="$SOURCE/dist" work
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
}

# Tailscale's own relay; its module is fetched into a copy, not to change Tunnel/go.mod.
derp_program() {
  local work; work="$(mktemp -d)"
  trap 'rm -rf "$work"' RETURN
  cp "$SOURCE/go.mod" "$SOURCE/go.sum" "$work/"
  mkdir -p "$SOURCE/dist"
  (cd "$work" && GOFLAGS="-trimpath -mod=mod" CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags='-s -w' -o "$SOURCE/dist/derper-linux-x64" tailscale.com/cmd/derper)
}

case "$WHAT" in
  derp) derp_program ;;
  host) host_programs ;;
  app) app_library ;;
  all) host_programs; app_library ;;
  *) echo "usage: build-tunnel.sh [host|app|derp|all]" >&2; exit 64 ;;
esac
