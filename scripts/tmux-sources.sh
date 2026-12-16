# The sources the bundled tmux is built from (I3), pinned with their SHA-256 sums. Sourced by
# scripts/build-tmux.sh (macOS), and meant for a Linux build script too (docs/PLATFORMS.md §4.2, §6).
# Changing this file makes build-tmux.sh rebuild.
# shellcheck shell=bash

# The SHA-256 sums were checked against Homebrew's formulae, an independent source.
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


# Terminal descriptions shipped with the app, compiled from ncurses's misc/terminfo.src (build-tmux.sh):
# - Resources/terminfo, searched before the system's: the TERM inside the panes (config/tmux.conf's
#   default-terminal) and its relatives, in the classic format every ncurses reads.
TERMINFO_ENTRIES="tmux-256color tmux screen-256color"
# - Resources/terminfo-extended, searched after the system's, so only where the system lacks them: entries
#   that only fit ncurses 6's extended format, which macOS's own ncurses can't read. Every macOS has
#   xterm-256color with these capabilities, so this is a fallback, not a replacement.
TERMINFO_EXTENDED_ENTRIES="xterm-256color"
