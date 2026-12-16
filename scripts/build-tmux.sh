#!/bin/bash
# Builds the tmux that ships inside HussHuss.app (I3): tmux with libevent, ncurses and utf8proc linked
# statically, so the binary needs only macOS's own libraries. Safe to run more than once: the result is
# cached and rebuilt only when this script changes.
#
# Usage: scripts/build-tmux.sh [--force]
# Output (git-ignored): vendor/tmux/dist/bin/tmux and vendor/tmux/dist/licenses/
#
# Needs only the Xcode command-line tools (clang, make, yacc) and curl: no Homebrew, no pkg-config.
# Runs as is on a GitHub Actions `macos-14` (arm64) runner:
#   - run: scripts/build-tmux.sh
# To cache it there, key actions/cache on this file's hash: path vendor/tmux, key tmux-${{ hashFiles('scripts/build-tmux.sh') }}.
#
# Terminfo: ncurses is built to read the system's database (/usr/share/terminfo, plus ~/.terminfo and
# $TERMINFO / $TERMINFO_DIRS as usual), so no terminfo files are bundled. macOS's database has
# xterm-256color and tmux-256color.

set -euo pipefail

# Pinned sources. The SHA-256 sums were checked against Homebrew's formulae, an independent source.
TMUX_VERSION=3.8a
TMUX_URL="https://github.com/tmux/tmux/releases/download/$TMUX_VERSION/tmux-$TMUX_VERSION.tar.gz"
TMUX_SHA256=fabf29af2d69e2760f3d07aed912f281907290a25ec4459e31e4b8cff154d0c9
LIBEVENT_VERSION=2.1.13-stable
LIBEVENT_URL="https://github.com/libevent/libevent/releases/download/release-$LIBEVENT_VERSION/libevent-$LIBEVENT_VERSION.tar.gz"
LIBEVENT_SHA256=f7e9383b8c0baa81b687e5b5eecc01beefaf1b19b64151d95ed61647fe7a315c
NCURSES_VERSION=6.6
NCURSES_URL="https://invisible-island.net/archives/ncurses/ncurses-$NCURSES_VERSION.tar.gz"
NCURSES_SHA256=355b4cbbed880b0381a04c46617b7656e362585d52e9cf84a67e2009b749ff11
UTF8PROC_VERSION=2.12.0
UTF8PROC_URL="https://github.com/JuliaStrings/utf8proc/archive/refs/tags/v$UTF8PROC_VERSION.tar.gz"
UTF8PROC_SHA256=f564011d38b2888d583d510b08e69ffa15aa117155db1b9b49ef1dfe1fa25111
# tmux's own advice on macOS since 3.7c: its calloc doesn't always zero memory (tmux issue 5385).
JEMALLOC_VERSION=5.4.0
JEMALLOC_URL="https://github.com/jemalloc/jemalloc/releases/download/$JEMALLOC_VERSION/jemalloc-$JEMALLOC_VERSION.tar.bz2"
JEMALLOC_SHA256=200776fac271093e7c2f21edd6d62657ecd2be578d9328633f2a86bfa6ef4f1d

ARCH=arm64                      # Apple Silicon only for now
export MACOSX_DEPLOYMENT_TARGET=13.0

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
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

key="$(shasum -a 256 "$SCRIPT" | cut -d' ' -f1)"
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
# Wide-character library only, no programs and no terminfo database: tmux reads the system's.
step ncurses ./configure --prefix="$PREFIX" CFLAGS="$FLAGS" \
  --enable-widec --without-shared --with-normal --without-debug --without-profile \
  --without-cxx --without-cxx-binding --without-ada --without-manpages --without-progs \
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

rm -rf "$DIST"
mkdir -p "$DIST/bin" "$DIST/licenses"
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
scripts/build-tmux.sh, with the libraries linked statically:

  tmux $TMUX_VERSION          $TMUX_URL          (ISC)
  libevent $LIBEVENT_VERSION  $LIBEVENT_URL  (3-clause BSD)
  ncurses $NCURSES_VERSION         $NCURSES_URL  (MIT-style)
  utf8proc $UTF8PROC_VERSION      $UTF8PROC_URL  (MIT, Unicode data license)
  jemalloc $JEMALLOC_VERSION      $JEMALLOC_URL  (2-clause BSD)

Their licenses are in this folder.
EOF
echo "$key" >"$STAMP"
echo "build-tmux: built $DIST/bin/tmux ($("$DIST/bin/tmux" -V), $ARCH, macOS $MACOSX_DEPLOYMENT_TARGET+)"
