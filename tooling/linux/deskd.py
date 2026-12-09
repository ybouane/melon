#!/usr/bin/env python3
"""Test aid for the Linux VM: a real-desktop screenshot and real pointer/keyboard input on GNOME (Mutter's ScreenCast and
RemoteDesktop D-Bus APIs, the ones the xdg-desktop-portal uses; no prompt when called directly). Runs on the VM, keeps one
session, and answers lines on a unix socket (tooling/linux/desk.sh talks to it):
  shot <png>            what the compositor shows: every window, the wallpaper, the cursor
  move X Y | click X Y [left|right|middle] | dblclick X Y | down X Y | up | drag X1 Y1 X2 Y2 | scroll X Y DY
  key <name> [mods]     a key by name (Return, Escape, Tab, a, F11, Left...) with mods "ctrl+shift+alt+super"
  type <text>           types text
  size                  prints the stream's size
Coordinates are logical pixels of the monitor."""
import os, socket, subprocess, sys, time
import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

SOCK = os.environ.get("DESKD_SOCK", "/tmp/deskd.sock")
bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)

def proxy(name, path, iface):
    return Gio.DBusProxy.new_sync(bus, Gio.DBusProxyFlags.NONE, None, name, path, iface, None)

rd = proxy("org.gnome.Mutter.RemoteDesktop", "/org/gnome/Mutter/RemoteDesktop", "org.gnome.Mutter.RemoteDesktop")
rd_path = rd.call_sync("CreateSession", None, 0, -1, None).unpack()[0]
rds = proxy("org.gnome.Mutter.RemoteDesktop", rd_path, "org.gnome.Mutter.RemoteDesktop.Session")
sid = rds.get_cached_property("SessionId").unpack()
sc = proxy("org.gnome.Mutter.ScreenCast", "/org/gnome/Mutter/ScreenCast", "org.gnome.Mutter.ScreenCast")
sc_path = sc.call_sync("CreateSession", GLib.Variant("(a{sv})", ({"remote-desktop-session-id": GLib.Variant("s", sid)},)), 0, -1, None).unpack()[0]
scs = proxy("org.gnome.Mutter.ScreenCast", sc_path, "org.gnome.Mutter.ScreenCast.Session")
stream_path = scs.call_sync("RecordMonitor", GLib.Variant("(sa{sv})", ("", {"cursor-mode": GLib.Variant("u", 1)})), 0, -1, None).unpack()[0]
stream = proxy("org.gnome.Mutter.ScreenCast", stream_path, "org.gnome.Mutter.ScreenCast.Stream")
node = []
def on_signal(proxy_, sender, signal, params):
    if signal == "PipeWireStreamAdded":
        node.append(params.unpack()[0])
stream.connect("g-signal", on_signal)
rds.call_sync("Start", None, 0, -1, None)
ctx = GLib.MainContext.default()
t0 = time.time()
while not node and time.time() - t0 < 10:
    ctx.iteration(False); time.sleep(0.02)
NODE = node[0]
BTN = {"left": 0x110, "right": 0x111, "middle": 0x112}

def call(method, *args):
    fmt = {"NotifyPointerMotionAbsolute": "(sdd)", "NotifyPointerButton": "(ib)", "NotifyKeyboardKeysym": "(ub)", "NotifyPointerAxisDiscrete": "(ui)", "NotifyPointerAxis": "(ddu)", "NotifyKeyboardKeycode": "(ub)"}[method]
    rds.call_sync(method, GLib.Variant(fmt, args), 0, -1, None)
    ctx.iteration(False)

def move(x, y): call("NotifyPointerMotionAbsolute", stream_path, float(x), float(y)); time.sleep(0.05)
def button(name, down): call("NotifyPointerButton", BTN[name], down)
def click(x, y, name="left", n=1):
    move(x, y); time.sleep(0.1)
    for _ in range(n):
        button(name, True); time.sleep(0.05); button(name, False); time.sleep(0.08)

KEYSYMS = {"Return": 0xff0d, "Enter": 0xff0d, "Escape": 0xff1b, "Tab": 0xff09, "BackSpace": 0xff08, "Backspace": 0xff08, "Delete": 0xffff,
           "Left": 0xff51, "Up": 0xff52, "Right": 0xff53, "Down": 0xff54, "Home": 0xff50, "End": 0xff57, "Page_Up": 0xff55, "Page_Down": 0xff56,
           "space": 0x20, "super": 0xffeb, "Super": 0xffeb}
for i in range(1, 13): KEYSYMS["F%d" % i] = 0xffbd + i
MODS = {"ctrl": 0xffe3, "shift": 0xffe1, "alt": 0xffe9, "super": 0xffeb}
def sym(name):
    if name in KEYSYMS: return KEYSYMS[name]
    if len(name) == 1: return ord(name)
    raise ValueError(name)
def key(name, mods=""):
    ms = [MODS[m] for m in mods.split("+") if m]
    for m in ms: call("NotifyKeyboardKeysym", m, True)
    s = sym(name); call("NotifyKeyboardKeysym", s, True); time.sleep(0.03); call("NotifyKeyboardKeysym", s, False)
    for m in reversed(ms): call("NotifyKeyboardKeysym", m, False)
    time.sleep(0.1)

def shot(path):
    tmp = path + ".part.png"
    # The stream delivers only while someone reads it; one buffer, converted and written.
    subprocess.run(["gst-launch-1.0", "-q", "pipewiresrc", "path=%d" % NODE, "num-buffers=3", "!", "videoconvert", "!", "pngenc", "snapshot=true", "!", "filesink", "location=" + tmp],
                   timeout=20, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    os.replace(tmp, path)

def handle(line):
    p = line.strip().split(" ")
    c = p[0]
    if c == "shot": shot(p[1])
    elif c == "move": move(p[1], p[2])
    elif c == "click": click(p[1], p[2], p[3] if len(p) > 3 else "left")
    elif c == "mclick":  # mclick x y shift+alt [button]: a click with modifier keys held
        ms = [MODS[m] for m in p[3].split("+") if m]
        for m in ms: call("NotifyKeyboardKeysym", m, True)
        click(p[1], p[2], p[4] if len(p) > 4 else "left")
        for m in reversed(ms): call("NotifyKeyboardKeysym", m, False)
    elif c == "dblclick": click(p[1], p[2], "left", 2)
    elif c == "down": move(p[1], p[2]); button("left", True)
    elif c == "up": button("left", False)
    elif c == "drag":
        x1, y1, x2, y2 = map(float, p[1:5]); move(x1, y1); time.sleep(0.1); button("left", True)
        for i in range(1, 11): move(x1 + (x2 - x1) * i / 10, y1 + (y2 - y1) * i / 10); time.sleep(0.03)
        button("left", False)
    elif c == "scroll": move(p[1], p[2]); call("NotifyPointerAxis", 0.0, float(p[3]), 0)
    elif c == "key": key(p[1], p[2] if len(p) > 2 else "")
    elif c == "type":
        for ch in line.strip()[5:]:
            key("space" if ch == " " else ch, "shift" if ch.isupper() else "")
    elif c == "size": return "node %d" % NODE
    return "ok"

if os.path.exists(SOCK): os.unlink(SOCK)
srv = socket.socket(socket.AF_UNIX); srv.bind(SOCK); srv.listen(4)
print("deskd ready node", NODE, flush=True)
while True:
    conn, _ = srv.accept()
    try:
        data = conn.makefile().readline()
        try: out = handle(data)
        except Exception as e: out = "error %r" % e
        conn.sendall((out + "\n").encode())
    finally: conn.close()
