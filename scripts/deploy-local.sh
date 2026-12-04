#!/usr/bin/env bash
# Build this fork's desktop app and swap it into /Applications.
#
#   scripts/deploy-local.sh              build, wait for Enter, replace the app
#   scripts/deploy-local.sh --skip-build replace the app with the newest build in release/
#   scripts/deploy-local.sh --yes        don't wait for Enter before replacing
#
# Run it from Terminal, not from inside T3 Code: quitting the app also ends any
# agent (and shell) running inside it. Inside T3 Code the script only builds.
set -euo pipefail

skip_build=0
assume_yes=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) skip_build=1 ;;
    --yes | -y) assume_yes=1 ;;
    -h | --help)
      sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script only deploys the macOS app." >&2
  exit 1
fi

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

case "$(uname -m)" in
  arm64) arch="arm64" ;;
  x86_64) arch="x64" ;;
  *)
    echo "Unsupported CPU architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

if [[ $skip_build -eq 0 ]]; then
  echo "==> Installing dependencies"
  pnpm install --frozen-lockfile
  echo "==> Building the $arch app (you can keep using T3 Code meanwhile)"
  build_started="$(date +%s)"
  pnpm "dist:desktop:dmg:$arch"
fi

zip_path="$(ls -t release/T3-Code-*-"$arch".zip 2>/dev/null | head -n 1 || true)"
if [[ -z "$zip_path" ]]; then
  echo "No release/T3-Code-*-$arch.zip found. Run without --skip-build first." >&2
  exit 1
fi
if [[ $skip_build -eq 0 ]] && (($(stat -f %m "$zip_path") < build_started)); then
  echo "The build did not produce a new zip; newest is $zip_path." >&2
  exit 1
fi

# head exits early, so unzip gets SIGPIPE; don't let pipefail treat that as an error.
app_name="$(
  set +o pipefail
  unzip -Z1 "$zip_path" | head -n 1
)"
app_name="${app_name%%/*}"
if [[ "$app_name" != *.app ]]; then
  echo "Unexpected zip layout in $zip_path (first entry: $app_name)." >&2
  exit 1
fi
app_label="${app_name%.app}"
target="/Applications/$app_name"

echo "==> Built: $zip_path ($app_name)"

if [[ -n "${T3CODE_THREAD_ID:-}" ]]; then
  echo
  echo "Running inside T3 Code, so the app was not replaced (quitting it would stop this script)."
  echo "When no task is running, open Terminal and run:"
  echo "  $repo_root/scripts/deploy-local.sh --skip-build"
  exit 0
fi

staging="$(mktemp -d)"
trap 'rm -rf "$staging"' EXIT
echo "==> Unpacking"
ditto -x -k "$zip_path" "$staging"

# macOS ties permissions to the code signature; a stable certificate keeps them across deploys.
identity="${T3CODE_LOCAL_SIGNING_IDENTITY:-T3 Code Local Signing}"
if security find-identity -v -p codesigning | grep -qF "\"$identity\""; then
  echo "==> Signing with \"$identity\""
  # codesign --deep covers Frameworks and helper apps, not loose binaries under Resources.
  find "$staging/$app_name/Contents/Resources" -type f \( -perm +111 -o -name '*.dylib' -o -name '*.node' \) -print0 |
    while IFS= read -r -d '' file; do
      if [[ "$(file -b "$file")" == *Mach-O* ]]; then
        codesign --force --sign "$identity" --preserve-metadata=entitlements "$file" 2>/dev/null ||
          echo "warning: could not sign ${file#"$staging/"}" >&2
      fi
    done
  codesign --force --deep --sign "$identity" --preserve-metadata=entitlements "$staging/$app_name"
  codesign --verify --deep --strict "$staging/$app_name"
else
  echo "warning: no \"$identity\" certificate, so macOS will ask for permissions again." >&2
  echo "         Run scripts/setup-local-signing.sh once to keep them across deploys." >&2
fi

if [[ $assume_yes -eq 0 ]]; then
  echo
  echo "Replacing the app quits T3 Code and interrupts any running tasks."
  read -r -p "Press Enter once nothing is running (Ctrl+C to cancel)... "
fi

is_running() {
  [[ "$(osascript -e "application \"$app_label\" is running")" == "true" ]]
}

if is_running; then
  echo "==> Quitting $app_label"
  osascript -e "quit app \"$app_label\""
  for _ in $(seq 1 60); do
    is_running || break
    sleep 0.5
  done
  if is_running; then
    echo "$app_label is still running; quit it yourself and rerun with --skip-build." >&2
    exit 1
  fi
fi

echo "==> Installing to $target"
rm -rf "$target"
mv "$staging/$app_name" "$target"
open "$target"
echo "==> Done. Threads and settings in ~/.t3 are untouched."
