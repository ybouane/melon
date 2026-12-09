#!/usr/bin/env bash
# launcher:linux — puts the deployed dev build into the VM's desktop: a menu entry (GNOME Activities search, app grid),
# an icon, and optionally a dock favourite, so the build can be started like an installed browser.
#   tooling/linux/launcher.sh [install|remove] [--favorite]        (MELON_LINUX_APP=<deployed name>, default melon)
# The entry runs $REMOTE/apps/melon/out/linux/chrome (the path the AppArmor profile of apparmor.sh covers, so the sandbox
# stays on), with its own browser profile (~/.config/melon-dev) and its own Core data (~/.local/share/melon-dev), apart from
# the test runs of run.sh and from an installed package. Nothing secret is written. StartupWMClass=melon matches the window's app id.
source "$(dirname "$0")/common.sh"
cmd="${1:-install}"; fav=""; [ "${2:-}" = "--favorite" ] && fav=1
APPNAME="${MELON_LINUX_APP:-melon}"
ICON_SRC="$OUT/stage/$APPNAME/out/linux/shell_ui/appicon.png"
[ -f "$ICON_SRC" ] || ICON_SRC="$REPO/apps/shell-ui/public/appicon.png"
case "$cmd" in
  install)
    [ -f "$ICON_SRC" ] || die "no icon (appicon.png) found"
    lin_ssh 'mkdir -p ~/.local/share/icons/hicolor/512x512/apps ~/.local/share/applications'
    lin_rsync -a "$ICON_SRC" "$(lin_target):.local/share/icons/hicolor/512x512/apps/melon.png"
    lin_ssh "bash -s" <<REMOTE_SH
set -e
APP='$REMOTE/apps/$APPNAME/out/linux/chrome'
[ -x "\$APP" ] || { echo "no deployed program at \$APP (run dev.sh first)"; exit 1; }
P="--user-data-dir=\$HOME/.config/melon-dev --melon-home=\$HOME/.local/share/melon-dev"
cat > ~/.local/share/applications/melon.desktop <<DESK
[Desktop Entry]
Version=1.0
Type=Application
Name=Melon
GenericName=Web Browser
Comment=The browser built around your projects (development build)
Exec=\$APP \$P %U
TryExec=\$APP
Terminal=false
Icon=\$HOME/.local/share/icons/hicolor/512x512/apps/melon.png
Categories=Network;WebBrowser;
StartupNotify=true
StartupWMClass=melon
Actions=new-window;new-private-window;

[Desktop Action new-window]
Name=New Window
Exec=\$APP \$P --melon-new-window

[Desktop Action new-private-window]
Name=New Private Window
Exec=\$APP \$P --melon-new-private-window
DESK
chmod 644 ~/.local/share/applications/melon.desktop
desktop-file-validate ~/.local/share/applications/melon.desktop 2>&1 || true
update-desktop-database ~/.local/share/applications 2>/dev/null || true
gtk-update-icon-cache -f -t ~/.local/share/icons/hicolor 2>/dev/null || true
if [ -n "$fav" ]; then
  export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/\$(id -u)/bus
  cur=\$(gsettings get org.gnome.shell favorite-apps)
  case "\$cur" in *melon.desktop*) ;; *) gsettings set org.gnome.shell favorite-apps "\$(echo "\$cur" | sed "s/]\$/, 'melon.desktop']/")" ;; esac
  gsettings get org.gnome.shell favorite-apps
fi
echo "installed ~/.local/share/applications/melon.desktop"
REMOTE_SH
    ;;
  remove)
    lin_ssh 'rm -f ~/.local/share/applications/melon.desktop ~/.local/share/icons/hicolor/512x512/apps/melon.png
      export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus
      gsettings set org.gnome.shell favorite-apps "$(gsettings get org.gnome.shell favorite-apps | sed "s/, .melon.desktop.//; s/.melon.desktop., //")" 2>/dev/null; echo removed' ;;
  *) echo "usage: launcher.sh [install|remove] [--favorite]" >&2; exit 2 ;;
esac
