#include "melon/desktop_shell/shell/capture_camera.h"

#include <algorithm>
#include <map>
#include <optional>
#include <utility>
#include <vector>

#include "base/base64.h"
#include "base/containers/span.h"
#include "base/environment.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/memory/ref_counted_memory.h"
#include "base/no_destructor.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/uuid.h"
#include "build/build_config.h"
#include "chrome/browser/media/webrtc/media_capture_devices_dispatcher.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_controller.h"
#include "content/public/browser/web_ui_data_source.h"
#include "content/public/browser/webui_config.h"
#include "content/public/browser/webui_config_map.h"
#include "content/public/common/url_constants.h"
#include "net/base/url_util.h"
#include "third_party/blink/public/common/mediastream/media_stream_request.h"
#include "third_party/blink/public/mojom/mediastream/media_stream.mojom.h"
#include "ui/aura/window.h"
#include "ui/base/hit_test.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/window/frame_view.h"
#include "url/gurl.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include <dwmapi.h>

#include "ui/display/win/screen_win.h"
#include "ui/views/win/hwnd_util.h"
#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif
#endif

namespace melon {

namespace {

constexpr char kHost[] = "melon-camera";

// CameraBubble.show: a 150 pt circle, 24 pt in from the window's bottom-left corner. The page around it leaves room for
// its shadow (the Mac panel's own).
constexpr int kDiameter = 150;
constexpr int kInset = 24;
constexpr int kSide = 16;
constexpr int kTop = 12;
constexpr int kBottom = 20;

// The page: the camera in a circle, mirrored, inside a 3 pt white ring (90 %) on black; recorded at 1280 × 720, 30 fps,
// 4 Mbit/s, with the microphone (CameraRecorder.start: H.264 + AAC 128 kbit/s where Chrome writes MP4).
constexpr char kHtml[] = R"(<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="camera.css"></head>
<body><div class="bubble"><video autoplay muted playsinline></video><p id="debug"></p></div><script src="camera.js"></script></body></html>
)";

constexpr char kCss[] = R"(html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent;
  user-select: none; cursor: default; }
.bubble { position: absolute; left: 16px; top: 12px; width: 150px; height: 150px; border-radius: 50%; overflow: hidden;
  background: #000; box-shadow: 0 5px 14px rgba(0, 0, 0, 0.42), 0 0 1px rgba(0, 0, 0, 0.5); }
.bubble::after { content: ""; position: absolute; inset: 0; border-radius: 50%; border: 3px solid rgba(255, 255, 255, 0.9); }
#debug { position: absolute; left: 12px; right: 12px; top: 40px; margin: 0; color: #fff; font: 11px sans-serif;
  text-align: center; z-index: 2; }
video { width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1); }
)";

constexpr char kJs[] = R"(const q = new URLSearchParams(location.search);
const video = document.querySelector('video');
const debug = (t) => { if (q.get('debug')) document.getElementById('debug').textContent += t + ' '; };
debug('js send:' + typeof (window.chrome && chrome.send));
const send = (m) => { debug(m.type); try { chrome.send('camera', [m]); } catch (e) { debug('ERR ' + e); } };
let recorder = null;
let stream = null;
let chain = Promise.resolve();
const pick = (all, kind, name) => {
  const of = all.filter((d) => d.kind === kind && d.deviceId);
  return (of.find((d) => d.label === name) || of.find((d) => d.deviceId === 'default') || of[0] || {}).deviceId;
};
const TYPES = ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4;codecs=avc1,opus', 'video/mp4',
  'video/webm;codecs=vp9,opus', 'video/webm'];
async function start() {
  if (q.get('debug')) send({ type: 'log', what: 'page' });
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const cam = pick(all, 'videoinput', q.get('camera'));
    const micName = q.get('mic');
    const mic = micName === 'none' ? null : pick(all, 'audioinput', micName);
    const video0 = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
    if (cam) video0.deviceId = { exact: cam };
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: video0, audio: micName === 'none' ? false : (mic ? { deviceId: { exact: mic } } : true) });
    } catch (e) {
      // No microphone to be had: the camera alone, as the Mac does.
      if (micName === 'none') throw e;
      stream = await navigator.mediaDevices.getUserMedia({ video: video0, audio: false });
    }
    if (q.get('debug')) send({ type: 'log', what: 'stream ' + stream.getTracks().map((t) => t.kind + ':' + t.readyState).join(',') });
    video.srcObject = stream;
    video.play().catch(() => {});
    const mimeType = TYPES.find((t) => MediaRecorder.isTypeSupported(t)) || '';
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4000000, audioBitsPerSecond: 128000 });
    recorder.ondataavailable = (e) => {
      if (!e.data || !e.data.size) return;
      const blob = e.data;
      chain = chain.then(() => new Promise((done) => {
        const r = new FileReader();
        r.onload = () => {
          const url = String(r.result);
          send({ type: 'chunk', data: url.slice(url.indexOf(';base64,') + 8) });
          done();
        };
        r.onerror = () => done();
        r.readAsDataURL(blob);
      }));
    };
    recorder.onerror = (e) => debug('recorder ' + (e.error && e.error.name));
    recorder.onstop = () => {
      chain = chain.then(() => send({ type: 'done' }));
      stream.getTracks().forEach((t) => t.stop());
    };
    recorder.start(1000);
    // Its clock starts now (the start event can wait for the first frame).
    send({ type: 'started', at: Date.now(), mime: recorder.mimeType });
    setTimeout(() => debug('v ' + video.videoWidth + 'x' + video.videoHeight), 1500);
  } catch (e) {
    debug('fail ' + e);
    send({ type: 'error', why: String((e && (e.name || e.message)) || e) });
  }
}
// Dragged anywhere by its body: the window follows the pointer (isMovableByWindowBackground).
document.querySelector('.bubble').addEventListener('pointerdown', (e) => {
  if (e.button === 0) send({ type: 'drag', x: e.clientX, y: e.clientY });
});
window.melonCameraStop = () => {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  else send({ type: 'done' });
};
start();
)";

std::map<content::WebContents*, CameraBubble*>& Bubbles() {
  static base::NoDestructor<std::map<content::WebContents*, CameraBubble*>> bubbles;
  return *bubbles;
}

std::string FileOf(const std::string& path) {
  return path.substr(0, path.find_first_of("?#"));
}

class CameraUI : public content::WebUIController {
 public:
  explicit CameraUI(content::WebUI* web_ui) : content::WebUIController(web_ui) {
    content::WebUIDataSource* source =
        content::WebUIDataSource::CreateAndAdd(web_ui->GetWebContents()->GetBrowserContext(), kHost);
    source->SetRequestFilter(
        base::BindRepeating([](const std::string& path) {
          const std::string file = FileOf(path);
          return file.empty() || file == "index.html" || file == "camera.css" || file == "camera.js";
        }),
        base::BindRepeating([](const std::string& path, content::WebUIDataSource::GotDataCallback done) {
          const std::string file = FileOf(path);
          std::string body = file == "camera.css" ? kCss : file == "camera.js" ? kJs : kHtml;
          std::move(done).Run(base::MakeRefCounted<base::RefCountedString>(std::move(body)));
        }));
    // Only the bubble's own page talks to it.
    CameraBubble* bubble = CameraBubble::ForContents(web_ui->GetWebContents());
    if (!bubble) {
      return;
    }
    bubble->Attach(web_ui);
    web_ui->RegisterMessageCallback("camera", base::BindRepeating(
                                                  [](content::WebContents* contents, const base::ListValue& args) {
                                                    if (CameraBubble* b = CameraBubble::ForContents(contents)) {
                                                      b->OnMessage(args);
                                                    }
                                                  },
                                                  web_ui->GetWebContents()));
  }
};

class CameraUIConfig : public content::WebUIConfig {
 public:
  CameraUIConfig() : content::WebUIConfig(content::kChromeUIScheme, kHost) {}
  std::unique_ptr<content::WebUIController> CreateWebUIController(content::WebUI* web_ui, const GURL&) override {
    return std::make_unique<CameraUI>(web_ui);
  }
};

// The bubble's page: the camera without asking (the app's own page), no page menu.
class BubbleContentsDelegate : public content::WebContentsDelegate {
 public:
  void RequestMediaAccessPermission(content::WebContents*,
                                    const content::MediaStreamRequest& request,
                                    content::MediaResponseCallback callback) override {
    CameraBubble::GrantAccess(request, std::move(callback));
  }
  bool CheckMediaAccessPermission(content::RenderFrameHost*,
                                  const url::Origin&,
                                  blink::mojom::MediaStreamType) override {
    return true;
  }
  bool HandleContextMenu(content::RenderFrameHost&, const content::ContextMenuParams&) override { return true; }
};

BubbleContentsDelegate* ContentsDelegate() {
  static base::NoDestructor<BubbleContentsDelegate> delegate;
  return delegate.get();
}

// Only the circle takes the pointer (the page drags the window from there).
class BubbleFrame : public views::FrameView {
 public:
  gfx::Rect GetBoundsForClientView() const override { return bounds(); }
  gfx::Rect GetWindowBoundsForClientBounds(const gfx::Rect& client_bounds) const override { return client_bounds; }
  int NonClientHitTest(const gfx::Point& p) override {
    const gfx::Rect circle(kSide, kTop, kDiameter, kDiameter);
    return circle.Contains(p) ? HTCLIENT : HTNOWHERE;
  }
};

class BubbleDelegate : public views::WidgetDelegate {
 public:
  BubbleDelegate() {
    SetCanResize(false);
    SetTitle(u"Camera");
  }
  std::unique_ptr<views::FrameView> CreateFrameView(views::Widget*) override {
    return std::make_unique<BubbleFrame>();
  }
};

}  // namespace

class CameraBubble::Writer {
 public:
  explicit Writer(const base::FilePath& path) : file_(path, base::File::FLAG_CREATE_ALWAYS | base::File::FLAG_WRITE) {}
  void Append(std::string bytes) {
    if (file_.IsValid() && !file_.WriteAtCurrentPosAndCheck(base::as_byte_span(bytes))) {
      file_.Close();
    }
  }
  void Close() { file_.Close(); }

 private:
  base::File file_;
};

// static
void CameraBubble::RegisterUI() {
  static bool registered = false;
  if (!registered) {
    registered = true;
    content::WebUIConfigMap::GetInstance().AddWebUIConfig(std::make_unique<CameraUIConfig>());
  }
}

// static
void CameraBubble::GrantAccess(const content::MediaStreamRequest& request, content::MediaResponseCallback callback) {
  auto pick = [](const blink::MediaStreamDevices& all, const std::vector<std::string>& wanted,
                 blink::mojom::MediaStreamType type) -> std::optional<blink::MediaStreamDevice> {
    for (const std::string& id : wanted) {
      for (const blink::MediaStreamDevice& device : all) {
        if (device.id == id) {
          return device;
        }
      }
      // Not listed yet (the list fills in as devices are first looked at): the one asked for, by its id.
      if (!id.empty()) {
        return blink::MediaStreamDevice(type, id, std::string());
      }
    }
    if (!all.empty()) {
      return all.front();
    }
    return std::nullopt;
  };
  MediaCaptureDevicesDispatcher* devices = MediaCaptureDevicesDispatcher::GetInstance();
  blink::mojom::StreamDevicesSet set;
  set.stream_devices.emplace_back(blink::mojom::StreamDevices::New());
  blink::mojom::StreamDevices& chosen = *set.stream_devices[0];
  if (request.video_type == blink::mojom::MediaStreamType::DEVICE_VIDEO_CAPTURE) {
    chosen.video_device =
        pick(devices->GetVideoCaptureDevices(), request.requested_video_device_ids, request.video_type);
  }
  if (request.audio_type == blink::mojom::MediaStreamType::DEVICE_AUDIO_CAPTURE) {
    chosen.audio_device =
        pick(devices->GetAudioCaptureDevices(), request.requested_audio_device_ids, request.audio_type);
  }
  const bool any = chosen.video_device.has_value() || chosen.audio_device.has_value();
  std::move(callback).Run(set,
                          any ? blink::mojom::MediaStreamRequestResult::OK
                              : blink::mojom::MediaStreamRequestResult::NO_HARDWARE,
                          nullptr);
}

// static
CameraBubble* CameraBubble::ForContents(content::WebContents* contents) {
  auto it = Bubbles().find(contents);
  return it == Bubbles().end() ? nullptr : it->second;
}

CameraBubble::CameraBubble(content::BrowserContext* context,
                           gfx::NativeWindow over,
                           const std::string& camera,
                           const std::string& mic,
                           base::OnceCallback<void(bool)> started)
    : started_(std::move(started)) {
  RegisterUI();
  base::FilePath dir;
  base::GetTempDir(&dir);
  path_ = dir.AppendASCII("melon-camera-" + base::Uuid::GenerateRandomV4().AsLowercaseString() + ".mp4");
  writer_ = base::SequenceBound<Writer>(
      base::ThreadPool::CreateSequencedTaskRunner({base::MayBlock(), base::TaskPriority::USER_VISIBLE}), path_);

  contents_ = content::WebContents::Create(content::WebContents::CreateParams(context));
  contents_->SetDelegate(ContentsDelegate());
  contents_->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
  Bubbles()[contents_.get()] = this;

  // Over the window's bottom-left corner (CameraBubble.show).
  gfx::Rect anchor;
  if (views::Widget* window = views::Widget::GetWidgetForNativeWindow(over)) {
    anchor = window->GetWindowBoundsInScreen();
  }
  delegate_ = std::make_unique<BubbleDelegate>();
  // A window's contents go through its delegate (the frame wraps them).
  views::WebView* view = delegate_->SetContentsView(std::make_unique<views::WebView>(context));
  widget_ = std::make_unique<views::Widget>();
  views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                   views::Widget::InitParams::TYPE_WINDOW);
  params.delegate = delegate_.get();
  params.remove_standard_frame = true;
  params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
  params.z_order = ui::ZOrderLevel::kFloatingUIElement;
  params.activatable = views::Widget::InitParams::Activatable::kNo;
  params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
  params.name = "MelonCameraBubble";
  params.bounds = gfx::Rect(anchor.x() + kInset - kSide, anchor.bottom() - kInset - kDiameter - kTop,
                            kDiameter + 2 * kSide, kDiameter + kTop + kBottom);
  widget_->Init(std::move(params));
  view->SetWebContents(contents_.get());
  contents_->GetNativeView()->SetTransparent(true);
#if BUILDFLAG(IS_WIN)
  HWND hwnd = views::HWNDForWidget(widget_.get());
  // No taskbar button, no system frame, corners or border: only the circle.
  ::SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ::GetWindowLongPtrW(hwnd, GWL_EXSTYLE) | WS_EX_TOOLWINDOW);
  const DWM_WINDOW_CORNER_PREFERENCE square = DWMWCP_DONOTROUND;
  ::DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, &square, sizeof(square));
  const COLORREF none = DWMWA_COLOR_NONE;
  ::DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, &none, sizeof(none));
  // Left out of screen recordings: the editor draws the camera (a test run can ask to see it in its screenshots).
  if (!base::Environment::Create()->HasVar("MELON_TEST_SHOW_HUD")) {
    ::SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE);
  }
#endif
  GURL url("chrome://melon-camera/");
  url = net::AppendQueryParameter(url, "camera", camera);
  url = net::AppendQueryParameter(url, "mic", mic.empty() ? std::string("default") : mic);
  if (base::Environment::Create()->HasVar("MELON_TEST_SHOW_HUD")) {
    url = net::AppendQueryParameter(url, "debug", "1");
  }
  contents_->GetController().LoadURL(url, content::Referrer(), ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
  widget_->ShowInactive();
  timeout_.Start(FROM_HERE, base::Seconds(10), base::BindOnce(&CameraBubble::Started, base::Unretained(this), false));
}

CameraBubble::~CameraBubble() {
  Bubbles().erase(contents_.get());
  if (widget_) {
    widget_->CloseNow();
  }
}

void CameraBubble::Attach(content::WebUI* web_ui) {
  web_ui_ = web_ui;
}

gfx::Rect CameraBubble::ScreenRect() const {
  if (!widget_) {
    return gfx::Rect();
  }
  const gfx::Rect window = widget_->GetWindowBoundsInScreen();
  const gfx::Rect circle(window.x() + kSide, window.y() + kTop, kDiameter, kDiameter);
#if BUILDFLAG(IS_WIN)
  return display::win::GetScreenWin()->DIPToScreenRect(views::HWNDForWidget(widget_.get()), circle);
#else
  return circle;
#endif
}

void CameraBubble::OnMessage(const base::ListValue& args) {
  const base::DictValue* message = args.size() == 1 ? args[0].GetIfDict() : nullptr;
  const std::string* type = message ? message->FindString("type") : nullptr;
  if (!type) {
    return;
  }
  if (*type == "log") {
    const std::string* what = message->FindString("what");
    LOG(ERROR) << "[Melon] camera page: " << (what ? *what : "");
  } else if (*type == "started") {
    started_at_ = base::Time::FromMillisecondsSinceUnixEpoch(message->FindDouble("at").value_or(0));
    if (const std::string* mime = message->FindString("mime")) {
      LOG(ERROR) << "[Melon] camera: recording " << *mime;
    }
    Started(true);
  } else if (*type == "error") {
    const std::string* why = message->FindString("why");
    LOG(ERROR) << "[Melon] camera: unavailable (" << (why ? *why : "?") << "); recording the screen only";
    Started(false);
  } else if (*type == "chunk") {
    const std::string* data = message->FindString("data");
    std::string bytes;
    if (data && base::Base64Decode(*data, &bytes) && !bytes.empty()) {
      written_ += static_cast<int64_t>(bytes.size());
      writer_.AsyncCall(&Writer::Append).WithArgs(std::move(bytes));
    }
  } else if (*type == "drag" && widget_) {
    // Not from inside the page's own message: the move loop runs until the button goes up.
    const gfx::Vector2d offset(message->FindDouble("x").value_or(kSide + kDiameter / 2),
                               message->FindDouble("y").value_or(kTop + kDiameter / 2));
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](base::WeakPtr<CameraBubble> self, gfx::Vector2d offset) {
                         if (self && self->widget_ && self->widget_->IsVisible()) {
                           self->widget_->RunMoveLoop(offset, views::Widget::MoveLoopSource::kMouse,
                                                      views::Widget::MoveLoopEscapeBehavior::kDontHide);
                         }
                       },
                       weak_factory_.GetWeakPtr(), offset));
  } else if (*type == "done") {
    Finished();
  }
}

void CameraBubble::Started(bool ok) {
  timeout_.Stop();
  if (started_) {
    std::move(started_).Run(ok);
  }
}

void CameraBubble::Stop(base::OnceCallback<void(base::FilePath)> done) {
  done_ = std::move(done);
  if (widget_) {
    widget_->Hide();
  }
  if (web_ui_) {
    web_ui_->CallJavascriptFunctionUnsafe("melonCameraStop");
  }
  // The last of the file comes within a moment; not forever.
  timeout_.Start(FROM_HERE, base::Seconds(5), base::BindOnce(&CameraBubble::Finished, base::Unretained(this)));
}

void CameraBubble::Finished() {
  timeout_.Stop();
  if (!done_) {
    return;
  }
  writer_.AsyncCall(&Writer::Close).Then(base::BindOnce(
      [](base::WeakPtr<CameraBubble> self) {
        if (!self || !self->done_) {
          return;
        }
        std::move(self->done_).Run(self->written_ > 0 ? self->path_ : base::FilePath());
      },
      weak_factory_.GetWeakPtr()));
}

}  // namespace melon
