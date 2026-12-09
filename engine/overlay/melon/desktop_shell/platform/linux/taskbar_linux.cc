// The launcher's badge and progress on Linux: the Unity LauncherEntry D-Bus signal, which Ubuntu's dock (a dash-to-dock),
// Dash to Dock, Plasma's task manager, Budgie, elementary's Dock and others read for the entry of the program's desktop
// file. A count bubble shows the agents that want a look, the entry is "urgent" while one needs the person, and a download
// shows as the entry's progress bar. GNOME's stock dash ignores the signal; there the notification the Core raises is what
// shows (see docs/LINUX-PARITY.md).
#include "melon/desktop_shell/platform/taskbar.h"

#include <algorithm>
#include <string>
#include <utility>

#include "base/logging.h"
#include "base/memory/scoped_refptr.h"
#include "base/strings/string_number_conversions.h"
#include "base/functional/bind.h"
#include "base/task/single_thread_task_runner.h"
#include "dbus/bus.h"
#include "dbus/message.h"
#include "dbus/object_path.h"

namespace melon {
namespace {

// The desktop file the packages install; the dev launcher (tooling/linux/launcher.sh) writes the same name.
constexpr char kDesktopId[] = "application://melon.desktop";
constexpr char kInterface[] = "com.canonical.Unity.LauncherEntry";
constexpr char kPath[] = "/com/canonical/unity/launcherentry/1";

struct State {
  int64_t count = 0;
  bool urgent = false;
  double progress = -1;  // <0: no bar
};

State& Current() {
  static State state;
  return state;
}

// The session bus lives on a thread of its own (the bus makes it); the connection is opened and the signal sent from there.
scoped_refptr<dbus::Bus> SessionBus() {
  static scoped_refptr<dbus::Bus> bus = [] {
    dbus::Bus::Options options;
    options.bus_type = dbus::Bus::SESSION;
    options.connection_type = dbus::Bus::PRIVATE;
    return base::MakeRefCounted<dbus::Bus>(std::move(options));
  }();
  return bus;
}

void SendOnBusThread(scoped_refptr<dbus::Bus> bus, State state) {
  if (!bus->Connect()) {
    LOG(WARNING) << "[Melon] no session bus: the launcher entry gets no badge";
    return;
  }
  dbus::Signal signal(kInterface, "Update");
  signal.SetPath(dbus::ObjectPath(kPath));
  dbus::MessageWriter writer(&signal);
  writer.AppendString(kDesktopId);
  dbus::MessageWriter props(nullptr);
  writer.OpenArray("{sv}", &props);
  auto entry = [&props](const char* key, auto&& put) {
    dbus::MessageWriter pair(nullptr);
    props.OpenDictEntry(&pair);
    pair.AppendString(key);
    put(pair);
    props.CloseContainer(&pair);
  };
  entry("count", [&](dbus::MessageWriter& w) { w.AppendVariantOfInt64(state.count); });
  entry("count-visible", [&](dbus::MessageWriter& w) { w.AppendVariantOfBool(state.count > 0); });
  entry("progress", [&](dbus::MessageWriter& w) { w.AppendVariantOfDouble(std::max(0.0, state.progress)); });
  entry("progress-visible", [&](dbus::MessageWriter& w) { w.AppendVariantOfBool(state.progress >= 0); });
  entry("urgent", [&](dbus::MessageWriter& w) { w.AppendVariantOfBool(state.urgent); });
  writer.CloseContainer(&props);
  uint32_t serial = 0;
  bus->Send(signal.raw_message(), &serial);
}

void Emit() {
  scoped_refptr<dbus::Bus> bus = SessionBus();
  bus->GetDBusTaskRunner()->PostTask(FROM_HERE, base::BindOnce(&SendOnBusThread, bus, Current()));
}

}  // namespace

// The badge is one for the whole program: every window asks with the same values, and only a change is sent.
void SetTaskbarBadge(views::Widget*, SkColor color, const std::string& text, bool spinner, const std::string&) {
  State next = Current();
  next.count = 0;
  next.urgent = false;
  if (color != SK_ColorTRANSPARENT && !spinner) {
    // "!" is an agent that needs the person (or failed): one item, and the entry asks for attention. Else the count of
    // results waiting.
    int64_t count = 0;
    if (text == "!") {
      next.count = 1;
      next.urgent = true;
    } else if (base::StringToInt64(text, &count)) {
      next.count = count;
    } else {
      next.count = 1;
    }
  }
  const State& now = Current();
  if (next.count == now.count && next.urgent == now.urgent) {
    return;
  }
  Current() = next;
  Emit();
}

void SetTaskbarProgress(views::Widget*, double fraction) {
  // An unknown size has no bar to draw here: the count's bubble stays as it is.
  const double next = fraction == kProgressIndeterminate ? kProgressNone : fraction < 0 ? kProgressNone : std::min(fraction, 1.0);
  if (next == Current().progress) {
    return;
  }
  Current().progress = next;
  Emit();
}

// The desktop file's Actions (packaging/linux/melon.desktop) are what the launcher's menu shows.
void RegisterTaskbarActions() {}

gfx::ImageSkia AppIcon() {
  return gfx::ImageSkia();
}

}  // namespace melon
