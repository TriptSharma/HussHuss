#!/bin/bash
# Builds the tmux that ships inside HussHuss.app (I3): tmux with libevent, ncurses, utf8proc and jemalloc
# linked statically, so the binary needs only macOS's own libraries, plus the terminfo entries it needs.
# Safe to run more than once: the result is cached and rebuilt only when this script or
# scripts/tmux-sources.sh (the pinned sources) changes.
#
# Usage: scripts/build-tmux.sh [--force]
# Output (git-ignored): vendor/tmux/dist/{bin/tmux,terminfo/,terminfo-extended/,licenses/}, copied to Contents/Resources/.
#
# Needs only the Xcode command-line tools (clang, make, yacc) and curl: no Homebrew, no pkg-config.
# Runs as is on a GitHub Actions `macos-14` (arm64) runner:
#   - run: scripts/build-tmux.sh
# To cache it there: actions/cache with path vendor/tmux, key tmux-${{ hashFiles('scripts/build-tmux.sh', 'scripts/tmux-sources.sh') }}.
#
# Terminfo: the app ships its own terminal descriptions (tmux-sources.sh) and, with the bundled tmux, gives
# the tmux server and its panes TERMINFO_DIRS=<Resources/terminfo>::<Resources/terminfo-extended>
# (cleanEnvironment; the empty entry is the system's /usr/share/terminfo). ncurses can't be built to
# search them itself: the app's location isn't known at build time.
# - Resources/terminfo ($TERMINFO_ENTRIES, tmux-256color first) is compiled with macOS's own /usr/bin/tic,
#   in the classic format. Both macOS's ncurses 6.0, used by the shells and tools in the panes, and this
#   ncurses 6.6 read it. ncurses 6.6's tic would write the 256-colour entries in the extended-number
#   format (pairs#0x10000), which macOS's ncurses silently skips.
# - Resources/terminfo-extended ($TERMINFO_EXTENDED_ENTRIES) is compiled with this ncurses 6.6's own tic:
#   xterm-256color with its extended capabilities is too big for the classic format. It comes after the
#   system's folder, so it's used only where the system has no such entry.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Pinned versions, URLs and SHA-256 sums: shared with a later Linux build.
source "$ROOT/scripts/tmux-sources.sh"

ARCH=arm64                      # Apple Silicon only for now
export MACOSX_DEPLOYMENT_TARGET=13.0

SCRIPT="$ROOT/scripts/build-tmux.sh"
VENDOR="$ROOT/vendor/tmux"
DOWNLOADS="$VENDOR/downloads"   # verified tarballs, kept between runs
DIST="$VENDOR/dist"             # what electron-builder copies into the app
STAMP="$DIST/.stamp"

# Builds see only the system's tools, never Homebrew's libraries or pkg-config.
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
export PKG_CONFIG=false
unset CPPFLAGS LDFLAGS LIBS CFLAGS PKG_CONFIG_PATH TERMINFO TERMINFO_DIRS

[[ "$(uname -s)" == Darwin && "$(uname -m)" == "$ARCH" ]] || { echo "build-tmux: builds on $ARCH macOS only" >&2; exit 1; }
xcrun --find clang >/dev/null 2>&1 || { echo "build-tmux: install the Xcode command-line tools: xcode-select --install" >&2; exit 1; }

key="$(cat "$SCRIPT" "$ROOT/scripts/tmux-sources.sh" | shasum -a 256 | cut -d' ' -f1)"
if [[ "${1:-}" != --force && -x "$DIST/bin/tmux" && "$(cat "$STAMP" 2>/dev/null)" == "$key" ]]; then
  echo "build-tmux: up to date ($DIST/bin/tmux)"
  exit 0
fi

JOBS="$(sysctl -n hw.ncpu)"
# SDKROOT too, not only -isysroot in CFLAGS: configure runs the preprocessor without CFLAGS.
export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)" CC="$(xcrun --find clang)"
SDK="$SDKROOT"
FLAGS="-arch $ARCH -isysroot $SDK -mmacosx-version-min=$MACOSX_DEPLOYMENT_TARGET -O2"

# fetch <name> <url> <sha256>: downloads once, verifies every time, unpacks into $WORK/src/<name>.
fetch() {
  local name="$1" url="$2" sum="$3" file="$DOWNLOADS/${2##*/}"
  mkdir -p "$DOWNLOADS" "$WORK/src/$name"
  if [[ ! -f "$file" ]] || ! echo "$sum  $file" | shasum -a 256 -c - >/dev/null 2>&1; then
    echo "build-tmux: downloading $url"
    curl -fsSL --retry 3 -o "$file.part" "$url"
    mv "$file.part" "$file"
  fi
  if ! echo "$sum  $file" | shasum -a 256 -c - >/dev/null; then
    echo "build-tmux: SHA-256 mismatch for $file (expected $sum)" >&2
    rm -f "$file"
    exit 1
  fi
  tar -xf "$file" -C "$WORK/src/$name" --strip-components 1
}

# Sources and static libraries go in a fresh temporary folder, removed afterwards: libtool breaks on a
# path with spaces, like a checkout under ~/Library/Application Support.
WORK="$(mktemp -d /tmp/husshuss-tmux.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT
PREFIX="$WORK/prefix"
mkdir -p "$PREFIX/include" "$PREFIX/lib"
fetch tmux "$TMUX_URL" "$TMUX_SHA256"
fetch libevent "$LIBEVENT_URL" "$LIBEVENT_SHA256"
fetch ncurses "$NCURSES_URL" "$NCURSES_SHA256"
fetch utf8proc "$UTF8PROC_URL" "$UTF8PROC_SHA256"
fetch jemalloc "$JEMALLOC_URL" "$JEMALLOC_SHA256"

LOGS="$VENDOR/logs"
mkdir -p "$LOGS"
# step <name> <command...>: runs in $WORK/src/<name>, output in vendor/tmux/logs/<name>.log, shown on failure.
step() {
  local name="$1"; shift
  if ! (cd "$WORK/src/$name" && "$@") >>"$LOGS/$name.log" 2>&1; then
    tail -40 "$LOGS/$name.log" >&2
    echo "build-tmux: $name failed: $*; see $LOGS/$name.log" >&2
    exit 1
  fi
}
rm -f "$LOGS"/*.log
CPPFLAGS="-I$PREFIX/include"

echo "build-tmux: libevent $LIBEVENT_VERSION"
step libevent ./configure --prefix="$PREFIX" CFLAGS="$FLAGS" CPPFLAGS="$CPPFLAGS" \
  --disable-shared --enable-static --disable-openssl --disable-mbedtls --disable-samples \
  --disable-libevent-regress --disable-debug-mode
step libevent make -j"$JOBS"
step libevent make install

echo "build-tmux: ncurses $NCURSES_VERSION"
# Wide-character library, and its tic and infocmp for the build (not shipped); no terminfo database.
step ncurses ./configure --prefix="$PREFIX" CFLAGS="$FLAGS" \
  --enable-widec --without-shared --with-normal --without-debug --without-profile \
  --without-cxx --without-cxx-binding --without-ada --without-manpages \
  --without-tests --disable-db-install --without-pkg-config --enable-pc-files=no \
  --with-default-terminfo-dir=/usr/share/terminfo --with-terminfo-dirs=/usr/share/terminfo
step ncurses make -j"$JOBS"
step ncurses make install

echo "build-tmux: utf8proc $UTF8PROC_VERSION"
step utf8proc make -j"$JOBS" libutf8proc.a CC="$CC" CFLAGS="$FLAGS"
step utf8proc cp utf8proc.h "$PREFIX/include/"
step utf8proc cp libutf8proc.a "$PREFIX/lib/"

echo "build-tmux: jemalloc $JEMALLOC_VERSION"
step jemalloc ./configure --prefix="$PREFIX" CFLAGS="$FLAGS" --disable-cxx --disable-stats --disable-prof
step jemalloc make -j"$JOBS" build_lib_static
step jemalloc make install_include install_lib_static

echo "build-tmux: tmux $TMUX_VERSION"
# No pkg-config, so configure takes each library from these variables. $PREFIX/lib holds only static
# archives, so the linker can't pick a system or Homebrew dylib instead.
step tmux ./configure --prefix=/usr/local --enable-utf8proc --enable-jemalloc \
  CFLAGS="$FLAGS" CPPFLAGS="$CPPFLAGS -I$PREFIX/include/ncursesw" LDFLAGS="-arch $ARCH -L$PREFIX/lib" \
  LIBEVENT_CORE_CFLAGS=" " LIBEVENT_CORE_LIBS="-levent_core" \
  LIBNCURSESW_CFLAGS=" " LIBNCURSESW_LIBS="-lncursesw" \
  LIBUTF8PROC_CFLAGS=" " LIBUTF8PROC_LIBS="-lutf8proc" \
  JEMALLOC_CFLAGS=" " JEMALLOC_LIBS="-Wl,-force_load,$PREFIX/lib/libjemalloc.a"
# force_load: tmux calls only mallctl, so without it the linker would leave out the part of jemalloc
# that replaces the system allocator, the reason to have it.
step tmux make -j"$JOBS"

# Check the result before replacing the cached one: the right architecture, only system libraries.
BIN="$WORK/src/tmux/tmux"
lipo -archs "$BIN" | grep -qx "$ARCH" || { echo "build-tmux: $BIN is not $ARCH-only: $(lipo -archs "$BIN")" >&2; exit 1; }
if otool -L "$BIN" | tail -n +2 | awk '{print $1}' | grep -v '^/usr/lib/' | grep -v '^/System/Library/'; then
  echo "build-tmux: $BIN links the libraries above, outside the system" >&2
  exit 1
fi
otool -l "$BIN" | grep -A3 LC_BUILD_VERSION | grep -q "minos $MACOSX_DEPLOYMENT_TARGET" ||
  { echo "build-tmux: $BIN does not target macOS $MACOSX_DEPLOYMENT_TARGET" >&2; exit 1; }
"$BIN" -V | grep -qx "tmux $TMUX_VERSION" || { echo "build-tmux: $BIN -V says '$("$BIN" -V)'" >&2; exit 1; }

# The terminal descriptions, one tic call each (macOS's tic stops at the first entry it can't write).
DEFAULT_TERMINAL="$(awk '$1=="set" && $3=="default-terminal" {gsub(/"/, "", $4); print $4}' "$ROOT/config/tmux.conf")"
[[ " $TERMINFO_ENTRIES " == *" $DEFAULT_TERMINAL "* ]] ||
  { echo "build-tmux: config/tmux.conf's default-terminal '$DEFAULT_TERMINAL' isn't in TERMINFO_ENTRIES" >&2; exit 1; }
NCURSES_TIC="$WORK/src/ncurses/progs/tic" NCURSES_INFOCMP="$WORK/src/ncurses/progs/infocmp"
TERMINFO_OUT="$WORK/terminfo" TERMINFO_EXTENDED_OUT="$WORK/terminfo-extended"
mkdir -p "$TERMINFO_OUT" "$TERMINFO_EXTENDED_OUT"
# from <infocmp> <dirs> <entry>: the file infocmp read the entry from ("Reconstructed via infocmp from file: …").
from() { TERMINFO_DIRS="$2" "$1" -x "$3" 2>/dev/null | sed -n 's/^#.*from file: //p' | sed 's|/\./|/|'; }
for entry in $TERMINFO_ENTRIES; do
  step ncurses /usr/bin/tic -x -o "$TERMINFO_OUT" -e "$entry" misc/terminfo.src
  # Both ncurses read it from this folder, not the system's (which they fall back to).
  for infocmp in /usr/bin/infocmp "$NCURSES_INFOCMP"; do
    [[ "$(from "$infocmp" "$TERMINFO_OUT" "$entry")" == "$TERMINFO_OUT/"* ]] ||
      { echo "build-tmux: $infocmp doesn't read the bundled $entry" >&2; exit 1; }
  done
done
for entry in $TERMINFO_EXTENDED_ENTRIES; do
  step ncurses "$NCURSES_TIC" -x -o "$TERMINFO_EXTENDED_OUT" -e "$entry" misc/terminfo.src
  [[ "$(from "$NCURSES_INFOCMP" "$TERMINFO_EXTENDED_OUT" "$entry")" == "$TERMINFO_EXTENDED_OUT/"* ]] ||
    { echo "build-tmux: the bundled ncurses doesn't read the bundled $entry" >&2; exit 1; }
done

rm -rf "$DIST"
mkdir -p "$DIST/bin" "$DIST/licenses"
cp -R "$TERMINFO_OUT" "$DIST/terminfo"
cp -R "$TERMINFO_EXTENDED_OUT" "$DIST/terminfo-extended"
cp "$BIN" "$DIST/bin/tmux"
strip -x "$DIST/bin/tmux"
chmod 755 "$DIST/bin/tmux"
# Ad-hoc signed, as arm64 macOS requires of every binary; electron-builder signs it again with the app.
codesign --force --sign - "$DIST/bin/tmux"
cp "$WORK/src/tmux/COPYING" "$DIST/licenses/tmux-COPYING"
cp "$WORK/src/libevent/LICENSE" "$DIST/licenses/libevent-LICENSE"
cp "$WORK/src/ncurses/COPYING" "$DIST/licenses/ncurses-COPYING"
cp "$WORK/src/utf8proc/LICENSE.md" "$DIST/licenses/utf8proc-LICENSE.md"
cp "$WORK/src/jemalloc/COPYING" "$DIST/licenses/jemalloc-COPYING"
cat >"$DIST/licenses/README" <<EOF
HussHuss ships a tmux binary (Contents/Resources/bin/tmux) built from these sources by
scripts/build-tmux.sh, with the libraries linked statically, and terminal descriptions
(Contents/Resources/terminfo: $TERMINFO_ENTRIES; terminfo-extended: $TERMINFO_EXTENDED_ENTRIES)
compiled from ncurses's terminfo.src:

  tmux $TMUX_VERSION          $TMUX_URL          (ISC)
  libevent $LIBEVENT_VERSION  $LIBEVENT_URL  (3-clause BSD)
  ncurses $NCURSES_VERSION         $NCURSES_URL  (MIT-style)
  utf8proc $UTF8PROC_VERSION      $UTF8PROC_URL  (MIT, Unicode data license)
  jemalloc $JEMALLOC_VERSION      $JEMALLOC_URL  (2-clause BSD)

Their licenses are in this folder.
EOF
echo "$key" >"$STAMP"
echo "build-tmux: built $DIST/bin/tmux ($("$DIST/bin/tmux" -V), $ARCH, macOS $MACOSX_DEPLOYMENT_TARGET+)"
