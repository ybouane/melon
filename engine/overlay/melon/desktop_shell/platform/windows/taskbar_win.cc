// The overlay icon on the taskbar button (ITaskbarList3::SetOverlayIcon), as Chrome draws its own badges
// (chrome/browser/taskbar/taskbar_decorator_win.cc).
#include "melon/desktop_shell/platform/taskbar.h"

#include <objbase.h>

#include <shellapi.h>
#include <shobjidl.h>

#include <wrl/client.h>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/task/single_thread_task_runner.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "base/win/scoped_gdi_object.h"
#include "skia/ext/font_utils.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkFont.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkRect.h"
#include "ui/gfx/win/icon_util.h"
#include "ui/views/widget/widget.h"
#include "ui/views/win/hwnd_util.h"

namespace melon {
namespace {

// Overlay icons are 16×16 at 100%; drawn at 32 so Windows scales it down cleanly on high-DPI screens.
constexpr int kSize = 32;

void SetOverlay(HWND hwnd, SkColor color, std::string text, bool spinner, std::string label) {
  Microsoft::WRL::ComPtr<ITaskbarList3> taskbar;
  if (FAILED(::CoCreateInstance(CLSID_TaskbarList, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&taskbar))) ||
      FAILED(taskbar->HrInit())) {
    return;
  }
  base::win::ScopedGDIObject<HICON> icon;
  if (color != SK_ColorTRANSPARENT) {
    SkBitmap bitmap;
    bitmap.allocN32Pixels(kSize, kSize);
    SkCanvas canvas(bitmap, SkSurfaceProps{});
    canvas.clear(SK_ColorTRANSPARENT);
    SkPaint paint;
    paint.setAntiAlias(true);
    paint.setColor(color);
    canvas.drawCircle(kSize / 2.0f, kSize / 2.0f, kSize / 2.0f - 1, paint);
    // The ink of the Mac's AgentBadgeView: white on the red dot, near-black on the others.
    const SkColor ink = color == SkColorSetRGB(0xFF, 0x45, 0x3A) ? SK_ColorWHITE : SkColorSetARGB(0xD9, 0, 0, 0);
    if (spinner) {
      SkPaint arc;
      arc.setAntiAlias(true);
      arc.setStyle(SkPaint::kStroke_Style);
      arc.setStrokeWidth(3.5f);
      arc.setStrokeCap(SkPaint::kRound_Cap);
      arc.setColor(ink);
      canvas.drawArc(SkRect::MakeLTRB(8, 8, kSize - 8, kSize - 8), -90, 270, false, arc);
    } else if (!text.empty()) {
      paint.setColor(ink);
      SkFont font = skia::DefaultFont();
      font.setEmbolden(true);
      SkRect bounds;
      float size = 24;
      do {
        font.setSize(size);
        font.measureText(text.data(), text.size(), SkTextEncoding::kUTF8, &bounds);
        size -= 1;
      } while (size > 8 && (bounds.width() > kSize - 8 || bounds.height() > kSize - 10));
      canvas.drawSimpleText(text.data(), text.size(), SkTextEncoding::kUTF8, kSize / 2.0f - bounds.width() / 2 - bounds.x(),
                            kSize / 2.0f - bounds.height() / 2 - bounds.y(), font, paint);
    }
    icon = IconUtil::CreateHICONFromSkBitmap(bitmap);
  }
  taskbar->SetOverlayIcon(hwnd, icon.get(), base::UTF8ToWide(label).c_str());
}

}  // namespace

void SetTaskbarBadge(views::Widget* widget,
                     SkColor color,
                     const std::string& text,
                     bool spinner,
                     const std::string& label) {
  if (!widget) {
    return;
  }
  HWND hwnd = views::HWNDForWidget(widget);
  if (!hwnd) {
    return;
  }
  static base::NoDestructor<scoped_refptr<base::SingleThreadTaskRunner>> runner(
      base::ThreadPool::CreateCOMSTATaskRunner({base::MayBlock(), base::TaskPriority::USER_VISIBLE}));
  (*runner)->PostTask(FROM_HERE, base::BindOnce(&SetOverlay, hwnd, color, text, spinner, label));
}

gfx::ImageSkia AppIcon() {
  // The first icon the program carries (the one Explorer shows for it).
  wchar_t path[MAX_PATH] = {};
  ::GetModuleFileNameW(nullptr, path, MAX_PATH);
  HICON large = nullptr;
  ::ExtractIconExW(path, 0, &large, nullptr, 1);
  base::win::ScopedGDIObject<HICON> icon(large);
  if (!icon.is_valid()) {
    return gfx::ImageSkia();
  }
  return gfx::ImageSkia::CreateFrom1xBitmap(IconUtil::CreateSkBitmapFromHICON(icon.get()));
}

}  // namespace melon
