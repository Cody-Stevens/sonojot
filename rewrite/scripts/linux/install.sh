#!/usr/bin/env bash
# Build and install SonoJot on Linux from this checkout. Run again after
# pulling to upgrade.
#
#   Arch, Omarchy, Manjaro, EndeavourOS  builds and installs a pacman package
#   Debian, Ubuntu, Linux Mint, Pop!_OS  builds and installs a .deb
#   Fedora, RHEL-family                  builds and installs an .rpm
#
# Options:
#   --deps     install only what a downloaded AppImage needs at run time
#              (clipboard tools and FUSE 2), then stop
#   --dry-run  print the commands instead of running them
#   --help     show this text
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
rewrite="$(realpath "$here/../..")"
dry_run=0
deps_only=0

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; }

for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    --deps) deps_only=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
  esac
done

run() {
  if [ "$dry_run" = 1 ]; then
    printf '+'; printf ' %q' "$@"; printf '\n'
  else
    "$@"
  fi
}

# Root runs package managers directly (containers); everyone else uses sudo.
sudo_run() {
  if [ "$(id -u)" = 0 ]; then run "$@"; else run sudo "$@"; fi
}

die() { echo "$*" >&2; exit 1; }

# The distribution family from /etc/os-release (ID, then ID_LIKE).
family() {
  local id="" like=""
  if [ -r /etc/os-release ]; then
    # shellcheck disable=SC1091
    id="$(. /etc/os-release; echo "${ID:-}")"
    # shellcheck disable=SC1091
    like="$(. /etc/os-release; echo "${ID_LIKE:-}")"
  fi
  for name in $id $like; do
    case "$name" in
      arch|archarm|manjaro|endeavouros|cachyos|garuda) echo arch; return ;;
      debian|ubuntu|linuxmint|pop|elementary|zorin|neon|kali|raspbian) echo debian; return ;;
      fedora|rhel|centos|rocky|almalinux|nobara|ultramarine) echo fedora; return ;;
      opensuse*|suse|sles) echo suse; return ;;
    esac
  done
  # Unrecognised IDs: go by the package manager on PATH.
  if command -v pacman >/dev/null; then echo arch
  elif command -v apt-get >/dev/null; then echo debian
  elif command -v dnf >/dev/null; then echo fedora
  elif command -v zypper >/dev/null; then echo suse
  else echo unknown
  fi
}

# Node.js 20 or newer and npm build the interface; distributions often ship
# older ones, so ask for a current release instead of guessing a repository.
require_node() {
  local major
  major="$(node --version 2>/dev/null | sed -n 's/^v\([0-9]*\).*/\1/p' || true)"
  if [ -z "$major" ] || [ "$major" -lt 20 ] || ! command -v npm >/dev/null; then
    [ "$dry_run" = 1 ] && { echo "# would stop here: Node.js 20 or newer with npm is missing" >&2; return; }
    die "Building SonoJot needs Node.js 20 or newer with npm (found: $(node --version 2>/dev/null || echo none)).
Install a current release from https://nodejs.org (or with nvm), then run this script again."
  fi
}

# Rust through rustup; the distribution's own rustc is often too old.
require_rust() {
  if cargo --version >/dev/null 2>&1; then return; fi
  if command -v rustup >/dev/null; then
    run rustup default stable
    return
  fi
  [ "$dry_run" = 1 ] && { echo "# would stop here: Rust (cargo) is missing" >&2; return; }
  die "Building SonoJot needs Rust. Install it with rustup (https://rustup.rs), open a new terminal, then run this script again."
}

# Tauri writes bundles under CARGO_TARGET_DIR when it is set.
bundle_dir() {
  local target="${CARGO_TARGET_DIR:-$rewrite/src-tauri/target}"
  echo "$target/release/bundle/$1"
}

version() { sed -n 's/^  "version": "\([^"]*\)".*/\1/p' "$rewrite/package.json" | head -1; }

build_bundle() {
  require_node
  require_rust
  cd "$rewrite"
  run npm ci --no-audit --no-fund
  run npx tauri build --bundles "$1"
}

session_hint() {
  cat <<'EOF'

Installed. Start SonoJot from the app launcher or run `SonoJot`.
Setup downloads a speech model. How the dictation shortcut and automatic
paste work depends on the desktop:
  - Hyprland: SonoJot binds the shortcut and pastes for you.
  - X11 sessions (GNOME on Xorg, Cinnamon, MATE, Xfce, KDE on X11): the
    shortcut works everywhere and SonoJot pastes for you.
  - KDE Plasma or GNOME 48+ on Wayland: the desktop asks you to confirm the
    shortcut. Text is copied; press Ctrl+V to paste.
  - Other Wayland desktops: add a keyboard shortcut in the desktop's settings
    that runs `SonoJot --shortcut toggle`. Text is copied; press Ctrl+V.
GNOME needs the AppIndicator extension to show the tray icon (Ubuntu has it;
on Fedora install gnome-shell-extension-appindicator).
EOF
}

case "$(family)" in
  arch)
    command -v pacman >/dev/null || die "pacman was not found."
    # Runtime and build dependencies. --needed skips anything already installed.
    extra=()
    [ "${XDG_SESSION_TYPE:-}" = x11 ] && extra+=(xclip)
    if [ "$deps_only" = 1 ]; then
      sudo_run pacman -S --needed --noconfirm wl-clipboard xclip fuse2
      exit 0
    fi
    sudo_run pacman -S --needed --noconfirm \
      base-devel rustup nodejs npm libarchive \
      webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg alsa-lib \
      pipewire-alsa wl-clipboard hicolor-icon-theme "${extra[@]}"
    require_rust
    package_dir="$rewrite/packaging/arch"
    cd "$package_dir"
    run makepkg -sif --noconfirm
    run rm -rf "$package_dir/src" "$package_dir/pkg"
    session_hint
    ;;

  debian)
    command -v apt-get >/dev/null || die "apt-get was not found."
    # FUSE 2 for AppImages: renamed libfuse2t64 in Ubuntu 24.04 and Debian 13.
    fuse=libfuse2
    if apt-cache show libfuse2t64 >/dev/null 2>&1; then fuse=libfuse2t64; fi
    if [ "$deps_only" = 1 ]; then
      sudo_run apt-get update
      sudo_run apt-get install -y wl-clipboard xclip "$fuse"
      exit 0
    fi
    if ! apt-cache show libwebkit2gtk-4.1-dev >/dev/null 2>&1; then
      die "This release has no WebKitGTK 4.1 (libwebkit2gtk-4.1-dev). SonoJot needs Ubuntu 22.04,
Debian 12, Linux Mint 21 or newer. Use the AppImage from https://sonojot.com/#install instead."
    fi
    sudo_run apt-get update
    sudo_run apt-get install -y \
      build-essential curl wget file pkg-config \
      libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev \
      librsvg2-dev libssl-dev libasound2-dev libxdo-dev patchelf \
      wl-clipboard xclip
    build_bundle deb
    deb="$(bundle_dir deb)/SonoJot_$(version)_amd64.deb"
    [ "$dry_run" = 1 ] || [ -f "$deb" ] || die "Tauri did not produce $deb."
    # apt installs the package's dependencies too (dpkg -i would not).
    sudo_run apt-get install -y "$deb"
    session_hint
    ;;

  fedora)
    command -v dnf >/dev/null || die "dnf was not found."
    if [ "$deps_only" = 1 ]; then
      sudo_run dnf install -y wl-clipboard xclip fuse-libs
      exit 0
    fi
    sudo_run dnf install -y \
      gcc gcc-c++ make curl wget file pkgconf-pkg-config \
      webkit2gtk4.1-devel gtk3-devel libayatana-appindicator-gtk3-devel \
      librsvg2-devel openssl-devel alsa-lib-devel libxdo-devel \
      wl-clipboard xclip
    build_bundle rpm
    rpm_file="$(bundle_dir rpm)/SonoJot-$(version | tr '-' '~')-1.x86_64.rpm"
    if [ "$dry_run" = 0 ] && [ ! -f "$rpm_file" ]; then
      rpm_file="$(ls -t "$(bundle_dir rpm)"/SonoJot-*.x86_64.rpm 2>/dev/null | head -1)"
    fi
    [ "$dry_run" = 1 ] || [ -f "$rpm_file" ] || die "Tauri did not produce an .rpm."
    sudo_run dnf install -y "$rpm_file"
    session_hint
    ;;

  suse)
    if [ "$deps_only" = 1 ]; then
      sudo_run zypper --non-interactive install wl-clipboard xclip libfuse2
      exit 0
    fi
    die "Building on openSUSE is not scripted yet. Run this script with --deps, then use the
AppImage from https://sonojot.com/#install."
    ;;

  *)
    die "This distribution is not recognised. Use the AppImage from https://sonojot.com/#install;
it needs FUSE 2 and wl-clipboard (Wayland) or xclip (X11)."
    ;;
esac
