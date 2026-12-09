#!/usr/bin/env bash
# Restores the VM's normal GNOME desktop session (Wayland, GDM) after it was lost, and keeps it restorable:
#   session.sh restore   enable GDM auto-login for the VM user, stop any hand-started headless gnome-shell/portals, restart GDM
#   session.sh xorg      the same, but GDM starts the Xorg session (WaylandEnable=false): the second environment for recording
#                        the display without the portal / PipeWire (X11 capturer); `restore` goes back to Wayland
#   session.sh status    which session runs (type, compositor, portals, deskd)
# sudo takes the account password from tooling/linux/vm.env (never written anywhere). After restore run `desk.sh start`.
source "$(dirname "$0")/common.sh"
cmd="${1:-status}"
case "$cmd" in
  status)
    lin_ssh 'loginctl list-sessions --no-legend; echo ---; ps -eo user,args | grep -E "[g]nome-shell( |$)|[x]dg-desktop-portal|[d]eskd.py" | cut -c1-140' ;;
  restore)
    user="${MELON_LINUX_USER:?}"
    lin_ssh "pkill -u \$(id -u) -f '[g]nome-shell --headless'; pkill -u \$(id -u) -f '[x]dg-desktop-portal'; pkill -u \$(id -u) -f '[d]eskd.py'; true"
    printf '%s\n' "$MELON_LINUX_PASSWORD" | lin_ssh "sudo -S -p '' bash -c '
      f=/etc/gdm3/custom.conf
      sed -i -E \"/^#?\\s*AutomaticLoginEnable\\s*=/d; /^#?\\s*AutomaticLogin\\s*=/d; /^#?\\s*WaylandEnable\\s*=/d\" \$f
      sed -i \"/^\\[daemon\\]/a AutomaticLoginEnable=true\nAutomaticLogin=$user\" \$f
      grep -A3 daemon \$f
      systemctl restart gdm3'" ;;
  xorg)
    user="${MELON_LINUX_USER:?}"
    lin_ssh "pkill -u \$(id -u) -f '[g]nome-shell --headless'; pkill -u \$(id -u) -f '[x]dg-desktop-portal'; pkill -u \$(id -u) -f '[d]eskd.py'; true"
    printf '%s\n' "$MELON_LINUX_PASSWORD" | lin_ssh "sudo -S -p '' bash -c '
      f=/etc/gdm3/custom.conf
      sed -i -E \"/^#?\\s*AutomaticLoginEnable\\s*=/d; /^#?\\s*AutomaticLogin\\s*=/d; /^#?\\s*WaylandEnable\\s*=/d\" \$f
      sed -i \"/^\\[daemon\\]/a AutomaticLoginEnable=true\nAutomaticLogin=$user\nWaylandEnable=false\" \$f
      grep -A4 daemon \$f
      systemctl restart gdm3'" ;;
  *) echo "usage: session.sh restore|xorg|status" >&2; exit 2 ;;
esac
