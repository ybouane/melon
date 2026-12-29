#include "melon/desktop_shell/shell/capture.h"

#include <algorithm>
#include <cmath>
#include <optional>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/environment.h"
#include "base/barrier_closure.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/memory/ref_counted_memory.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/strings/stringprintf.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "build/build_config.h"
#include "chrome/browser/media/router/media_router_feature.h"
#include "chrome/browser/ui/simple_message_box.h"
#include "components/media_router/browser/media_router_dialog_controller.h"
#include "components/media_router/browser/media_router_metrics.h"
#include "components/viz/common/frame_sinks/copy_output_request.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents.h"
#include "content/public/common/isolated_world_ids.h"
#include "melon/desktop_shell/shell/capture_camera.h"
#include "melon/desktop_shell/shell/capture_hud.h"
#include "melon/desktop_shell/shell/capture_recorder.h"
#include "melon/desktop_shell/shell/element_shot_script.h"
#include "melon/desktop_shell/shell/i18n.h"
#include "melon/desktop_shell/shell/shell_view.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/resource_request_body.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/compositor/compositor.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/codec/png_codec.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/views/view.h"
#include "ui/views/window/client_view.h"
#include "ui/views/widget/widget.h"
#include "url/gurl.h"

#if BUILDFLAG(IS_LINUX)
#include "content/public/browser/desktop_capture.h"
#include "third_party/webrtc/modules/desktop_capture/desktop_capturer.h"
#include "third_party/webrtc/modules/desktop_capture/desktop_frame.h"
#endif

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

std::string EncodePNG(const SkBitmap& bitmap, bool keep_alpha = false) {
  std::optional<std::vector<uint8_t>> png = gfx::PNGCodec::EncodeBGRASkBitmap(bitmap, /*discard_transparency=*/!keep_alpha);
  return png ? std::string(png->begin(), png->end()) : std::string();
}

// One DevTools-protocol screenshot of a page, as the Mac engine's MelonScreenshotClient (melon_engine.mm): the whole
// scrollable page rendered at once (captureBeyondViewport), so fixed and sticky parts show once. Hands over the PNG
// ("" if none), then goes.
class ScreenshotClient : public content::DevToolsAgentHostClient {
 public:
  static void Capture(content::WebContents* contents, base::OnceCallback<void(std::string)> done) {
    new ScreenshotClient(content::DevToolsAgentHost::GetOrCreateFor(contents), std::move(done));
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

  ScreenshotClient(scoped_refptr<content::DevToolsAgentHost> host, base::OnceCallback<void(std::string)> done)
      : host_(std::move(host)), done_(std::move(done)) {
    host_->AttachClient(this);
    base::DictValue params;
    params.Set("format", "png");
    params.Set("captureBeyondViewport", true);
    params.Set("fromSurface", true);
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

// Cuts the window's rounded corners out of a grab of its frame: what the screen shows outside them (the desktop behind the
// window) is not the window, so those pixels become transparent, anti-aliased on the arc, as the Mac's window capture has them.
void CutCorners(SkBitmap& bitmap, int radius) {
  const int w = bitmap.width();
  const int h = bitmap.height();
  if (radius <= 0 || w < 2 * radius || h < 2 * radius) {
    return;
  }
  for (int dy = 0; dy < radius; ++dy) {
    for (int dx = 0; dx < radius; ++dx) {
      // The pixel's centre against the circle that is centred `radius` in from the corner.
      const float ox = radius - (dx + 0.5f);
      const float oy = radius - (dy + 0.5f);
      const float distance = std::sqrt(ox * ox + oy * oy);
      const float coverage = std::clamp(radius - distance + 0.5f, 0.0f, 1.0f);
      if (coverage >= 1.0f) {
        continue;
      }
      const int xs[2] = {dx, w - 1 - dx};
      const int ys[2] = {dy, h - 1 - dy};
      for (int y : ys) {
        for (int x : xs) {
          uint32_t* pixel = bitmap.getAddr32(x, y);
          const uint32_t a = static_cast<uint32_t>(coverage * 255.0f + 0.5f);
          const uint32_t b = ((*pixel & 0xFF) * a + 127) / 255;
          const uint32_t g = (((*pixel >> 8) & 0xFF) * a + 127) / 255;
          const uint32_t r = (((*pixel >> 16) & 0xFF) * a + 127) / 255;
          *pixel = (a << 24) | (r << 16) | (g << 8) | b;
        }
      }
    }
  }
}

// What the screen shows in `rect` (pixels), as it looks: the glass shows what is behind the window, as on the Mac.
SkBitmap GrabScreen(const gfx::Rect& rect) {
  SkBitmap bitmap;
  if (rect.IsEmpty() || !bitmap.tryAllocN32Pixels(rect.width(), rect.height(), /*isOpaque=*/false)) {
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

#if BUILDFLAG(IS_LINUX)
// One frame of the screen from Chromium's screen capture. On Wayland the frames start once the user has answered the
// desktop's ScreenCast dialog, so it asks until one arrives (or two minutes pass, or the dialog is refused).
class LinuxScreenGrab : public webrtc::DesktopCapturer::Callback {
 public:
  explicit LinuxScreenGrab(base::OnceCallback<void(std::string)> done)
      : capturer_(content::desktop_capture::CreateScreenCapturer(
            content::desktop_capture::CreateDesktopCaptureOptions(), /*for_snapshot=*/true)),
        done_(std::move(done)) {
    if (!capturer_) {
      LOG(ERROR) << "[Melon] screenshot: no screen capturer";
      return;
    }
    capturer_->SelectSource(webrtc::kFullDesktopScreenId);
    capturer_->Start(this);
    timer_.Start(FROM_HERE, base::Milliseconds(200), this, &LinuxScreenGrab::Ask);
  }

 private:
  void Ask() {
    if (++tries_ > 600) {
      timer_.Stop();
      return;
    }
    capturer_->CaptureFrame();
  }

  void OnCaptureResult(webrtc::DesktopCapturer::Result result, std::unique_ptr<webrtc::DesktopFrame> frame) override {
    if (!done_ || result == webrtc::DesktopCapturer::Result::ERROR_TEMPORARY) {
      return;
    }
    timer_.Stop();
    std::string png;
    if (result == webrtc::DesktopCapturer::Result::SUCCESS && frame) {
      const int width = frame->size().width();
      const int height = frame->size().height();
      SkBitmap bitmap;
      if (width > 0 && height > 0 && bitmap.tryAllocN32Pixels(width, height, /*isOpaque=*/false)) {
        for (int y = 0; y < height; ++y) {
          const uint32_t* from = reinterpret_cast<const uint32_t*>(frame->data() + y * frame->stride());
          uint32_t* row = bitmap.getAddr32(0, y);
          for (int x = 0; x < width; ++x) {
            row[x] = from[x] | 0xFF000000;
          }
        }
        png = EncodePNG(bitmap);
      }
    }
    std::move(done_).Run(std::move(png));
  }

  std::unique_ptr<webrtc::DesktopCapturer> capturer_;
  base::OnceCallback<void(std::string)> done_;
  base::RepeatingTimer timer_;
  int tries_ = 0;
};
#endif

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
    Shot(mode ? *mode : "viewport", command, page, contents, view);
  } else if (type == "capture.record") {
    const std::string* scope = command.FindString("scope");
    StartRecording(scope ? *scope : "tab", page, contents, view, command.FindDict("camera"),
                   command.FindBool("systemAudio").value_or(false));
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
                   content::WebContents* contents,
                   views::View* view) {
  if (mode == "window") {
    // A beat for the chooser to be gone from the screen.
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&Capture::CaptureWindow, weak_factory_.GetWeakPtr(), page),
        base::Milliseconds(150));
    return;
  }
  if (mode == "screen") {
    base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&Capture::CaptureScreen, weak_factory_.GetWeakPtr(), page),
        base::Milliseconds(150));
    return;
  }
  if (mode == "fullPage") {
    ScreenshotClient::Capture(
        contents,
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
    element_parts_.clear();
    contents->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(kElementShotScript, base::NullCallback(), kPickWorld);
    ElementStep(page, contents->GetWeakPtr(), ++element_run_, 0);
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
      // Dragged over the pane's frame: with developer tools docked the page is only a part of it.
      const base::DictValue* frame = command.FindDict("frame");
      if (frame && view) {
        source.Offset(frame->FindInt("x").value_or(0) - view->x(), frame->FindInt("y").value_or(0) - view->y());
        source.Intersect(gfx::Rect(view->size()));
      }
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

// Element (ScreenshotCapture.swift captureElement): the page script picks the element and brings it into view; each part
// is cut out of a copy of the page as it is on screen, so nothing is laid out again.
void Capture::ElementStep(const std::string& page, base::WeakPtr<content::WebContents> contents, int run, int steps) {
  // About two minutes of picking; a newer element shot ends this one.
  if (!contents || run != element_run_ || steps > 1200) {
    return;
  }
  contents->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(
      u"window.__melonShot ? window.__melonShot.step() : null",
      base::BindOnce(
          [](base::WeakPtr<Capture> self, std::string page, base::WeakPtr<content::WebContents> contents, int run,
             int steps, base::Value result) {
            if (!self || !contents || run != self->element_run_) {
              return;
            }
            const base::DictValue* reply = result.GetIfDict();
            if (!reply || reply->Find("cancel")) {
              self->element_parts_.clear();
              return;
            }
            if (const std::optional<double> wait = reply->FindDouble("wait")) {
              base::SingleThreadTaskRunner::GetCurrentDefault()->PostDelayedTask(
                  FROM_HERE, base::BindOnce(&Capture::ElementStep, self, page, contents, run, steps + 1),
                  base::Milliseconds(*wait));
              return;
            }
            const base::DictValue* tile = reply->FindDict("tile");
            content::RenderWidgetHostView* rwhv = contents->GetRenderWidgetHostView();
            if (!tile || !rwhv || !rwhv->IsSurfaceAvailableForCopy()) {
              self->FinishElement(page, contents.get());
              return;
            }
            rwhv->CopyFromSurface(
                gfx::Rect(), gfx::Size(), base::Seconds(3),
                base::BindOnce(&Capture::OnElementFrame, self, page, contents, run, steps, tile->Clone()));
          },
          weak_factory_.GetWeakPtr(), page, contents, run, steps),
      kPickWorld);
}

// One part of the element: cut out of the copy, kept with its place (top-left, pixels) in the whole.
void Capture::OnElementFrame(const std::string& page,
                             base::WeakPtr<content::WebContents> contents,
                             int run,
                             int steps,
                             base::DictValue tile,
                             const content::CopyFromSurfaceResult& result) {
  if (!contents || run != element_run_) {
    return;
  }
  const auto n = [&tile](const char* key) { return tile.FindDouble(key).value_or(0); };
  if (!result.has_value() || n("vw") <= 0) {
    FinishElement(page, contents.get());
    return;
  }
  const SkBitmap& shot = result->bitmap;
  const double k = shot.width() / n("vw");  // picture pixels per CSS px (page zoom x the screen's scale)
  const auto px = [k](double v) { return static_cast<int>(std::lround(v * k)); };
  gfx::Rect cut(px(n("sx")), px(n("sy")), px(n("sx") + n("sw")) - px(n("sx")), px(n("sy") + n("sh")) - px(n("sy")));
  cut.Intersect(gfx::Rect(shot.width(), shot.height()));
  SkBitmap part;
  if (cut.IsEmpty() || !part.tryAllocPixels(shot.info().makeWH(cut.width(), cut.height())) ||
      !shot.readPixels(part.pixmap(), cut.x(), cut.y())) {
    FinishElement(page, contents.get());
    return;
  }
  const gfx::Point at(cut.x() - px(n("sx") - n("dx")), cut.y() - px(n("sy") - n("dy")));
  element_parts_.emplace_back(std::move(part), at);
  ElementStep(page, contents, run, steps + 1);
}

// The parts put together, and the page left as it was.
void Capture::FinishElement(const std::string& page, content::WebContents* contents) {
  contents->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(
      u"window.__melonShot && window.__melonShot.cancel()", base::NullCallback(), kPickWorld);
  std::vector<std::pair<SkBitmap, gfx::Point>> parts = std::move(element_parts_);
  element_parts_.clear();
  gfx::Rect bounds;
  for (const auto& [part, at] : parts) {
    bounds.Union(gfx::Rect(at, gfx::Size(part.width(), part.height())));
  }
  SkBitmap whole;
  if (bounds.IsEmpty() || static_cast<int64_t>(bounds.width()) * bounds.height() > 120000000 ||
      !whole.tryAllocPixels(parts.front().first.info().makeWH(bounds.width(), bounds.height()))) {
    return;
  }
  whole.eraseColor(SK_ColorTRANSPARENT);
  for (const auto& [part, at] : parts) {
    whole.writePixels(part.pixmap(), at.x() - bounds.x(), at.y() - bounds.y());
  }
  // With its alpha: where nothing could be brought into view the picture is clear, not black.
  std::string png = EncodePNG(whole, /*keep_alpha=*/true);
  if (!png.empty()) {
    OpenShot(page, "element", std::move(png));
  }
}

void Capture::CaptureWindow(const std::string& page) {
#if BUILDFLAG(IS_WIN)
  views::Widget* widget = shell_->GetWidget();
  if (!widget) {
    return;
  }
  HWND hwnd = views::HWNDForWidget(widget);
  SkBitmap grab = GrabScreen(FrameOf(hwnd));
  const int radius = CornerRadiusOf(hwnd);
  if (!grab.isNull()) {
    CutCorners(grab, radius);
  }
  std::string png = EncodePNG(grab, /*keep_alpha=*/true);
  if (!png.empty()) {
    // The editor keeps the window's round corners (what is outside them on screen is not the window).
    OpenShot(page, "window", std::move(png), radius);
  }
#elif BUILDFLAG(IS_LINUX)
  // The window as the compositor composes it (Wayland lets a program read nothing of the desktop): its client area with its
  // transparency, so the editor puts its backdrop behind the rounded, glass window as on the Mac.
  views::Widget* widget = shell_->GetWidget();
  ui::Compositor* compositor = widget ? widget->GetCompositor() : nullptr;
  if (!compositor || !compositor->root_layer() || !widget->client_view()) {
    return;
  }
  const gfx::Rect client = widget->client_view()->ConvertRectToWidget(widget->client_view()->GetLocalBounds());
  const float scale = compositor->device_scale_factor();
  const bool square = widget->IsMaximized() || widget->IsFullscreen();
  auto request = std::make_unique<viz::CopyOutputRequest>(
      viz::CopyOutputRequest::ResultFormat::RGBA, viz::CopyOutputRequest::ResultDestination::kSystemMemory,
      base::BindOnce(
          [](base::WeakPtr<Capture> self, std::string page, int radius, std::unique_ptr<viz::CopyOutputResult> result) {
            if (!self || !result || result->IsEmpty()) {
              return;
            }
            auto scoped = result->ScopedAccessSkBitmap();
            std::optional<std::vector<uint8_t>> png =
                gfx::PNGCodec::EncodeBGRASkBitmap(scoped.GetOutScopedBitmap(), /*discard_transparency=*/false);
            if (png) {
              self->OpenShot(page, "window", std::string(png->begin(), png->end()), radius);
            }
          },
          weak_factory_.GetWeakPtr(), page, square ? 0 : static_cast<int>(12 * scale)));
  request->set_area(gfx::ScaleToEnclosingRect(client, scale));
  compositor->ScheduleFullRedraw();
  compositor->root_layer()->RequestCopyOfOutput(std::move(request));
#endif
}

void Capture::CaptureScreen(const std::string& page) {
#if BUILDFLAG(IS_WIN)
  views::Widget* widget = shell_->GetWidget();
  if (!widget) {
    return;
  }
  MONITORINFO info = {sizeof(info)};
  ::GetMonitorInfo(::MonitorFromWindow(views::HWNDForWidget(widget), MONITOR_DEFAULTTONEAREST), &info);
  std::string png = EncodePNG(GrabScreen(gfx::Rect(info.rcMonitor)));
  if (!png.empty()) {
    OpenShot(page, "screen", std::move(png));
  }
#elif BUILDFLAG(IS_LINUX)
  screen_grab_ = std::make_unique<LinuxScreenGrab>(base::BindOnce(
      [](base::WeakPtr<Capture> self, std::string page, std::string png) {
        if (self && !png.empty()) {
          self->OpenShot(page, "screen", std::move(png));
        }
      },
      weak_factory_.GetWeakPtr(), page));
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

void Capture::StartRecording(const std::string& scope,
                             const std::string& page,
                             content::WebContents* contents,
                             views::View* view,
                             const base::DictValue* camera,
                             bool system_audio) {
  if (recorder_ || camera_) {
    return;
  }
  record_audio_ = system_audio;
  LOG(INFO) << "[Melon] recording: " << scope << (system_audio ? " with system audio" : "");
#if BUILDFLAG(IS_WIN)
  views::Widget* widget = shell_->GetWidget();
  if (!widget) {
    return;
  }
  HWND hwnd = views::HWNDForWidget(widget);
  record_radius_ = 0;
  record_tint_.clear();
  record_scope_ = scope;
  if (scope == "window") {
    record_rect_ = FrameOf(hwnd);
    record_radius_ = CornerRadiusOf(hwnd);
  } else if (scope == "display") {
    MONITORINFO info = {sizeof(info)};
    ::GetMonitorInfo(::MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST), &info);
    record_rect_ = gfx::Rect(info.rcMonitor);
  } else {
    // The tab: its page where it is now (the UI squares its corners while it records).
    record_rect_ = display::win::GetScreenWin()->DIPToScreenRect(hwnd, view->GetBoundsInScreen());
  }
  record_page_ = page;
  record_tab_ = contents->GetWeakPtr();
  // A test run can see the error a failed start shows (MELON_TEST_RECORD_FAIL=<why>).
  if (std::optional<std::string> why = base::Environment::Create()->GetVar("MELON_TEST_RECORD_FAIL")) {
    ShowError(TrUtf8("Couldn't start recording.") + " (" + *why + ")");
    return;
  }
  // The camera first, as on the Mac (RecordingController.start): its bubble is up before the screen is read, and is
  // left out of it. Without a camera (none, or no access) the screen is recorded alone.
  if (camera) {
    const std::string* name = camera->FindString("camera");
    const std::string* mic = camera->FindString("mic");
    camera_ = std::make_unique<CameraBubble>(contents->GetBrowserContext(), widget->GetNativeWindow(),
                                             name ? *name : std::string(), mic ? *mic : std::string(),
                                             base::BindOnce(&Capture::RecordScreen, weak_factory_.GetWeakPtr()));
    return;
  }
  RecordScreen(false);
#elif BUILDFLAG(IS_LINUX)
  views::Widget* widget = shell_->GetWidget();
  if (!widget) {
    return;
  }
  record_scope_ = scope;
  record_page_ = page;
  record_tab_ = contents->GetWeakPtr();
  record_tint_.clear();
  // The window's 12 dip corners, in the recording's pixels (the compositor's scale), so the editor rounds exactly them.
  record_radius_ = scope == "window" && !widget->IsMaximized() && !widget->IsFullscreen() && widget->GetCompositor()
                       ? static_cast<int>(12 * widget->GetCompositor()->device_scale_factor() + 0.5f)
                       : 0;
  if (camera) {
    const std::string* name = camera->FindString("camera");
    const std::string* mic = camera->FindString("mic");
    camera_ = std::make_unique<CameraBubble>(contents->GetBrowserContext(), widget->GetNativeWindow(),
                                             name ? *name : std::string(), mic ? *mic : std::string(),
                                             base::BindOnce(&Capture::RecordScreen, weak_factory_.GetWeakPtr()));
    return;
  }
  RecordScreen(false);
#else
  ShowError(TrUtf8("Screen recording isn't available here."));
#endif
}

void Capture::RecordScreen(bool with_camera) {
#if BUILDFLAG(IS_WIN)
  if (!with_camera && camera_) {
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, std::move(camera_));
  }
  views::Widget* widget = shell_->GetWidget();
  if (!widget || recorder_) {
    return;
  }
  HWND hwnd = views::HWNDForWidget(widget);
  // A Glass window (a system backdrop shows through it) is recorded with its transparency, as the Mac's startGlass:
  // the window's own frames with their alpha, the backdrop's tone beside them for the editor to lay under it.
  bool glass = false;
  if (record_scope_ == "window" && base::win::GetVersion() >= base::win::Version::WIN11_22H2) {
    DWM_SYSTEMBACKDROP_TYPE backdrop = DWMSBT_NONE;
    glass = SUCCEEDED(::DwmGetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, &backdrop, sizeof(backdrop))) &&
            backdrop != DWMSBT_NONE && backdrop != DWMSBT_AUTO && widget->GetCompositor() &&
            !base::Environment::Create()->HasVar("MELON_TEST_NO_GLASS_RECORDING");
    if (glass) {
      // The system's acrylic: a light or dark frost, as the window's frame is.
      BOOL dark = FALSE;
      ::DwmGetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, &dark, sizeof(dark));
      record_tint_ = dark ? "202020B8" : "F3F3F3B8";
    }
  }
  // The stop HUD first, as on the Mac (recordings leave it out).
  hud_ = std::make_unique<CaptureHud>(widget->GetNativeWindow(),
                                      base::BindRepeating(&Capture::StopRecording, weak_factory_.GetWeakPtr()));
  recorder_ = std::make_unique<ScreenRecorder>();
  recorder_->SetSystemAudio(record_audio_, record_scope_ != "display");
  SendRecording(true);
  auto started = base::BindOnce(
      [](base::WeakPtr<Capture> self, std::string error) {
        if (!self || error.empty()) {
          return;
        }
        LOG(ERROR) << "[Melon] recording: couldn't start: " << error;
        self->glass_timer_.Stop();
        self->tab_timer_.Stop();
        self->tab_hold_.RunAndReset();
        self->hud_.reset();
        self->recorder_.reset();
        self->camera_.reset();
        self->SendRecording(false);
        self->ShowError(TrUtf8("Couldn't start recording.") + " (" + error + ")");
      },
      weak_factory_.GetWeakPtr());
  if (record_scope_ == "tab" && record_tab_) {
    // The tab's own frames, so the recording follows the page when the window moves or resizes and keeps to this tab when
    // another is in front (it is told to keep rendering meanwhile).
    tab_hold_ = record_tab_->IncrementCapturerCount(gfx::Size(), /*stay_hidden=*/false, /*stay_awake=*/false,
                                                    /*is_activity=*/false);
    record_tint_.clear();
    tab_pending_ = false;
    tab_frame_.reset();
    recorder_->StartFrames(record_rect_.size(), ScreenRecorder::NewPath(), std::move(started));
    tab_timer_.Start(FROM_HERE, base::Seconds(1) / ScreenRecorder::kFps,
                     base::BindRepeating(&Capture::TabFrame, base::Unretained(this)));
  } else if (glass) {
    recorder_->StartStacked(hwnd, widget->GetCompositor()->size(), ScreenRecorder::NewPath(), std::move(started));
    glass_pending_ = false;
    glass_timer_.Start(FROM_HERE, base::Seconds(1) / ScreenRecorder::kFps,
                       base::BindRepeating(&Capture::GlassFrame, base::Unretained(this)));
  } else {
    record_tint_.clear();
    recorder_->Start(record_scope_ == "window" ? hwnd : nullptr, record_rect_, ScreenRecorder::NewPath(),
                     std::move(started));
  }
#elif BUILDFLAG(IS_LINUX)
  if (!with_camera && camera_) {
    base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, std::move(camera_));
  }
  views::Widget* widget = shell_->GetWidget();
  if (!widget || recorder_ || !record_tab_) {
    return;
  }
  // The stop HUD first, as on the Mac; this program cannot keep it out of a screen recording, so it is out of a tab's.
  hud_ = std::make_unique<CaptureHud>(widget->GetNativeWindow(),
                                      base::BindRepeating(&Capture::StopRecording, weak_factory_.GetWeakPtr()));
  recorder_ = std::make_unique<ScreenRecorder>();
  SendRecording(true);
  recorder_->StartLinux(
      record_tab_->GetBrowserContext(), record_scope_, record_tab_.get(),
      widget->GetNativeWindow(), ScreenRecorder::NewPath(), record_audio_,
      base::BindOnce(
          [](base::WeakPtr<Capture> self, std::string error) {
            if (!self || error.empty()) {
              return;
            }
            LOG(ERROR) << "[Melon] recording: couldn't start: " << error;
            self->hud_.reset();
            self->recorder_.reset();
            self->camera_.reset();
            self->SendRecording(false);
            self->ShowError(TrUtf8("Couldn't start recording.") + " (" + error + ")");
          },
          weak_factory_.GetWeakPtr()));
#endif
}

void Capture::TabFrame() {
#if BUILDFLAG(IS_WIN)
  content::WebContents* tab = record_tab_.get();
  content::RenderWidgetHostView* view = tab ? tab->GetRenderWidgetHostView() : nullptr;
  if (!recorder_ || !view || tab_pending_) {
    return;
  }
  if (!view->IsSurfaceAvailableForCopy()) {
    // Nothing new to read (the page has no surface just now): the last frame is shown again, so the video keeps its time.
    if (!tab_frame_.drawsNothing()) {
      recorder_->PushTabFrame(tab_frame_, std::nullopt);
    }
    return;
  }
  tab_pending_ = true;
  view->CopyFromSurface(gfx::Rect(), gfx::Size(), base::Seconds(1),
                        base::BindOnce(&Capture::OnTabFrame, weak_factory_.GetWeakPtr()));
#endif
}

void Capture::OnTabFrame(const content::CopyFromSurfaceResult& result) {
#if BUILDFLAG(IS_WIN)
  tab_pending_ = false;
  content::WebContents* tab = record_tab_.get();
  views::Widget* widget = shell_->GetWidget();
  if (!recorder_ || !tab || !widget) {
    return;
  }
  if (!result.has_value()) {
    if (!tab_frame_.drawsNothing()) {
      recorder_->PushTabFrame(tab_frame_, std::nullopt);
    }
    return;
  }
  tab_frame_ = result->bitmap;
  // The pointer is drawn only while this tab is the one in front, over where its page is on screen now.
  std::optional<gfx::Point> pointer;
  if (tab->GetVisibility() == content::Visibility::VISIBLE && !widget->IsMinimized()) {
    if (content::RenderWidgetHostView* view = tab->GetRenderWidgetHostView()) {
      record_rect_ = display::win::GetScreenWin()->DIPToScreenRect(views::HWNDForWidget(widget), view->GetViewBounds());
      pointer = record_rect_.origin();
    }
  }
  recorder_->PushTabFrame(tab_frame_, pointer);
#endif
}

void Capture::GlassFrame() {
  views::Widget* widget = shell_->GetWidget();
  ui::Compositor* compositor = widget ? widget->GetCompositor() : nullptr;
  if (!recorder_ || !compositor || !compositor->root_layer()) {
    return;
  }
  // A still window gives no new frame: the last one is shown again, so the video keeps its time.
  if (glass_pending_) {
    if (!glass_frame_.drawsNothing()) {
      recorder_->PushFrame(glass_frame_);
    }
    if (base::TimeTicks::Now() - glass_asked_ < base::Milliseconds(500)) {
      return;
    }
  }
  glass_asked_ = base::TimeTicks::Now();
  compositor->ScheduleFullRedraw();
  // The window as Chrome composes it, before the system lays it over its backdrop: where the glass is, it's see-through.
  glass_pending_ = true;
  compositor->root_layer()->RequestCopyOfOutput(std::make_unique<viz::CopyOutputRequest>(
      viz::CopyOutputRequest::ResultFormat::RGBA, viz::CopyOutputRequest::ResultDestination::kSystemMemory,
      base::BindOnce(&Capture::OnGlassFrame, weak_factory_.GetWeakPtr())));
}

void Capture::OnGlassFrame(std::unique_ptr<viz::CopyOutputResult> result) {
  glass_pending_ = false;
  if (!recorder_ || !result || result->IsEmpty()) {
    return;
  }
  auto scoped = result->ScopedAccessSkBitmap();
  SkBitmap frame = scoped.GetOutScopedBitmap();
  if (!frame.drawsNothing()) {
    glass_frame_ = frame;
    recorder_->PushFrame(frame);
  }
}

std::string Capture::CameraPlace() const {
#if BUILDFLAG(IS_WIN)
  if (!camera_) {
    return std::string();
  }
  const gfx::Rect bubble = camera_->ScreenRect();
  gfx::Rect captured = record_rect_;
  if (record_scope_ == "window") {
    if (views::Widget* widget = shell_->GetWidget()) {
      captured = FrameOf(views::HWNDForWidget(widget));
    }
  }
  // RecordingController.cameraPlace: its centre (share of the width, and of the height from the top) and its size
  // (share of the shorter side); nothing when it wasn't over the recording.
  if (captured.IsEmpty() || bubble.IsEmpty() || !captured.Intersects(bubble)) {
    return std::string();
  }
  auto clamp = [](double v) { return std::clamp(v, 0.0, 1.0); };
  const gfx::Point centre = bubble.CenterPoint();
  return base::StringPrintf("%.4f,%.4f,%.4f", clamp(double(centre.x() - captured.x()) / captured.width()),
                            clamp(double(centre.y() - captured.y()) / captured.height()),
                            clamp(double(bubble.width()) / std::min(captured.width(), captured.height())));
#else
  return std::string();
#endif
}

void Capture::StopRecording() {
#if BUILDFLAG(IS_WIN) || BUILDFLAG(IS_LINUX)
  if (!recorder_) {
    return;
  }
  glass_timer_.Stop();
  glass_frame_.reset();
  tab_timer_.Stop();
  tab_frame_.reset();
  tab_pending_ = false;
  tab_hold_.RunAndReset();
  hud_.reset();
  std::unique_ptr<ScreenRecorder> recorder = std::move(recorder_);
  SendRecording(false);
  saved_path_.clear();
  saved_error_.clear();
  saved_camera_.clear();
  saved_place_ = CameraPlace();
  saved_offset_ = 0;
  const base::Time screen_start = recorder->start_time();
  base::RepeatingClosure both =
      base::BarrierClosure(camera_ ? 2 : 1, base::BindOnce(&Capture::OnRecordingStopped, weak_factory_.GetWeakPtr()));
  recorder->Stop(base::BindOnce(
      [](base::WeakPtr<Capture> self, base::RepeatingClosure both, base::FilePath path, std::string error) {
        if (self) {
          self->saved_path_ = path;
          self->saved_error_ = error;
        }
        both.Run();
      },
      weak_factory_.GetWeakPtr(), both));
  if (camera_) {
    // How many seconds after the screen's first frame the camera's began (CameraRecorder.stop).
    if (!screen_start.is_null() && !camera_->started_at().is_null()) {
      saved_offset_ = (camera_->started_at() - screen_start).InSecondsF();
    }
    camera_->Stop(base::BindOnce(
        [](base::WeakPtr<Capture> self, base::RepeatingClosure both, base::FilePath path) {
          LOG(INFO) << "[Melon] recording: camera file " << (path.empty() ? std::string("none (nothing was recorded)") : path.AsUTF8Unsafe());
          if (self) {
            self->saved_camera_ = path;
            base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, std::move(self->camera_));
          }
          both.Run();
        },
        weak_factory_.GetWeakPtr(), both));
  }
#endif
}

void Capture::OnRecordingStopped() {
  const base::FilePath path = saved_path_;
  if (path.empty()) {
    LOG(ERROR) << "[Melon] recording: no file: " << saved_error_;
    ShowError(TrUtf8("The recording couldn't be saved.") + " (" + (saved_error_.empty() ? std::string("unknown error") : saved_error_) + ")");
    return;
  }
  // The screen's query (BrowserModel.toolURL keeps this order), finished once the camera has its id too.
  std::string tail = "&fps=" + base::NumberToString(ScreenRecorder::kFps);
  if (record_radius_ > 0) {
    tail += "&radius=" + base::NumberToString(record_radius_);
  }
  if (!record_tint_.empty()) {
    tail += "&alpha=stacked&tint=" + record_tint_;
  }
  auto open = base::BindOnce(
      [](base::WeakPtr<Capture> self, base::FilePath path, std::string tail, std::optional<std::string> reply) {
        const std::string id = IdOf(reply);
        LOG(INFO) << "[Melon] recording: " << path << " -> clip " << (id.empty() ? "none" : id);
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
        const base::FilePath camera = self->saved_camera_;
        if (camera.empty()) {
          self->OpenStudio(self->record_page_, "videostudio", "clip=" + id + tail);
          return;
        }
        // The camera goes in as its own clip; without one (or if it can't be stashed) the screen opens alone.
        std::string body =
            base::WriteJson(base::DictValue().Set("path", camera.AsUTF8Unsafe())).value_or(std::string("{}"));
        PostToCore("/clip", std::move(body), "application/json",
                   base::BindOnce(
                       [](base::WeakPtr<Capture> self, std::string query, std::optional<std::string> reply) {
                         if (!self) {
                           return;
                         }
                         const std::string cam = IdOf(reply);
                         LOG(INFO) << "[Melon] recording: camera clip " << (cam.empty() ? "none" : cam);
                         if (!cam.empty()) {
                           query += "&cam=" + cam + "&camOffset=" + base::StringPrintf("%.3f", self->saved_offset_);
                           if (!self->saved_place_.empty()) {
                             query += "&camAt=" + self->saved_place_;
                           }
                         }
                         self->OpenStudio(self->record_page_, "videostudio", query);
                       },
                       self, "clip=" + id + tail));
      },
      weak_factory_.GetWeakPtr(), path, tail);
  // The Core serves the recording from its file (a long one is hundreds of MB).
  std::string body =
      base::WriteJson(base::DictValue().Set("path", path.AsUTF8Unsafe())).value_or(std::string("{}"));
  PostToCore("/clip", std::move(body), "application/json", std::move(open));
}

void Capture::SendRecording(bool on) {
  shell_->SendEvent(base::DictValue().Set("type", "capture.recording").Set("on", on));
}

void Capture::ShowError(const std::string& message) {
  views::Widget* widget = shell_->GetWidget();
  chrome::ShowWarningMessageBoxAsync(widget ? widget->GetNativeWindow() : gfx::NativeWindow(), Tr("Screen Recording"),
                                     base::UTF8ToUTF16(message));
}

}  // namespace melon
