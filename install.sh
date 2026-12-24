#!/bin/bash
# Installs HussHuss from its GitHub Releases:
#
#   curl -fsSL https://github.com/TriptSharma/HussHuss/releases/latest/download/install.sh | bash
#   curl -fsSL … | bash -s -- 0.2.0          # a given version
#   curl -fsSL … | bash -s -- --dry-run      # check and download, change nothing
#
# What it does, so you can check before piping it to bash:
#   1. Checks this is a Mac with Apple Silicon (the only build so far) on macOS 13 or later.
#   2. Finds the latest release with GitHub's API (no sign-in), unless you name a version.
#   3. Downloads HussHuss-<version>-mac-arm64.zip and SHA256SUMS with curl, and checks the zip's SHA-256.
#   4. Unpacks it with ditto and checks its (ad-hoc) code signature.
#   5. Installs HussHuss.app into /Applications if you can write there, else ~/Applications. An existing
#      copy is replaced only when HussHuss isn't running from it. It never uses sudo.
#   6. Removes the quarantine attribute only if the app has one. Files curl downloads don't, so macOS's
#      Gatekeeper doesn't ask about the app (docs/PLATFORMS.md §3.2).
#
# Options: [VERSION] [--dry-run] [--force] [--help]
#   --force   reinstall the same version, and replace a copy that still has agents running from it.
# Environment (mostly for testing):
#   HUSSHUSS_REPO         GitHub owner/repo (default below)
#   HUSSHUSS_VERSION      version to install, like the VERSION argument
#   HUSSHUSS_BASE_URL     folder holding the release's files (default: the release's GitHub download URL)
#   HUSSHUSS_API_URL      URL answering like GitHub's "latest release" API
#   HUSSHUSS_INSTALL_DIR  folder to install HussHuss.app into, instead of /Applications or ~/Applications
#
# Works with macOS's bash 3.2 and with zsh. Everything runs from main at the very end, so a download
# cut short runs nothing.

HUSSHUSS_REPO="${HUSSHUSS_REPO:-TriptSharma/HussHuss}"

set -euo pipefail

APP=HussHuss.app

say() { printf 'HussHuss: %s\n' "$*"; }
die() { printf 'HussHuss: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
Installs HussHuss from GitHub Releases into /Applications, or ~/Applications if that isn't writable.

Usage: install.sh [VERSION] [--dry-run] [--force]
  VERSION     the version to install, like 0.2.0 (default: the latest release)
  --dry-run   check, download and verify, but install nothing
  --force     reinstall the same version, or replace a copy agents still run from

Environment: HUSSHUSS_REPO, HUSSHUSS_VERSION, HUSSHUSS_BASE_URL, HUSSHUSS_API_URL, HUSSHUSS_INSTALL_DIR
(see the comment at the top of this script).
USAGE
}

# The platform, as <os>-<arch>, with a clear refusal for anything without a build yet.
detect_platform() {
  local os arch
  os="$(uname -s)"
  arch="$(uname -m)"
  case "$os" in
    Darwin) ;;
    Linux) die "Linux isn't supported yet, only macOS on Apple Silicon." ;;
    MINGW* | MSYS* | CYGWIN*) die "Windows isn't supported yet, only macOS on Apple Silicon." ;;
    *) die "$os isn't supported, only macOS on Apple Silicon." ;;
  esac
  # A shell running under Rosetta reports x86_64 on an Apple Silicon Mac.
  if [ "$arch" = x86_64 ] && [ "$(sysctl -n hw.optional.arm64 2>/dev/null || true)" = 1 ]; then arch=arm64; fi
  [ "$arch" = arm64 ] || die "HussHuss needs a Mac with Apple Silicon (M1 or later). Intel Macs aren't supported yet."
  local major
  major="$(sw_vers -productVersion | cut -d. -f1)"
  [ "$major" -ge 13 ] || die "HussHuss needs macOS 13 or later (this is $(sw_vers -productVersion))."
  PLATFORM=mac-arm64
}

# The latest release's version, from GitHub's API (60 requests an hour without signing in).
latest_version() {
  local url="${HUSSHUSS_API_URL:-https://api.github.com/repos/$HUSSHUSS_REPO/releases/latest}" json tag
  json="$(curl -fsSL --retry 3 -H 'Accept: application/vnd.github+json' "$url")" ||
    die "couldn't find the latest release at $url. Name a version instead: … | bash -s -- 0.1.0"
  tag="$(printf '%s\n' "$json" | sed -n 's/^[[:space:]]*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$tag" ] || die "the answer from $url has no tag_name."
  printf '%s\n' "$tag"
}

# Where HussHuss.app goes: the override; else where a writable copy already is; else /Applications if
# writable; else ~/Applications.
install_dir() {
  if [ -n "${HUSSHUSS_INSTALL_DIR:-}" ]; then printf '%s\n' "$HUSSHUSS_INSTALL_DIR"; return; fi
  if [ -d "/Applications/$APP" ] && [ -w /Applications ]; then echo /Applications; return; fi
  if [ -d "$HOME/Applications/$APP" ]; then echo "$HOME/Applications"; return; fi
  if [ -w /Applications ]; then echo /Applications; return; fi
  echo "$HOME/Applications"
}

# running <app path> <kind>: the command lines of processes started from that copy's executable.
# kind: window (the app itself) or agents (agentd's runners and MCP shims, which outlive the window).
running() {
  # The helpers' scripts are in app.asar or app.asar.unpacked, depending on the path the app passes.
  local exe="$1/Contents/MacOS/HussHuss" scripts="$1/Contents/Resources/"
  ps -axww -o args= 2>/dev/null | while IFS= read -r line; do
    case "$line" in
      "$exe $scripts"*/runner.js* | "$exe $scripts"*/mcp.js*) if [ "$2" = agents ]; then printf '%s\n' "$line"; fi ;;
      "$exe $scripts"*/agentd.js*) ;; # the new app replaces agentd on start, as it does any other build's
      "$exe" | "$exe "*) if [ "$2" = window ]; then printf '%s\n' "$line"; fi ;;
    esac
  done
}

# Temporary folders, global so the EXIT trap still sees them after main returns.
WORK="" STAGE=""
cleanup() {
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
  if [ -n "$STAGE" ]; then rm -rf "$STAGE"; fi
}

bundle_version() {
  /usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$1/Contents/Info.plist" 2>/dev/null || true
}

main() {
  local version="${HUSSHUSS_VERSION:-}" dry_run=0 force=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) dry_run=1 ;;
      --force) force=1 ;;
      -h | --help) usage; exit 0 ;;
      -*) die "unknown option $1 (try --help)" ;;
      *) version="$1" ;;
    esac
    shift
  done

  detect_platform
  command -v curl >/dev/null || die "curl is missing."
  command -v ditto >/dev/null || die "ditto is missing (it comes with macOS)."

  if [ -z "$version" ]; then
    say "looking up the latest release of $HUSSHUSS_REPO"
    version="$(latest_version)"
  fi
  version="${version#v}"
  case "$version" in
    '' | *[!0-9A-Za-z.+-]*) die "'$version' doesn't look like a version." ;;
  esac

  local base="${HUSSHUSS_BASE_URL:-https://github.com/$HUSSHUSS_REPO/releases/download/v$version}"
  base="${base%/}"
  local zip="HussHuss-$version-$PLATFORM.zip"
  local dest
  dest="$(install_dir)"
  local target="$dest/$APP"

  if [ -d "$target" ] && [ "$force" = 0 ] && [ "$(bundle_version "$target")" = "$version" ] &&
    codesign --verify --deep --strict "$target" 2>/dev/null; then
    say "HussHuss $version is already installed in $dest. Use --force to reinstall it."
    say "open it with: open '$target'"
    exit 0
  fi

  # Downloads and unpacking go into a folder of our own, removed at the end.
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/husshuss-install.XXXXXX")"
  trap cleanup EXIT
  trap 'exit 130' INT TERM

  say "downloading HussHuss $version ($zip)"
  curl -fSL --retry 3 --progress-bar -o "$WORK/$zip" "$base/$zip" || die "couldn't download $base/$zip"
  curl -fsSL --retry 3 -o "$WORK/SHA256SUMS" "$base/SHA256SUMS" || die "couldn't download $base/SHA256SUMS"

  local expected actual
  expected="$(awk -v f="$zip" '$2 == f || $2 == "*" f { print $1; exit }' "$WORK/SHA256SUMS")"
  [ -n "$expected" ] || die "SHA256SUMS has no line for $zip."
  actual="$(shasum -a 256 "$WORK/$zip" | cut -d' ' -f1)"
  [ "$actual" = "$expected" ] || die "the SHA-256 of $zip is $actual, but SHA256SUMS says $expected. Nothing was installed."
  say "checksum OK ($actual)"

  if [ "$dry_run" = 1 ]; then
    ditto -x -k "$WORK/$zip" "$WORK/unpacked"
    [ -d "$WORK/unpacked/$APP" ] || die "$zip has no $APP inside."
    codesign --verify --deep --strict "$WORK/unpacked/$APP" || die "the app in $zip has a broken signature."
    say "dry run: the download is fine. Would install HussHuss $version to $target$([ -d "$target" ] && echo ", replacing HussHuss $(bundle_version "$target")")."
    exit 0
  fi

  # Unpack next to the destination, so moving it into place is a rename on the same disk.
  mkdir -p "$dest" || die "couldn't create $dest."
  [ -w "$dest" ] || die "can't write to $dest. Set HUSSHUSS_INSTALL_DIR to a folder you own, like ~/Applications."
  STAGE="$(mktemp -d "$dest/.husshuss-install.XXXXXX")"
  local stage="$STAGE"
  ditto -x -k "$WORK/$zip" "$stage/new"
  [ -d "$stage/new/$APP" ] || die "$zip has no $APP inside."
  codesign --verify --deep --strict "$stage/new/$APP" ||
    die "the app in $zip has a broken signature, so macOS would refuse it. Nothing was installed."
  if [ -n "$(xattr -p com.apple.quarantine "$stage/new/$APP" 2>/dev/null || true)" ]; then
    xattr -dr com.apple.quarantine "$stage/new/$APP"
    say "removed the quarantine attribute"
  fi

  local keep_old=""
  if [ -d "$target" ]; then
    if [ -n "$(running "$target" window)" ]; then
      die "HussHuss is running from $target. Quit it (HussHuss > Quit HussHuss) and run this again. Your agents keep running."
    fi
    local agents
    agents="$(running "$target" agents | grep -c . || true)"
    if [ "$agents" -gt 0 ]; then
      [ "$force" = 1 ] ||
        die "$agents agent process(es) still run from $target. Stop the agents in HussHuss first, or run again with --force: they keep running from the old copy, which is then kept beside the new one until you delete it."
      keep_old=1
    fi
    say "replacing HussHuss $(bundle_version "$target") in $dest"
    mv "$target" "$stage/old.app" || die "couldn't move the existing $target out of the way."
  fi
  if ! mv "$stage/new/$APP" "$target"; then
    [ -d "$stage/old.app" ] && mv "$stage/old.app" "$target"
    die "couldn't move the new app to $target. The old one is back in place."
  fi
  if [ -d "$stage/old.app" ]; then
    if [ -n "$keep_old" ]; then
      local old="$dest/.HussHuss-$(date +%Y%m%d%H%M%S).app"
      mv "$stage/old.app" "$old"
      say "the old copy is in $old, for the agents still running from it. Delete it once they've stopped."
    elif ! rm -rf "$stage/old.app" 2>/dev/null; then
      say "couldn't delete all of the old copy (another user's files?). It's left in $stage."
      STAGE=""
    fi
  fi

  say "installed HussHuss $version in $target"
  if [ -d "/Applications/$APP" ] && [ "$dest" != /Applications ] && [ -z "${HUSSHUSS_INSTALL_DIR:-}" ]; then
    say "note: there's another copy in /Applications, which this didn't change."
  fi
  say "open it with: open '$target'   (or from Launchpad / the Applications folder)"
}

main "$@"
