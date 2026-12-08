#!/usr/bin/env bash
# The real desktop on the VM (compositor screenshot incl. wallpaper and other windows; real mouse and keyboard): desk.sh start | stop |
# shot <name> [dest dir] | move|click|rclick|dblclick|drag|key|type|... (see deskd.py). Coordinates are logical screen pixels.
source "$(dirname "$0")/common.sh"
cmd="${1:-}"; shift || true
case "$cmd" in
  start)
    lin_rsync -a "$LIN_TOOLS/deskd.py" "$(lin_target):$REMOTE/deskd.py"
    lin_ssh "pkill -f '[d]eskd.py'" || true
    lin_ssh "export XDG_RUNTIME_DIR=/run/user/\$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/\$(id -u)/bus; nohup python3 $REMOTE/deskd.py > /tmp/deskd.log 2>&1 & sleep 3; cat /tmp/deskd.log" ;;
  stop) lin_ssh "pkill -f '[d]eskd.py'" ;;
  shot)
    name="$1"; dest="${2:-$(results_dir desk)}"; mkdir -p "$dest"
    lin_ssh "python3 -c \"import socket;s=socket.socket(socket.AF_UNIX);s.connect('/tmp/deskd.sock');s.sendall(b'shot /tmp/desk-$name.png\n');print(s.makefile().readline())\""
    lin_rsync -a "$(lin_target):/tmp/desk-$name.png" "$dest/$name.png"; echo "$dest/$name.png" ;;
  *)
    [ "$cmd" = rclick ] && { cmd=click; set -- "$1" "$2" right; }
    lin_ssh "python3 -c \"import socket,sys;s=socket.socket(socket.AF_UNIX);s.connect('/tmp/deskd.sock');s.sendall(sys.argv[1].encode()+b'\n');print(s.makefile().readline().strip())\" '$cmd $*'" ;;
esac
