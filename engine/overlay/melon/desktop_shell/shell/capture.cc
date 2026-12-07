#include "melon/desktop_shell/shell/capture.h"

#include <optional>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/environment.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/memory/ref_counted_memory.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/single_thread_task_runner.h"
#include "build/build_config.h"
#include "chrome/browser/media/router/media_router_feature.h"
#include "chrome/browser/ui/simple_message_box.h"
#include "components/media_router/browser/media_router_dialog_controller.h"
#include "components/media_router/browser/media_router_metrics.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/isolated_world_ids.h"
#include "melon/desktop_shell/shell/capture_hud.h"
#include "melon/desktop_shell/shell/capture_recorder.h"
#include "melon/desktop_shell/shell/shell_view.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/resource_request_body.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include <dwmapi.h>

#include "base/process/launch.h"
#include "base/win/windows_version.h"
#include "ui/display/win/screen_win.h"
#include "ui/views/win/hwnd_util.h"
#endif

namespace melon {

namespace {

// The isolated world the element picker runs in (the page's own scripts can't see it).
constexpr int kPickWorld = content::ISOLATED_WORLD_ID_CONTENT_END + 2;

std::string EncodePNG(const SkBitmap& bitmap) {
  std::optional<std::vector<uint8_t>> png = gfx::PNGCodec::EncodeBGRASkBitmap(bitmap, /*discard_transparency=*/true);
  return png ? std::string(png->begin(), png->end()) : std::string();
}

// One DevTools-protocol screenshot of a page, as the Mac engine's MelonScreenshotClient (melon_engine.mm): the whole
// scrollable page rendered at once (captureBeyondViewport), so fixed and sticky parts show once, or one clip of it (CSS
// px, page coordinates) for an element. Hands over the PNG ("" if none), then goes.
class ScreenshotClient : public content::DevToolsAgentHostClient {
 public:
  static void Capture(content::WebContents* contents,
                      std::optional<gfx::RectF> clip,
                      base::OnceCallback<void(std::string)> done) {
    new ScreenshotClient(content::DevToolsAgentHost::GetOrCreateFor(contents), clip, std::move(done));
  }

  void DispatchProtocolMessage(content::DevToolsAgentHost*, base::span<const uint8_t> message) override {
    std::optional<base::DictValue> reply = base::JSONReader::ReadDict(
        std::string_view(reinterpret_cast<const char*>(message.data()), message.size()), base::JSON_PARSE_RFC);
    if (!reply || reply->FindInt("id") != kId) {
      return;
    }
    std::string png;
    if (const base::DictValue* result = reply->FindDict("result")) {
      if (const std::string* data = result->FindString("data")) {
        base::Base64Decode(*data, &png);
      }
    }
    Finish(std::move(png));
  }
  void AgentHostClosed(content::DevToolsAgentHost*) override { Finish(std::string()); }

 private:
  static constexpr int kId = 1;

  ScreenshotClient(scoped_refptr<content::DevToolsAgentHost> host,
                   std::optional<gfx::RectF> clip,
                   base::OnceCallback<void(std::string)> done)
      : host_(std::move(host)), done_(std::move(done)) {
    host_->AttachClient(this);
    base::DictValue params;
    params.Set("format", "png");
    params.Set("captureBeyondViewport", true);
    params.Set("fromSurface", true);
    if (clip) {
      params.Set("clip", base::DictValue()
                             .Set("x", clip->x())
                             .Set("y", clip->y())
                             .Set("width", clip->width())
                             .Set("height", clip->height())
                             .Set("scale", 1.0));
    }
    std::optional<std::string> json = base::WriteJson(
        base::DictValue().Set("id", kId).Set("method", "Page.captureScreenshot").Set("params", std::move(params)));
    host_->DispatchProtocolMessage(this, base::as_byte_span(json.value_or("{}")));
    // Never kept waiting.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&ScreenshotClient::Finish, weak_factory_.GetWeakPtr(), std::string()),
        base::Seconds(15));
  }

  void Finish(std::string png) {
    if (!done_) {
      return;
    }
    std::move(done_).Run(std::move(png));
    // Detached and freed on a task of its own, never inside the agent host's call.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](scoped_refptr<content::DevToolsAgentHost> host, ScreenshotClient* self) {
                         host->DetachClient(self);
                         delete self;
                       },
                       host_, this));
  }

  scoped_refptr<content::DevToolsAgentHost> host_;
  base::OnceCallback<void(std::string)> done_;
  base::WeakPtrFactory<ScreenshotClient> weak_factory_{this};
};

// A request to the Core as the shell (the trusted caller), the body sent whole: SimpleURLLoader would pipe a large one,
// and the melon:// relay takes bytes only. `done` gets the reply body, or nothing.
void PostToCore(const std::string& path,
                std::string body,
                const std::string& content_type,
                base::OnceCallback<void(std::optional<std::string>)> done) {
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL("melon://app" + path);
  request->method = "POST";
  request->headers.SetHeader("Content-Type", content_type);
  request->request_body = base::MakeRefCounted<network::ResourceRequestBody>();
  request->request_body->AppendCopyOfBytes(base::as_byte_span(body));
  const net::NetworkTrafficAnnotationTag annotation = net::DefineNetworkTrafficAnnotation("melon_shell_capture", R"cfg(
        semantics {
          sender: "Melon shell"
          description: "A screenshot or a screen recording handed to the local Melon Core for its editor."
          trigger: "Taking a screenshot or stopping a recording."
          data: "The picture, or the recording's file path."
          destination: LOCAL
        }
        policy {
          cookies_allowed: NO
          setting: "Internal to Melon; cannot be disabled."
          policy_exception_justification: "Never leaves the machine."
        })cfg");
  auto loader = network::SimpleURLLoader::Create(std::move(request), annotation);
  loader->SetAllowHttpErrorResults(false);
  auto factory = std::make_unique<mojo::Remote<network::mojom::URLLoaderFactory>>(
      MelonURLLoaderFactory::Create(/*page_key=*/0));
  network::SimpleURLLoader* raw = loader.get();
  network::mojom::URLLoaderFactory* target = factory->get();
  raw->DownloadToString(
      target,
      base::BindOnce(
          [](std::unique_ptr<network::SimpleURLLoader>, std::unique_ptr<mojo::Remote<network::mojom::URLLoaderFactory>>,
             base::OnceCallback<void(std::optional<std::string>)> done,
             std::optional<std::string> reply) { std::move(done).Run(std::move(reply)); },
          std::move(loader), std::move(factory), std::move(done)),
      1024 * 1024);
}

// The stash id in a Core reply ({"id": …}).
std::string IdOf(const std::optional<std::string>& reply) {
  if (!reply) {
    return std::string();
  }
  std::optional<base::DictValue> dict = base::JSONReader::ReadDict(*reply, base::JSON_PARSE_RFC);
  const std::string* id = dict ? dict->FindString("id") : nullptr;
  return id ? *id : std::string();
}

// The element picker (ScreenshotCapture.swift captureElement): a blue box follows the pointer; a click picks the element
// under it (page coordinates, CSS px), Esc cancels. The result is kept as an object for the poll below.
constexpr char16_t kPickScript[] = uR"((function(){
  if (window.__melonPick) return 'busy';
  window.__melonPickResult = null;
  var ov = document.createElement('div');
  ov.style.cssText='position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #0a84ff;background:rgba(10,132,255,.16);border-radius:3px;box-shadow:0 0 0 2000px rgba(0,0,0,.12)';
  document.documentElement.appendChild(ov);
  function move(e){ var el=document.elementFromPoint(e.clientX,e.clientY); if(!el||el===ov)return; var r=el.getBoundingClientRect(); ov.style.left=r.left+'px';ov.style.top=r.top+'px';ov.style.width=r.width+'px';ov.style.height=r.height+'px'; window.__melonHover=el; }
  function click(e){ e.preventDefault();e.stopPropagation(); var el=window.__melonHover; if(el){var r=el.getBoundingClientRect(); var sx=window.scrollX||0, sy=window.scrollY||0; window.__melonPickResult={x:r.left+sx,y:r.top+sy,w:r.width,h:r.height};} else {window.__melonPickResult={cancel:true};} cleanup(); }
  function key(e){ if(e.key==='Escape'){window.__melonPickResult={cancel:true};cleanup();} }
  function cleanup(){ document.removeEventListener('mousemove',move,true);document.removeEventListener('click',click,true);document.removeEventListener('keydown',key,true); ov.remove(); window.__melonPick=false; }
  document.addEventListener('mousemove',move,true);document.addEventListener('click',click,true);document.addEventListener('keydown',key,true);
  window.__melonPick=true; return 'ok';
})())";

#if BUILDFLAG(IS_WIN)
// The window's frame on screen (pixels), without the invisible resize border.
gfx::Rect FrameOf(HWND hwnd) {
  RECT r = {};
  if (FAILED(::DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, &r, sizeof(r)))) {
    ::GetWindowRect(hwnd, &r);
  }
  return gfx::Rect(r.left, r.top, r.right - r.left, r.bottom - r.top);
}

// The window's corner radius in pixels: Windows 11 rounds a window that isn't maximised by 8 px at 100 %.
int CornerRadiusOf(HWND hwnd) {
  if (base::win::GetVersion() < base::win::Version::WIN11 || ::IsZoomed(hwnd)) {
    return 0;
  }
  return static_cast<int>(8.0 * ::GetDpiForWindow(hwnd) / 96 + 0.5);
}

// What the screen shows in `rect` (pixels), as it looks: the glass shows what is behind the window, as on the Mac.
SkBitmap GrabScreen(const gfx::Rect& rect) {
  SkBitmap bitmap;
  if (rect.IsEmpty() || !bitmap.tryAllocN32Pixels(rect.width(), rect.height(), /*isOpaque=*/true)) {
    return SkBitmap();
  }
  HDC screen = ::GetDC(nullptr);
  HDC memory = ::CreateCompatibleDC(screen);
  BITMAPINFO info = {};
  info.bmiHeader.biSize = sizeof(info.bmiHeader);
  info.bmiHeader.biWidth = rect.width();
  info.bmiHeader.biHeight = -rect.height();
  info.bmiHeader.biPlanes = 1;
  info.bmiHeader.biBitCount = 32;
  info.bmiHeader.biCompression = BI_RGB;
  void* bits = nullptr;
  HBITMAP dib = ::CreateDIBSection(memory, &info, DIB_RGB_COLORS, &bits, nullptr, 0);
  bool ok = false;
  if (dib && bits) {
    HGDIOBJ old = ::SelectObject(memory, dib);
    ok = ::BitBlt(memory, 0, 0, rect.width(), rect.height(), screen, rect.x(), rect.y(), SRCCOPY | CAPTUREBLT);
    ::GdiFlush();
    if (ok) {
      const uint32_t* src = static_cast<const uint32_t*>(bits);
      for (int y = 0; y < rect.height(); ++y) {
        uint32_t* row = bitmap.getAddr32(0, y);
        for (int x = 0; x < rect.width(); ++x) {
          row[x] = src[y * rect.width() + x] | 0xFF000000;
        }
      }
    }
    ::SelectObject(memory, old);
    ::DeleteObject(dib);
  }
  ::DeleteDC(memory);
  ::ReleaseDC(nullptr, screen);
  return ok ? bitmap : SkBitmap();
}
#endif

}  // namespace

Capture::Capture(ShellView* shell) : shell_(shell) {}

Capture::~Capture() = default;

void Capture::Handle(const std::string& type,
                     const base::DictValue& command,
                     const std::string& page,
                     content::WebContents* contents,
                     views::View* view) {
  if (const base::DictValue* context = command.FindDict("context")) {
    context_ = base::WriteJson(*context).value_or(std::string());
  }
  if (type == "capture.shot") {
    const std::string* mode = command.FindString("mode");
    Shot(mode ? *mode : "viewport", command, page, contents);
  } else if (type == "capture.record") {
    const std::string* scope = command.FindString("scope");
    StartRecording(scope ? *scope : "tab", page, view);
  } else if (type == "capture.stop") {
    StopRecording();
  } else if (type == "capture.cast") {
    // Chrome's Cast picker for the tab (the Mac's castTabForView), where the media router is on.
    if (media_router::MediaRouterEnabled(contents->GetBrowserContext())) {
      if (auto* controller = media_router::MediaRouterDialogController::GetOrCreateForWebContents(contents)) {
        controller->ShowMediaRouterDialog(media_router::MediaRouterDialogActivationLocation::TOOLBAR);
      }
    }
  }
}

void Capture::Shot(const std::string& mode,
                   const base::DictValue& command,
                   const std::string& page,
                   content::WebContents* contents) {
  if (mode == "window") {
    // A beat for the chooser to be gone from the screen.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&Capture::CaptureWindow, weak_factory_.GetWeakPtr(), page),
        base::Milliseconds(150));
    return;
  }
  if (mode == "fullPage") {
    ScreenshotClient::Capture(
        contents, std::nullopt,
        base::BindOnce(
            [](base::WeakPtr<Capture> self, std::string page, std::string png) {
              if (self && !png.empty()) {
                self->OpenShot(page, "fullpage", std::move(png));
              }
            },
            weak_factory_.GetWeakPtr(), page));
    return;
  }
  if (mode == "element") {
    contents->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(kPickScript, base::NullCallback(), kPickWorld);
    PickElement(page, contents->GetWeakPtr(), 0);
    return;
  }
  // The page as it shows (viewport), or a part of it (region: the rectangle dragged over it, in its DIPs).
  content::RenderWidgetHostView* rwhv = contents->GetRenderWidgetHostView();
  if (!rwhv || !rwhv->IsSurfaceAvailableForCopy()) {
    return;
  }
  gfx::Rect source;
  if (mode == "region") {
    if (const base::DictValue* rect = command.FindDict("rect")) {
      source = gfx::Rect(rect->FindInt("x").value_or(0), rect->FindInt("y").value_or(0),
                         rect->FindInt("width").value_or(0), rect->FindInt("height").value_or(0));
    }
    if (source.width() < 32 || source.height() < 32) {
      return;
    }
  }
  rwhv->CopyFromSurface(
      source, gfx::Size(), base::Seconds(3),
      base::BindOnce(
          [](base::WeakPtr<Capture> self, std::string page, std::string kind,
             const content::CopyFromSurfaceResult& result) {
            if (!self || !result.has_value()) {
              return;
            }
            std::string png = EncodePNG(result->bitmap);
            if (!png.empty()) {
              self->OpenShot(page, kind, std::move(png));
            }
          },
          weak_factory_.GetWeakPtr(), page, mode == "region" ? std::string("region") : std::string("viewport")));
}

void Capture::PickElement(const std::string& page, base::WeakPtr<content::WebContents> contents, int tries) {
  // About a minute, as the Mac.
  if (!contents || tries > 600) {
    return;
  }
  contents->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(
      u"window.__melonPickResult || null",
      base::BindOnce(
          [](base::WeakPtr<Capture> self, std::string page, base::WeakPtr<content::WebContents> contents, int tries,
             base::Value result) {
            if (!self || !contents) {
              return;
            }
            const base::DictValue* picked = result.GetIfDict();
            if (!picked) {
              base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
                  FROM_HERE, base::BindOnce(&Capture::PickElement, self, page, contents, tries + 1),
                  base::Milliseconds(100));
              return;
            }
            const std::optional<double> x = picked->FindDouble("x"), y = picked->FindDouble("y"),
                                        w = picked->FindDouble("w"), h = picked->FindDouble("h");
            if (picked->Find("cancel") || !x || !y || !w || !h || *w <= 1 || *h <= 1) {
              return;
            }
            ScreenshotClient::Capture(contents.get(), gfx::RectF(*x, *y, *w, *h),
                                      base::BindOnce(
                                          [](base::WeakPtr<Capture> self, std::string page, std::string png) {
                                            if (self && !png.empty()) {
                                              self->OpenShot(page, "element", std::move(png));
                                            }
                                          },
                                          self, page));
          },
          weak_factory_.GetWeakPtr(), page, contents, tries),
      kPickWorld);
}

void Capture::CaptureWindow(const std::string& page) {
#if BUILDFLAG(IS_WIN)
  views::Widget* widget = shell_->GetWidget();
  if (!widget) {
    return;
  }
  HWND hwnd = views::HWNDForWidget(widget);
  std::string png = EncodePNG(GrabScreen(FrameOf(hwnd)));
  if (!png.empty()) {
    // The editor keeps the window's round corners (what is outside them on screen is not the window).
    OpenShot(page, "window", std::move(png), CornerRadiusOf(hwnd));
  }
#endif
}

void Capture::OpenShot(const std::string& page, const std::string& kind, std::string png, int radius) {
  PostToCore("/shot", std::move(png), "image/png",
             base::BindOnce(
                 [](base::WeakPtr<Capture> self, std::string page, std::string kind, int radius,
                    std::optional<std::string> reply) {
                   const std::string id = IdOf(reply);
                   if (!self || id.empty()) {
                     LOG(ERROR) << "[Melon] screenshot: the Core didn't take it";
                     return;
                   }
                   // The keys in order, as BrowserModel.toolURL.
                   std::string query = "kind=" + kind;
                   if (radius > 0) {
                     query += "&radius=" + base::NumberToString(radius);
                   }
                   self->OpenStudio(page, "screenshot", query + "&shot=" + id);
                 },
                 weak_factory_.GetWeakPtr(), page, kind, radius));
}

void Capture::OpenStudio(const std::string& page, const std::string& tool, const std::string& query) {
  // In Little Melon over the window, which can become a tab (ScreenshotStudio.present).
  shell_->PeekAt(page, GURL("melon://" + tool + "/?" + query), context_);
}

void Capture::StartRecording(const std::string& scope, const std::string& page, views::View* view) {
  if (recorder_) {
    return;
  }
#if BUILDFLAG(IS_WIN)
  views::Widget* widget = shell_->GetWidget();
  if (!widget) {
    return;
  }
  HWND hwnd = views::HWNDForWidget(widget);
  gfx::Rect rect;
  HWND follow = nullptr;
  record_radius_ = 0;
  if (scope == "window") {
    rect = FrameOf(hwnd);
    follow = hwnd;
    record_radius_ = CornerRadiusOf(hwnd);
  } else if (scope == "display") {
    MONITORINFO info = {sizeof(info)};
    ::GetMonitorInfo(::MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &info);
    rect = gfx::Rect(info.rcMonitor);
  } else {
    // The tab: its page where it is now (the UI squares its corners while it records).
    rect = display::win::GetScreenWin()->DIPToScreenRect(hwnd, view->GetBoundsInScreen());
  }
  record_page_ = page;
  // A test run can see the error a failed start shows (MELON_TEST_RECORD_FAIL=<why>).
  if (std::optional<std::string> why = base::Environment::Create()->GetVar("MELON_TEST_RECORD_FAIL")) {
    ShowError("Couldn't start recording (" + *why + ").");
    return;
  }
  // The stop HUD first, as on the Mac (recordings leave it out).
  hud_ = std::make_unique<CaptureHud>(widget->GetNativeWindow(),
                                      base::BindRepeating(&Capture::StopRecording, weak_factory_.GetWeakPtr()));
  recorder_ = std::make_unique<ScreenRecorder>();
  SendRecording(true);
  recorder_->Start(follow, rect, ScreenRecorder::NewPath(),
                   base::BindOnce(
                       [](base::WeakPtr<Capture> self, std::string error) {
                         if (!self || error.empty()) {
                           return;
                         }
                         LOG(ERROR) << "[Melon] recording: couldn't start: " << error;
                         self->hud_.reset();
                         self->recorder_.reset();
                         self->SendRecording(false);
                         self->ShowError("Couldn't start recording (" + error + ").");
                       },
                       weak_factory_.GetWeakPtr()));
#else
  ShowError("Screen recording isn't available here.");
#endif
}

void Capture::StopRecording() {
#if BUILDFLAG(IS_WIN)
  if (!recorder_) {
    return;
  }
  hud_.reset();
  std::unique_ptr<ScreenRecorder> recorder = std::move(recorder_);
  SendRecording(false);
  recorder->Stop(base::BindOnce(&Capture::OnRecordingStopped, weak_factory_.GetWeakPtr()));
#endif
}

void Capture::OnRecordingStopped(base::FilePath path, std::string error) {
  if (path.empty()) {
    LOG(ERROR) << "[Melon] recording: no file: " << error;
    ShowError("The recording couldn't be saved (" + (error.empty() ? std::string("unknown error") : error) + ").");
    return;
  }
  // The Core serves the recording from its file (a long one is hundreds of MB).
  std::string body =
      base::WriteJson(base::DictValue().Set("path", path.AsUTF8Unsafe())).value_or(std::string("{}"));
  PostToCore("/clip", std::move(body), "application/json",
             base::BindOnce(
                 [](base::WeakPtr<Capture> self, base::FilePath path, std::optional<std::string> reply) {
                   const std::string id = IdOf(reply);
                   if (!self) {
                     return;
                   }
                   if (id.empty()) {
                     // No editor: the file in its folder instead.
#if BUILDFLAG(IS_WIN)
                     base::LaunchProcess(L"explorer.exe /select,\"" + path.value() + L"\"", base::LaunchOptions());
#endif
                     return;
                   }
                   std::string query = "clip=" + id + "&fps=" + base::NumberToString(30);
                   if (self->record_radius_ > 0) {
                     query += "&radius=" + base::NumberToString(self->record_radius_);
                   }
                   self->OpenStudio(self->record_page_, "videostudio", query);
                 },
                 weak_factory_.GetWeakPtr(), path));
}

void Capture::SendRecording(bool on) {
  shell_->SendEvent(base::DictValue().Set("type", "capture.recording").Set("on", on));
}

void Capture::ShowError(const std::string& message) {
  views::Widget* widget = shell_->GetWidget();
  chrome::ShowWarningMessageBoxAsync(widget ? widget->GetNativeWindow() : gfx::NativeWindow(), u"Screen Recording",
                                     base::UTF8ToUTF16(message));
}

}  // namespace melon
