#!/bin/bash
# Builds OrZen Host.app, the program the LaunchAgent runs (main.c says why), into the given path:
#   Host/macos/build-app.sh "<folder>/OrZen Host.app"
# It is signed with the Apple Development certificate because macOS keeps a grant for the signer
# and the identifier, so the user's answers outlast a rebuild; an ad-hoc signature is the hash of
# the build and changes with it. Inside the Mac app (scripts/embed-host.sh) it is signed as the app
# is: ORZEN_SIGN_IDENTITY names the identity ("-" ad hoc), ORZEN_SIGN_FLAGS the other options of
# codesign. The icon is the app's.
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPOSITORY="$(cd "$DIR/../.." && pwd)"
APP="$1"
NAME="OrZen Host"
HOST_DIR="$(cd "$DIR/.." && pwd)"
source "$HOST_DIR/bin/identity.sh"
IDENTIFIER="$(identity ORZEN_HOST_ID)"
MINIMUM="26.0"
# Every request names the service itself; this line says where it came from.
PURPOSE="OrZen 里的智能体发起了这个请求。"
PURPOSES=(
  NSAppleEventsUsageDescription NSSystemAdministrationUsageDescription
  NSDesktopFolderUsageDescription NSDocumentsFolderUsageDescription NSDownloadsFolderUsageDescription
  NSNetworkVolumesUsageDescription NSRemovableVolumesUsageDescription NSFileProviderDomainUsageDescription
  NSPhotoLibraryUsageDescription NSCameraUsageDescription NSMicrophoneUsageDescription
  NSSpeechRecognitionUsageDescription NSContactsUsageDescription
  NSCalendarsUsageDescription NSCalendarsFullAccessUsageDescription
  NSRemindersUsageDescription NSRemindersFullAccessUsageDescription
  NSLocationUsageDescription NSLocationWhenInUseUsageDescription NSBluetoothAlwaysUsageDescription
)

IDENTITY="${ORZEN_SIGN_IDENTITY:-$(/usr/bin/security find-identity -v -p codesigning | /usr/bin/awk '/"Apple Development: / { print $2; exit }')}"
if [[ -z "$IDENTITY" ]]; then
  echo "需要 Apple Development 签名证书" >&2
  exit 69
fi

PARTIAL="$(/usr/bin/mktemp)"
trap '/bin/rm -f "$PARTIAL"' EXIT
/bin/rm -rf "$APP"
CONTENTS="$APP/Contents"
/bin/mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"

/usr/bin/xcrun clang -O2 -Wall -Werror -mmacosx-version-min="$MINIMUM" -Wl,-no_adhoc_codesign -o "$CONTENTS/MacOS/$NAME" "$DIR/main.c"
/usr/bin/xcrun actool "$REPOSITORY/OrZenShared/AppIcon.icon" --compile "$CONTENTS/Resources" --platform macosx \
  --minimum-deployment-target "$MINIMUM" --app-icon AppIcon --output-partial-info-plist "$PARTIAL" >/dev/null

INFO="$CONTENTS/Info.plist"
/usr/bin/plutil -create xml1 "$INFO"
info() { /usr/bin/plutil -insert "$1" -string "$2" "$INFO"; }
info CFBundleIdentifier "$IDENTIFIER"
info CFBundleName "$NAME"
info CFBundleDisplayName "$NAME"
info CFBundleExecutable "$NAME"
info CFBundlePackageType APPL
info CFBundleVersion 1
info CFBundleShortVersionString 1.0
info CFBundleIconFile AppIcon
info CFBundleIconName AppIcon
info LSMinimumSystemVersion "$MINIMUM"
for key in "${PURPOSES[@]}"; do info "$key" "$PURPOSE"; done

# shellcheck disable=SC2086
/usr/bin/codesign --force ${ORZEN_SIGN_FLAGS:---timestamp=none} --sign "$IDENTITY" "$APP"
/usr/bin/codesign --verify --strict "$APP"
