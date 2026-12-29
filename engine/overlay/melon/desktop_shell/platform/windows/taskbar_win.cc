// The overlay icon on the taskbar button (ITaskbarList3::SetOverlayIcon), as Chrome draws its own badges
// (chrome/browser/taskbar/taskbar_decorator_win.cc).
#include "melon/desktop_shell/platform/taskbar.h"
#include "melon/desktop_shell/shell/i18n.h"

#include <objbase.h>

#include <algorithm>
#include <string>

#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>

#include <wrl/client.h>

#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/task/single_thread_task_runner.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/path_service.h"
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

scoped_refptr<base::SingleThreadTaskRunner> ComRunner() {
  static base::NoDestructor<scoped_refptr<base::SingleThreadTaskRunner>> runner(
      base::ThreadPool::CreateCOMSTATaskRunner({base::MayBlock(), base::TaskPriority::USER_VISIBLE}));
  return *runner;
}

void SetProgress(HWND hwnd, double fraction) {
  Microsoft::WRL::ComPtr<ITaskbarList3> taskbar;
  if (FAILED(::CoCreateInstance(CLSID_TaskbarList, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&taskbar))) ||
      FAILED(taskbar->HrInit())) {
    return;
  }
  if (fraction == kProgressNone) {
    taskbar->SetProgressState(hwnd, TBPF_NOPROGRESS);
  } else if (fraction == kProgressIndeterminate) {
    taskbar->SetProgressState(hwnd, TBPF_INDETERMINATE);
  } else {
    taskbar->SetProgressState(hwnd, TBPF_NORMAL);
    taskbar->SetProgressValue(hwnd, static_cast<ULONGLONG>(std::clamp(fraction, 0.0, 1.0) * 1000), 1000);
  }
}

// One Jump List task: a link that starts this program with `args`, titled `title`.
Microsoft::WRL::ComPtr<IShellLinkW> TaskLink(const std::wstring& exe, const wchar_t* args, const wchar_t* title) {
  Microsoft::WRL::ComPtr<IShellLinkW> link;
  if (FAILED(::CoCreateInstance(CLSID_ShellLink, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&link)))) {
    return nullptr;
  }
  link->SetPath(exe.c_str());
  link->SetArguments(args);
  link->SetIconLocation(exe.c_str(), 0);
  Microsoft::WRL::ComPtr<IPropertyStore> store;
  if (FAILED(link.As(&store))) {
    return nullptr;
  }
  // PKEY_Title, spelled out so no extra library is needed.
  const PROPERTYKEY key = {{0xF29F85E0, 0x4FF9, 0x1068, {0xAB, 0x91, 0x08, 0x00, 0x2B, 0x27, 0xB3, 0xD9}}, 2};
  PROPVARIANT value;
  ::PropVariantInit(&value);
  value.vt = VT_LPWSTR;
  value.pwszVal = const_cast<wchar_t*>(title);
  store->SetValue(key, value);
  store->Commit();
  return link;
}

void BuildJumpList(std::wstring exe) {
  Microsoft::WRL::ComPtr<ICustomDestinationList> list;
  if (FAILED(::CoCreateInstance(CLSID_DestinationList, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&list)))) {
    return;
  }
  // The list belongs to the id the taskbar button was given (Chrome sets it at startup).
  PWSTR id = nullptr;
  if (SUCCEEDED(::GetCurrentProcessExplicitAppUserModelID(&id)) && id) {
    list->SetAppID(id);
    ::CoTaskMemFree(id);
  }
  UINT slots = 0;
  Microsoft::WRL::ComPtr<IObjectArray> removed;
  if (FAILED(list->BeginList(&slots, IID_PPV_ARGS(&removed)))) {
    return;
  }
  Microsoft::WRL::ComPtr<IObjectCollection> tasks;
  if (FAILED(::CoCreateInstance(CLSID_EnumerableObjectCollection, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&tasks)))) {
    list->AbortList();
    return;
  }
  // The Mac's Dock menu has none of these; they are the Windows way of offering File > New Window.
  if (auto link = TaskLink(exe, L"--melon-new-window", base::UTF16ToWide(Tr("New Window")).c_str())) {
    tasks->AddObject(link.Get());
  }
  if (auto link = TaskLink(exe, L"--melon-new-private-window", base::UTF16ToWide(Tr("New Private Window")).c_str())) {
    tasks->AddObject(link.Get());
  }
  Microsoft::WRL::ComPtr<IObjectArray> array;
  if (FAILED(tasks.As(&array)) || FAILED(list->AddUserTasks(array.Get()))) {
    list->AbortList();
    return;
  }
  list->CommitList();
}

}  // namespace

void RegisterTaskbarActions() {
  base::FilePath exe;
  if (!base::PathService::Get(base::FILE_EXE, &exe)) {
    return;
  }
  ComRunner()->PostTask(FROM_HERE, base::BindOnce(&BuildJumpList, exe.value()));
}

void SetTaskbarProgress(views::Widget* widget, double fraction) {
  HWND hwnd = widget ? views::HWNDForWidget(widget) : nullptr;
  if (hwnd) {
    ComRunner()->PostTask(FROM_HERE, base::BindOnce(&SetProgress, hwnd, fraction));
  }
}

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
  ComRunner()->PostTask(FROM_HERE, base::BindOnce(&SetOverlay, hwnd, color, text, spinner, label));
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
