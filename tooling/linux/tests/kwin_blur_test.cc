// Detection of the blur a Linux desktop offers (platform/linux/kwin_blur.h). No desktop needed:
//   clang++ -std=c++20 -I engine/overlay/melon/desktop_shell/platform/linux tooling/linux/tests/kwin_blur_test.cc -o /tmp/kwin_blur_test && /tmp/kwin_blur_test
#include <cstdio>
#include <string>

#include "kwin_blur.h"

using melon::kwin::Blur;
using melon::kwin::BlurEnabledIn;
using melon::kwin::Detect;

static int failures = 0;
#define CHECK(x) do { if (!(x)) { std::printf("FAIL %s:%d %s\n", __FILE__, __LINE__, #x); failures++; } } while (0)

int main() {
  const std::string plain = "[Compositing]\nOpenGLIsUnsafe=false\n\n[Plugins]\nkwin4_effect_fadeEnabled=true\n";
  const std::string off = "[Plugins]\nblurEnabled=false\nslidebackEnabled=true\n";
  const std::string on = "[Plugins]\nblurEnabled=true\n";
  const std::string nocomp = "[Compositing]\nEnabled=false\n";
  const std::string other_group = "[Windows]\nblurEnabled=false\n";
  CHECK(BlurEnabledIn(""));              // no kwinrc: Plasma's default has the effect on
  CHECK(BlurEnabledIn(plain));
  CHECK(BlurEnabledIn(on));
  CHECK(!BlurEnabledIn(off));
  CHECK(!BlurEnabledIn(nocomp));
  CHECK(BlurEnabledIn(other_group));     // the key counts only under [Plugins]
  CHECK(BlurEnabledIn("[Plugins]\r\nblurEnabled=true\r\n"));
  CHECK(!BlurEnabledIn("[Plugins]\r\nblurEnabled=false\r\n"));

  CHECK(Detect(true, true, plain, "") == Blur::kX11Property);     // Plasma on X11
  CHECK(Detect(true, true, off, "") == Blur::kNone);              // effect switched off: wallpaper blur
  CHECK(Detect(true, true, nocomp, "") == Blur::kNone);           // no compositor
  CHECK(Detect(false, true, plain, "") == Blur::kNone);           // Plasma on Wayland: nothing Chromium can ask
  CHECK(Detect(true, false, plain, "") == Blur::kNone);           // GNOME / Xfce on X11
  CHECK(Detect(false, false, plain, "") == Blur::kNone);          // GNOME on Wayland
  CHECK(Detect(true, false, plain, "kwin") == Blur::kX11Property);  // forced, e.g. a KWin standalone
  CHECK(Detect(false, true, plain, "kwin") == Blur::kNone);       // the property is X11's
  CHECK(Detect(true, true, plain, "none") == Blur::kNone);
  if (failures == 0) {
    std::printf("kwin_blur: all checks passed\n");
  }
  return failures ? 1 : 0;
}
