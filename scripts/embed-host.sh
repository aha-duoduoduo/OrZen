#!/bin/bash
# The Mac app's last build phase (project.yml): puts the Host it carries into the app, signed as the
# app is, and the LaunchAgent that runs it (docs/host-in-app.md). The Host is
# scripts/build-host-bundle.sh's, which scripts/build-mac.sh runs first; built without it, the app
# carries no Host and uses one installed otherwise.
#   Contents/Resources/Host/node                       Node.js
#   Contents/Resources/Host/host/                      a staged runtime of the Host
#   Contents/Library/Helpers/OrZen Host.app            the program launchd runs (Host/macos/main.c)
#   Contents/Library/LaunchAgents/<ORZEN_HOST_ID>.plist  the agent SMAppService registers
set -euo pipefail
bundle="$SRCROOT/DerivedData.noindex/host-bundle"
contents="$TARGET_BUILD_DIR/$CONTENTS_FOLDER_PATH"
if [ ! -x "$bundle/node" ] || [ ! -d "$bundle/host" ]; then
  echo "warning: 没有打包好的 Host（scripts/build-host-bundle.sh），这次构建的 App 不带 Host"
  rm -rf "$contents/Resources/Host" "$contents/Library/Helpers" "$contents/Library/LaunchAgents"
  exit 0
fi

identity="${EXPANDED_CODE_SIGN_IDENTITY:-}"
[ -n "$identity" ] && [ "${CODE_SIGNING_ALLOWED:-YES}" = YES ] || identity=-
flags=(--force --options runtime)
# Notarization wants a secure timestamp; a development build does without the round trip.
if [[ "${EXPANDED_CODE_SIGN_IDENTITY_NAME:-}" == "Developer ID Application"* ]]; then flags+=(--timestamp); else flags+=(--timestamp=none); fi

# Only what changed is put in again: Xcode signs the app only when it has built something of its
# own, so a Host put in anew under an app not built again would break the app's seal. The stamp,
# this phase's declared output, tells Xcode to sign the app again when the Host changed.
stamp="$contents/Resources/Host/stamp"
here="$(cd "$(dirname "$0")" && pwd)"
key="$( { cat "$bundle/stamp" "$0" "$here/../Host/macos/build-app.sh" "$here/../Host/macos/main.c" "$here/../Host/macos/node.entitlements"
  find "$here/../OrZenShared/AppIcon.icon" -type f | sort | xargs cat
  echo "$identity ${flags[*]} $ORZEN_HOST_ID $ORZEN_HOST_FOLDER $PRODUCT_BUNDLE_IDENTIFIER"; } | shasum | cut -c1-16)"
[ -f "$stamp" ] && [ "$(cat "$stamp")" = "$key" ] && exit 0
rm -f "$stamp"

mkdir -p "$contents/Resources/Host" "$contents/Library/Helpers" "$contents/Library/LaunchAgents"
rsync -a --delete "$bundle/host/" "$contents/Resources/Host/host/"
rsync -a "$bundle/node" "$contents/Resources/Host/node"
codesign "${flags[@]}" --entitlements "$SRCROOT/Host/macos/node.entitlements" --sign "$identity" "$contents/Resources/Host/node"
for program in "$contents/Resources/Host/host/tunnel/"orzen-tunnel-darwin-*; do
  [ -f "$program" ] && codesign "${flags[@]}" --sign "$identity" "$program"
done
ORZEN_SIGN_IDENTITY="$identity" ORZEN_SIGN_FLAGS="${flags[*]:1}" "$SRCROOT/Host/macos/build-app.sh" "$contents/Library/Helpers/OrZen Host.app"

# launchd cannot read ~ or where the app is in a plist; main.c writes them out (~/, @app/).
plist="$contents/Library/LaunchAgents/$ORZEN_HOST_ID.plist"
support="~/Library/Application Support/$ORZEN_HOST_FOLDER"
rm -f "$plist"
/usr/bin/plutil -create xml1 "$plist"
add() { /usr/libexec/PlistBuddy -c "Add $1" "$plist" > /dev/null; }
add ":Label string $ORZEN_HOST_ID"
add ":BundleProgram string Contents/Library/Helpers/OrZen Host.app/Contents/MacOS/OrZen Host"
add ":AssociatedBundleIdentifiers array"
add ":AssociatedBundleIdentifiers:0 string $PRODUCT_BUNDLE_IDENTIFIER"
add ":ProgramArguments array"
index=0
for argument in "OrZen Host" "@app/Resources/Host/node" --disable-warning=ExperimentalWarning \
  "$support/runtime/launcher/launcher.ts" --root "$support/runtime"; do
  add ":ProgramArguments:$index string $argument"; index=$((index + 1))
done
add ":EnvironmentVariables dict"
add ":EnvironmentVariables:ORZEN_NODE_BIN string @app/Resources/Host/node"
add ":EnvironmentVariables:ORZEN_UPDATE_SOURCE string @app/Resources/Host/host"
add ":EnvironmentVariables:ORZEN_DATA_DIR string $support"
add ":EnvironmentVariables:ORZEN_LOG_DIR string ~/Library/Logs/$ORZEN_HOST_FOLDER"
add ":EnvironmentVariables:ORZEN_BIND_ADDRESS string 0.0.0.0"
add ":EnvironmentVariables:ORZEN_DEFAULT_CWD string ~/Documents"
add ":RunAtLoad bool true"
add ":KeepAlive bool true"
# As Host/scripts/install-launch-agent.sh says why.
add ":ProcessType string Interactive"
add ":ThrottleInterval integer 5"
add ":ExitTimeOut integer 90"
echo "$key" > "$stamp"
