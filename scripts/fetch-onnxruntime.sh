#!/bin/bash
# Downloads and verifies prebuilt static ONNX Runtime frameworks for Apple platforms and combines
# them into OrZenKit/Vendor/onnxruntime.xcframework (ignored by git).
set -euo pipefail

root="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
version="1.30.0"
# Bump layout suffix when fixing framework packaging so existing checkouts auto-repair without manual deletion.
layout_stamp="${version}-3"
base_url="https://github.com/csukuangfj/onnxruntime-libs/releases/download/v${version}"
macos_zip="onnxruntime-macos-static-xcframework-${version}.xcframework.zip"
macos_sha="c8bc9147b56e6fe87593ae8cea57cfa84cce96e7759fb5d4d4b521a26fc96226"
ios_zip="onnxruntime-ios-static-xcframework-${version}.xcframework.zip"
ios_minimum="26.0"
ios_sha="8ea4e5d0534af8caf29e314d06e425dcc69bd7d24ab19c10fc0f15049fd664d9"

dest="$root/OrZenKit/Vendor/onnxruntime.xcframework"
stamp="$root/OrZenKit/Vendor/.ort-version"

has_broken_symlinks() {
  local link
  while IFS= read -r -d '' link; do
    [ -e "$link" ] || return 0
  done < <(find "$1/" -type l -print0 2>/dev/null)
  return 1
}

# Upstream macOS zip (v1.30.0, 2026-09-18) contains self-referential symlinks (Versions/A/A,
# Versions/A/Resources/Resources, Versions/A/Headers/Headers) that fail macOS strict codesign
# verification ("Too many levels of symbolic links").
prune_broken_symlinks() {
  local link
  while IFS= read -r -d '' link; do
    [ -e "$link" ] || rm -f "$link"
  done < <(find "$1/" -type l -print0 2>/dev/null)
}

clear_stale_derived_frameworks() {
  [ -d "$root/DerivedData.noindex" ] || return 0
  local fw
  while IFS= read -r -d '' fw; do
    rm -rf "$fw"
  done < <(find "$root/DerivedData.noindex" -maxdepth 7 -type d -name "onnxruntime.framework" -print0 2>/dev/null)
}

if [ -d "$dest" ] && [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$layout_stamp" ] && ! has_broken_symlinks "$dest"; then
  exit 0
fi

# Repair an already-extracted copy of the same version in place if only broken symlinks remain.
if [ -d "$dest" ] && [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$version" ]; then
  prune_broken_symlinks "$dest"
  if ! has_broken_symlinks "$dest"; then
    clear_stale_derived_frameworks
    printf '%s\n' "$layout_stamp" > "$stamp"
    echo "ONNX Runtime ${version} 框架符号链接已修复"
    exit 0
  fi
fi

cache="${ORZEN_ORT_CACHE_DIR:-$HOME/Library/Caches/orzen-ort/${version}}"
mkdir -p "$cache" "$root/OrZenKit/Vendor"

fetch_and_verify() {
  local name="$1" expected="$2"
  local file="$cache/$name"
  if [ -f "$file" ]; then
    local actual
    actual=$(shasum -a 256 "$file" | awk '{print $1}')
    if [ "$actual" = "$expected" ]; then
      return 0
    fi
    rm -f "$file"
  fi
  local tmp="${file}.part.$$"
  echo "正在下载 ONNX Runtime (${name})…"
  curl -fL --retry 3 -sS -o "$tmp" "${base_url}/${name}"
  local actual
  actual=$(shasum -a 256 "$tmp" | awk '{print $1}')
  if [ "$actual" != "$expected" ]; then
    rm -f "$tmp"
    echo "ONNX Runtime 校验失败：期望 ${expected}，实际 ${actual}" >&2
    exit 1
  fi
  mv "$tmp" "$file"
}

fetch_and_verify "$macos_zip" "$macos_sha"
fetch_and_verify "$ios_zip" "$ios_sha"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

unzip -q "$cache/$macos_zip" -d "$work/macos"
unzip -q "$cache/$ios_zip" -d "$work/ios"
prune_broken_symlinks "$work/macos"
prune_broken_symlinks "$work/ios"

# Xcode embeds the iOS slice as a dynamic framework linked for the app's iOS 26; the upstream
# Info.plist says 13.0, and App Store Connect rejects the upload for it ("does not support the
# minimum OS Version", 2026-12-15, 0.1.15).
for slice in ios-arm64 ios-arm64_x86_64-simulator; do
  plutil -replace MinimumOSVersion -string "$ios_minimum" "$work/ios/onnxruntime.xcframework/$slice/onnxruntime.framework/Info.plist"
done

staging="$work/onnxruntime.xcframework"
xcodebuild -create-xcframework \
  -framework "$work/macos/onnxruntime.xcframework/macos-arm64_x86_64/onnxruntime.framework" \
  -framework "$work/ios/onnxruntime.xcframework/ios-arm64/onnxruntime.framework" \
  -framework "$work/ios/onnxruntime.xcframework/ios-arm64_x86_64-simulator/onnxruntime.framework" \
  -output "$staging" >/dev/null

if has_broken_symlinks "$staging"; then
  echo "ONNX Runtime 框架仍存在无效符号链接" >&2
  exit 1
fi

rm -rf "$dest"
mv "$staging" "$dest"
clear_stale_derived_frameworks
printf '%s\n' "$layout_stamp" > "$stamp"
echo "ONNX Runtime ${version} 已就绪"
