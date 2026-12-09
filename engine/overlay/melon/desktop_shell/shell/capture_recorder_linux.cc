// Screen recording on Linux. A small page of the app (chrome://melon-screenrec, like the camera bubble's) records with
// MediaRecorder (H.264 in .mp4, like the other platforms) and hands its chunks to this program, which writes the file.
// What it records: the screen is Chromium's own capture (X11, or Wayland through the ScreenCast portal and PipeWire);
// a tab and the Melon window are read here (the page's surface, the compositor's output) and drawn into the recording.
#include <map>
#include <memory>
#include <utility>

#include "base/base64.h"
#include "base/containers/span.h"
#include "base/files/file.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "ui/base/page_transition_types.h"
#include "content/public/browser/web_contents.h"
#include "base/memory/ref_counted_memory.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/strings/stringprintf.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/threading/sequence_bound.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/common/chrome_paths.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/desktop_media_id.h"
#include "content/public/browser/desktop_streams_registry.h"
#include "content/public/browser/media_stream_request.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/render_process_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_controller.h"
#include "content/public/browser/web_ui_data_source.h"
#include "content/public/browser/webui_config.h"
#include "content/public/browser/webui_config_map.h"
#include "content/public/common/url_constants.h"
#include "melon/desktop_shell/shell/capture_recorder.h"
#include "third_party/blink/public/common/mediastream/media_stream_request.h"
#include "third_party/blink/public/mojom/mediastream/media_stream.mojom.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/display/screen.h"
#include "third_party/skia/include/core/SkCanvas.h"
#include "third_party/skia/include/core/SkPaint.h"
#include "third_party/skia/include/core/SkPath.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "third_party/skia/include/core/SkRRect.h"
#include "ui/aura/env.h"
#include "ui/aura/window.h"
#include "ui/events/event_constants.h"
#include "ui/aura/window_tree_host.h"
#include "ui/base/cursor/cursor.h"
#include "ui/base/cursor/mojom/cursor_type.mojom.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/views/widget/widget.h"
#include "ui/views/window/client_view.h"
#include "url/origin.h"
#include "ui/compositor/compositor.h"
#include "ui/compositor/layer.h"
#include "components/viz/common/frame_sinks/copy_output_request.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "content/public/browser/render_widget_host_view.h"
#include "content/public/browser/web_contents_media_capture_id.h"
#include "media/audio/audio_device_description.h"
#include <optional>
#include <vector>
#include "url/gurl.h"
#include "url/origin.h"

namespace melon {

namespace {

constexpr char kHost[] = "melon-screenrec";

constexpr char kHtml[] = R"(<!doctype html><html><head><meta charset="utf-8"></head><body><script src="rec.js"></script></body></html>)";

// Asks for the stream the browser registered for this page, records it at 30 fps, and sends the file's pieces back.
constexpr char kJs[] = R"(const send = (m) => chrome.send('screenrec', [m]);
// H.264 in MP4, like the other platforms' recordings (the editor decodes and exports from it).
const TYPES = ['video/mp4;codecs=avc1', 'video/mp4'];
// With sound: AAC if the build has an encoder, else Opus (the editor decodes both).
const AUDIO_TYPES = ['video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4;codecs=avc1,opus', ...TYPES];
let recorder = null;
let stream = null;
let chain = Promise.resolve();
// The system's sound (or the tab's), a stream of its own when the picture is not a capture stream.
let audioTracks = [];
const begin = (s) => {
  stream = s;
  audioTracks.forEach((t) => { if (!s.getAudioTracks().includes(t)) s.addTrack(t); });
  const types = s.getAudioTracks().length ? AUDIO_TYPES : TYPES;
  const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t)) || '';
  recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8000000, audioBitsPerSecond: 192000 });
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
  recorder.onstop = () => {
    chain = chain.then(() => send({ type: 'done' }));
    stream.getTracks().forEach((t) => t.stop());
  };
  recorder.start(1000);
  send({ type: 'started', at: Date.now() });
};
// A stream the browser registered (the screen), with the system's sound when asked (Chromium's loopback of the default
// output's monitor, taken with the picture); if that cannot be had the picture is recorded without it.
window.melonRecStart = async (id, kind, withAudio) => {
  const video = { mandatory: { chromeMediaSource: kind, chromeMediaSourceId: id, maxFrameRate: 30 } };
  try {
    let s = null;
    if (withAudio) {
      try {
        s = await navigator.mediaDevices.getUserMedia({
          audio: { mandatory: { chromeMediaSource: kind, chromeMediaSourceId: id } }, video });
      } catch (e) {
        send({ type: 'audio', ok: false, why: String((e && (e.name || e.message)) || e) });
      }
    }
    // The registered id is single-use: after a failure with sound the browser registers a second one.
    if (!s) {
      if (withAudio) { send({ type: 'retry' }); return; }
      s = await navigator.mediaDevices.getUserMedia({ audio: false, video });
    }
    begin(s);
  } catch (e) {
    send({ type: 'error', why: String((e && (e.name || e.message)) || e) });
  }
};
// The sound for a picture the browser reads itself (a tab, the window): the tab's own audio ('tab'), or the system's output.
window.melonRecAudio = async (id, kind) => {
  try {
    // The system's output is only offered with a picture (desktop capture): the browser answers with this page's own as
    // the picture, which is dropped here.
    const s = await navigator.mediaDevices.getUserMedia(
      kind === 'tab' ? {
        audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id } },
        video: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: id, maxFrameRate: 1 } } } : {
        audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id } },
        video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: id, maxFrameRate: 1 } } });
    s.getVideoTracks().forEach((t) => t.stop());
    audioTracks = s.getAudioTracks();
    send({ type: 'audioready', ok: audioTracks.length > 0 });
  } catch (e) {
    send({ type: 'audioready', ok: false, why: String((e && (e.name || e.message)) || e) });
  }
};
// Frames the browser reads from the page or the window and hands over as JPEGs, drawn on a canvas that is recorded.
let canvas = null;
let ctx = null;
let busy = false;
window.melonRecFrame = async (b64) => {
  if (busy) return;
  busy = true;
  try {
    const blob = await (await fetch('data:image/jpeg;base64,' + b64)).blob();
    const bitmap = await createImageBitmap(blob);
    if (!canvas) {
      canvas = document.createElement('canvas');
      canvas.width = bitmap.width & ~1;
      canvas.height = bitmap.height & ~1;
      ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      begin(canvas.captureStream(30));
    } else {
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    }
    bitmap.close();
  } catch (e) {
    if (!canvas) send({ type: 'error', why: String((e && (e.name || e.message)) || e) });
  }
  busy = false;
};
window.melonRecStop = () => {
  if (recorder && recorder.state !== 'inactive') recorder.stop();
  else send({ type: 'done' });
};
send({ type: 'ready' });
)";

// The mouse pointer, which neither the compositor's output nor a copy of a page's surface carries: drawn over the picture where
// it is (the macOS recorder shows it too). `area` is the picture's region in screen coordinates; the shape follows the cursor
// the window last asked for (arrow, hand, text), drawn as vectors since the system cursor image is not reachable from here.
SkBitmap WithPointer(const SkBitmap& source, const gfx::Rect& area, ui::mojom::CursorType type) {
  const gfx::Point at = display::Screen::Get()->GetCursorScreenPoint();
  if (source.drawsNothing() || area.IsEmpty() || !area.Contains(at)) {
    return source;
  }
  SkBitmap bitmap;
  bitmap.allocPixels(SkImageInfo::MakeN32Premul(source.width(), source.height()));
  if (!source.readPixels(bitmap.pixmap(), 0, 0)) {
    return source;
  }
  const float k = static_cast<float>(source.width()) / area.width();
  const float u = std::max(1.f, k) * 1.25f;  // one unit of the shapes below, in pixels
  SkCanvas canvas(bitmap);
  // A ring that opens and thins where the mouse was pressed (the Mac recorder's click highlight), for 0.45 s.
  {
    static bool was_down = false;
    static base::TimeTicks click_time;
    static gfx::Point click_at;
    const bool down = (aura::Env::GetInstance()->mouse_button_flags() & (ui::EF_LEFT_MOUSE_BUTTON | ui::EF_RIGHT_MOUSE_BUTTON)) != 0;
    if (down && !was_down) {
      click_time = base::TimeTicks::Now();
      click_at = at;
    }
    was_down = down;
    const double t = click_time.is_null() ? 2 : (base::TimeTicks::Now() - click_time).InSecondsF() / 0.45;
    if (t < 1) {
      SkPaint ring;
      ring.setAntiAlias(true);
      ring.setStyle(SkPaint::kStroke_Style);
      ring.setStrokeWidth(std::max(1.f, static_cast<float>(4 - 3 * t)) * std::max(1.f, k));
      ring.setColor(SkColorSetARGB(static_cast<int>(255 * (1 - t * 0.6)), 255, 214, 10));
      canvas.drawCircle((click_at.x() - area.x()) * k, (click_at.y() - area.y()) * k, (14 + 26 * t) * std::max(1.f, k), ring);
    }
  }
  canvas.translate((at.x() - area.x()) * k, (at.y() - area.y()) * k);
  canvas.scale(u, u);
  SkPaint fill, line;
  fill.setAntiAlias(true);
  fill.setColor(SK_ColorWHITE);
  line.setAntiAlias(true);
  line.setStyle(SkPaint::kStroke_Style);
  line.setStrokeWidth(1.1f);
  line.setStrokeJoin(SkPaint::kRound_Join);
  line.setColor(SK_ColorBLACK);
  SkPathBuilder shape;
  switch (type) {
    case ui::mojom::CursorType::kIBeam:
      canvas.translate(0, -8);
      line.setStrokeWidth(3.2f);
      line.setColor(SkColorSetARGB(200, 255, 255, 255));
      shape.moveTo(-3.5f, 0); shape.lineTo(3.5f, 0); shape.moveTo(0, 0); shape.lineTo(0, 16); shape.moveTo(-3.5f, 16); shape.lineTo(3.5f, 16);
      { const SkPath path = shape.detach(); canvas.drawPath(path, line);
      line.setStrokeWidth(1.3f);
      line.setColor(SK_ColorBLACK);
      canvas.drawPath(path, line); }
      break;
    case ui::mojom::CursorType::kHand: {
      canvas.translate(-5, 0);
      SkPathBuilder hand;
      hand.addRRect(SkRRect::MakeRectXY(SkRect::MakeXYWH(4.f, 0.f, 3.2f, 10.f), 1.6f, 1.6f));
      hand.addRRect(SkRRect::MakeRectXY(SkRect::MakeXYWH(4.f, 7.f, 12.f, 9.5f), 3.2f, 3.2f));
      const SkPath path = hand.detach();
      canvas.drawPath(path, fill);
      canvas.drawPath(path, line);
      break;
    }
    default:
      shape.moveTo(0, 0); shape.lineTo(0, 16); shape.lineTo(3.8f, 12.6f); shape.lineTo(6.8f, 19.f); shape.lineTo(9.3f, 17.9f);
      shape.lineTo(6.4f, 11.6f); shape.lineTo(11.3f, 11.6f); shape.close();
      const SkPath path = shape.detach();
      canvas.drawPath(path, fill);
      canvas.drawPath(path, line);
      break;
  }
  return bitmap;
}

ui::mojom::CursorType CursorOf(gfx::NativeWindow window) {
  aura::WindowTreeHost* host = window ? window->GetHost() : nullptr;
  const ui::Cursor cursor = host ? ui::Cursor(host->last_cursor()) : ui::Cursor();
  return cursor.type();
}

std::string FileOf(const std::string& path) {
  return path.substr(0, path.find_first_of("?#"));
}

}  // namespace

class ScreenRecorder::Worker : public content::WebContentsDelegate {
 public:
  class Writer {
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

  static std::map<content::WebContents*, Worker*>& All() {
    static base::NoDestructor<std::map<content::WebContents*, Worker*>> all;
    return *all;
  }

  using Grab = base::RepeatingCallback<void(base::OnceCallback<void(SkBitmap)>)>;

  // `grab`, when set, reads the pictures to record (a tab, the window); else `source` is a stream Chromium captures itself.
  // `audio`: the system's sound is recorded too; `tab_audio` ids (process, frame) name the page whose own audio it is (a tab
  // recording), else it is the system's output.
  Worker(content::BrowserContext* context,
         content::DesktopMediaID source,
         Grab grab,
         bool audio,
         std::pair<int, int> tab_audio,
         bool tab_sound,
         const base::FilePath& path,
         base::OnceCallback<void(std::string)> started)
      : source_(source),
        grab_(std::move(grab)),
        audio_(audio),
        tab_audio_(tab_audio),
        tab_sound_(tab_sound),
        path_(path),
        started_(std::move(started)) {
    writer_ = base::SequenceBound<Writer>(
        base::ThreadPool::CreateSequencedTaskRunner({base::MayBlock(), base::TaskPriority::USER_VISIBLE}), path_);
    contents_ = content::WebContents::Create(content::WebContents::CreateParams(context));
    contents_->SetDelegate(this);
    All()[contents_.get()] = this;
    contents_->GetController().LoadURL(GURL("chrome://melon-screenrec/"), content::Referrer(),
                                       ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
    timeout_.Start(FROM_HERE, base::Seconds(120), base::BindOnce(&Worker::Started, base::Unretained(this), "timed out"));
  }
  ~Worker() override { All().erase(contents_.get()); }

  void Attach(content::WebUI* web_ui) { web_ui_ = web_ui; }
  base::Time started_at() const { return started_at_; }
  const base::FilePath& path() const { return path_; }

  void Stop(base::OnceCallback<void(base::FilePath, std::string)> done) {
    done_ = std::move(done);
    pump_.Stop();
    if (web_ui_) {
      web_ui_->CallJavascriptFunctionUnsafe("melonRecStop");
    }
    timeout_.Start(FROM_HERE, base::Seconds(5), base::BindOnce(&Worker::Finished, base::Unretained(this)));
  }

  void OnMessage(const base::ListValue& args) {
    const base::DictValue* message = args.size() == 1 ? args[0].GetIfDict() : nullptr;
    const std::string* type = message ? message->FindString("type") : nullptr;
    if (!type) {
      return;
    }
    if (*type == "ready") {
      if (!grab_) {
        StartStream(audio_);
      } else if (audio_) {
        // The sound first, so it is in the recording from its first frame; the pictures follow.
        StartAudio();
      } else {
        StartPump();
      }
    } else if (*type == "audioready") {
      if (!message->FindBool("ok").value_or(false)) {
        const std::string* why = message->FindString("why");
        if (tab_sound_) {
          // The tab's own sound is not offered to this page here (the browser's tab-capture check refuses it): the system's
          // output stands in for it, so the clip has sound all the same.
          LOG(WARNING) << "[Melon] recording: no tab audio (" << (why ? *why : std::string("no audio track"))
                       << "); using the system's output";
          tab_sound_ = false;
          StartAudio();
          return;
        }
        LOG(WARNING) << "[Melon] recording: no system audio: " << (why ? *why : std::string("no audio track"));
      }
      StartPump();
    } else if (*type == "retry") {
      LOG(WARNING) << "[Melon] recording: system audio unavailable, recording the picture alone";
      StartStream(false);
    } else if (*type == "audio") {
      const std::string* why = message->FindString("why");
      LOG(WARNING) << "[Melon] recording: no system audio: " << (why ? *why : std::string("unknown"));
    } else if (*type == "started") {
      started_at_ = base::Time::FromMillisecondsSinceUnixEpoch(message->FindDouble("at").value_or(0));
      Started(std::string());
    } else if (*type == "error") {
      const std::string* why = message->FindString("why");
      Started(why ? *why : std::string("unknown"));
    } else if (*type == "chunk") {
      const std::string* data = message->FindString("data");
      std::string bytes;
      if (data && base::Base64Decode(*data, &bytes) && !bytes.empty()) {
        written_ += static_cast<int64_t>(bytes.size());
        writer_.AsyncCall(&Writer::Append).WithArgs(std::move(bytes));
      }
    } else if (*type == "done") {
      Finished();
    }
  }

  // content::WebContentsDelegate: the app's own page may record what the browser registered for it.
  void RequestMediaAccessPermission(content::WebContents*,
                                    const content::MediaStreamRequest& request,
                                    content::MediaResponseCallback callback) override {
    blink::mojom::StreamDevicesSet set;
    set.stream_devices.emplace_back(blink::mojom::StreamDevices::New());
    const bool desktop_audio = request.audio_type == blink::mojom::MediaStreamType::GUM_DESKTOP_AUDIO_CAPTURE;
    const bool tab_audio = request.audio_type == blink::mojom::MediaStreamType::GUM_TAB_AUDIO_CAPTURE;
    const bool plain_audio = request.audio_type == blink::mojom::MediaStreamType::DEVICE_AUDIO_CAPTURE;
    const bool has_video = request.video_type != blink::mojom::MediaStreamType::NO_SERVICE;
    bool ok = true;
    if (has_video) {
      ok = (request.video_type == blink::mojom::MediaStreamType::GUM_DESKTOP_VIDEO_CAPTURE ||
            request.video_type == blink::mojom::MediaStreamType::GUM_TAB_VIDEO_CAPTURE) &&
           !request.requested_video_device_ids.empty();
    } else {
      ok = desktop_audio || tab_audio || plain_audio;
    }
    content::DesktopMediaID resolved;  // what the registry's id stands for
    if (ok && has_video) {
      // What the page holds is the registry's stream id; the capture device wants the source it stands for (as Chrome's
      // DesktopCaptureAccessHandler resolves it). Passing the raw id made the launch fail before any capturer existed.
      const content::DesktopMediaID media_id = content::DesktopStreamsRegistry::GetInstance()->RequestMediaForStreamId(
          request.requested_video_device_ids[0], request.render_process_id, request.render_frame_id,
          url::Origin::Create(request.security_origin),
          request.video_type == blink::mojom::MediaStreamType::GUM_TAB_VIDEO_CAPTURE ? content::kRegistryStreamTypeTab
                                                                                      : content::kRegistryStreamTypeDesktop);
      resolved = media_id;
      if (media_id.type == content::DesktopMediaID::TYPE_NONE) {
        ok = false;
      } else {
        set.stream_devices[0]->video_device = blink::MediaStreamDevice(request.video_type, media_id.ToString(), "Screen");
      }
    }
    if (ok && (desktop_audio || tab_audio || plain_audio)) {
      if (tab_audio) {
        // A tab's own sound, asked together with the tab's picture (the tab capture the registry verifies): the device is the
        // page's capture id, as Chrome's TabCaptureAccessHandler hands it over.
        if (resolved.type == content::DesktopMediaID::TYPE_NONE) {
          ok = false;
        } else {
          set.stream_devices[0]->audio_device = blink::MediaStreamDevice(request.audio_type, resolved.ToString(), "Tab audio");
        }
      } else {
        // The system's sound: Chromium's loopback input (the default output's monitor through PulseAudio / PipeWire).
        set.stream_devices[0]->audio_device = blink::MediaStreamDevice(
            request.audio_type, media::AudioDeviceDescription::kLoopbackInputDeviceId, "System audio");
      }
    }
    if (!ok) {
      set.stream_devices.clear();  // a refusal carries no devices (the browser checks)
    }
    std::move(callback).Run(set,
                            ok ? blink::mojom::MediaStreamRequestResult::OK
                               : blink::mojom::MediaStreamRequestResult::NOT_SUPPORTED,
                            nullptr);
  }
  bool CheckMediaAccessPermission(content::RenderFrameHost*, const url::Origin&, blink::mojom::MediaStreamType) override {
    return true;
  }

 private:
  void StartPump() {
    pump_.Start(FROM_HERE, base::Seconds(1) / ScreenRecorder::kFps, base::BindRepeating(&Worker::Pump, base::Unretained(this)));
  }

  // The stream the page may ask for: registered for this frame, once.
  void StartStream(bool with_audio) {
    content::RenderFrameHost* frame = contents_->GetPrimaryMainFrame();
    // A tab is read by tab capture (no prompt, the page's own pixels); the window and the screen by desktop capture.
    const bool tab = source_.type == content::DesktopMediaID::TYPE_WEB_CONTENTS;
    const std::string id = content::DesktopStreamsRegistry::GetInstance()->RegisterStream(
        frame->GetProcess()->GetDeprecatedID(), frame->GetRoutingID(), frame->GetLastCommittedOrigin(), source_,
        tab ? content::kRegistryStreamTypeTab : content::kRegistryStreamTypeDesktop);
    web_ui_->CallJavascriptFunctionUnsafe("melonRecStart", base::Value(id), base::Value(tab ? "tab" : "desktop"),
                                          base::Value(with_audio));
  }

  // The sound for the pictures read here: the recorded tab's own audio, or the system's output (the window).
  void StartAudio() {
    if (tab_sound_ && tab_audio_.second != 0) {
      content::RenderFrameHost* frame = contents_->GetPrimaryMainFrame();
      const content::DesktopMediaID tab_source(content::DesktopMediaID::TYPE_WEB_CONTENTS, content::DesktopMediaID::kNullId,
                                               content::WebContentsMediaCaptureId(tab_audio_.first, tab_audio_.second));
      const std::string id = content::DesktopStreamsRegistry::GetInstance()->RegisterStream(
          frame->GetProcess()->GetDeprecatedID(), frame->GetRoutingID(), frame->GetLastCommittedOrigin(), tab_source,
          content::kRegistryStreamTypeTab);
      web_ui_->CallJavascriptFunctionUnsafe("melonRecAudio", base::Value(id), base::Value("tab"));
    } else {
      content::RenderFrameHost* frame = contents_->GetPrimaryMainFrame();
      // The system's output is only offered with a picture (desktop capture), so the "picture" is this hidden page itself
      // (a web contents id the capture device knows how to read: the window's active tab, which is on screen); the page drops
      // it and keeps the sound.
      const content::DesktopMediaID self(
          content::DesktopMediaID::TYPE_WEB_CONTENTS, content::DesktopMediaID::kNullId,
          tab_audio_.second != 0 ? content::WebContentsMediaCaptureId(tab_audio_.first, tab_audio_.second)
                                 : content::WebContentsMediaCaptureId(frame->GetProcess()->GetDeprecatedID(), frame->GetRoutingID()));
      const std::string id = content::DesktopStreamsRegistry::GetInstance()->RegisterStream(
          frame->GetProcess()->GetDeprecatedID(), frame->GetRoutingID(), frame->GetLastCommittedOrigin(), self,
          content::kRegistryStreamTypeDesktop);
      web_ui_->CallJavascriptFunctionUnsafe("melonRecAudio", base::Value(id), base::Value("system"));
    }
  }

  // One picture at a time, at the frame rate or slower: JPEG, to the page, which draws it.
  void Pump() {
    if (pending_ || !web_ui_ || done_) {
      return;
    }
    pending_ = true;
    grab_.Run(base::BindOnce(
        [](base::WeakPtr<Worker> self, SkBitmap bitmap) {
          if (!self) {
            return;
          }
          self->pending_ = false;
          if (bitmap.drawsNothing() || !self->web_ui_) {
            return;
          }
          std::optional<std::vector<uint8_t>> jpeg = gfx::JPEGCodec::Encode(bitmap, 88);
          if (jpeg) {
            self->web_ui_->CallJavascriptFunctionUnsafe("melonRecFrame", base::Value(base::Base64Encode(*jpeg)));
          }
        },
        weak_factory_.GetWeakPtr()));
  }

  void Started(const std::string& error) {
    timeout_.Stop();
    if (started_) {
      std::move(started_).Run(error);
    }
  }
  void Finished() {
    timeout_.Stop();
    pump_.Stop();
    if (!done_) {
      return;
    }
    writer_.AsyncCall(&Writer::Close).Then(base::BindOnce(
        [](base::WeakPtr<Worker> self) {
          if (!self || !self->done_) {
            return;
          }
          if (self->written_ > 0) {
            std::move(self->done_).Run(self->path_, std::string());
          } else {
            std::move(self->done_).Run(base::FilePath(), "nothing was recorded");
          }
        },
        weak_factory_.GetWeakPtr()));
  }

  content::DesktopMediaID source_;
  Grab grab_;
  bool audio_ = false;
  // The page (process, frame) the recording reads: its own sound for a tab recording, else the picture the system's sound
  // is asked with.
  std::pair<int, int> tab_audio_;
  bool tab_sound_ = false;
  base::RepeatingTimer pump_;
  bool pending_ = false;
  base::FilePath path_;
  base::OnceCallback<void(std::string)> started_;
  base::OnceCallback<void(base::FilePath, std::string)> done_;
  base::SequenceBound<Writer> writer_;
  std::unique_ptr<content::WebContents> contents_;
  raw_ptr<content::WebUI> web_ui_ = nullptr;
  base::OneShotTimer timeout_;
  base::Time started_at_;
  int64_t written_ = 0;
  base::WeakPtrFactory<Worker> weak_factory_{this};
};

namespace {

class RecorderUI : public content::WebUIController {
 public:
  explicit RecorderUI(content::WebUI* web_ui) : content::WebUIController(web_ui) {
    content::WebUIDataSource* source =
        content::WebUIDataSource::CreateAndAdd(web_ui->GetWebContents()->GetBrowserContext(), kHost);
    source->SetRequestFilter(
        base::BindRepeating([](const std::string& path) {
          const std::string file = FileOf(path);
          return file.empty() || file == "index.html" || file == "rec.js";
        }),
        base::BindRepeating([](const std::string& path, content::WebUIDataSource::GotDataCallback done) {
          std::string body = FileOf(path) == "rec.js" ? kJs : kHtml;
          std::move(done).Run(base::MakeRefCounted<base::RefCountedString>(std::move(body)));
        }));
    auto it = ScreenRecorder::Worker::All().find(web_ui->GetWebContents());
    if (it == ScreenRecorder::Worker::All().end()) {
      return;
    }
    it->second->Attach(web_ui);
    web_ui->RegisterMessageCallback("screenrec", base::BindRepeating(
                                                     [](content::WebContents* contents, const base::ListValue& args) {
                                                       auto it = ScreenRecorder::Worker::All().find(contents);
                                                       if (it != ScreenRecorder::Worker::All().end()) {
                                                         it->second->OnMessage(args);
                                                       }
                                                     },
                                                     web_ui->GetWebContents()));
  }
};

class RecorderUIConfig : public content::WebUIConfig {
 public:
  RecorderUIConfig() : content::WebUIConfig(content::kChromeUIScheme, kHost) {}
  std::unique_ptr<content::WebUIController> CreateWebUIController(content::WebUI* web_ui, const GURL&) override {
    return std::make_unique<RecorderUI>(web_ui);
  }
};

}  // namespace

ScreenRecorder::ScreenRecorder() = default;
// Linux takes the sound as an argument of StartLinux.
void ScreenRecorder::SetSystemAudio(bool on, bool app_only) {
  system_audio_ = on;
  app_audio_ = app_only;
}
ScreenRecorder::~ScreenRecorder() = default;

// static
base::FilePath ScreenRecorder::NewPath() {
  base::FilePath dir;
  if (!base::PathService::Get(chrome::DIR_USER_VIDEOS, &dir) || !base::CreateDirectory(dir)) {
    base::GetTempDir(&dir);
  }
  base::Time::Exploded t;
  base::Time::Now().LocalExplode(&t);
  return base::GetUniquePath(dir.AppendASCII(base::StringPrintf("Melon Recording %04d-%02d-%02d at %02d.%02d.%02d.mp4",
                                                                 t.year, t.month, t.day_of_month, t.hour, t.minute,
                                                                 t.second)));
}

void ScreenRecorder::StartLinux(content::BrowserContext* context,
                                const std::string& scope,
                                content::WebContents* tab,
                                gfx::NativeWindow window,
                                const base::FilePath& path,
                                bool system_audio,
                                base::OnceCallback<void(std::string error)> started) {
  static bool registered = false;
  if (!registered) {
    registered = true;
    content::WebUIConfigMap::GetInstance().AddWebUIConfig(std::make_unique<RecorderUIConfig>());
  }
  content::DesktopMediaID source;
  Worker::Grab grab;
  if (scope == "display") {
    // Chromium's own screen capture (X11; on Wayland the desktop's ScreenCast portal, which Chromium asks once).
    source = content::DesktopMediaID(content::DesktopMediaID::TYPE_SCREEN, -1 /* the whole desktop */);
  } else if (scope == "window" && window) {
    // The window as the compositor composes it, read here and drawn into the recording.
    grab = base::BindRepeating(
        [](base::WeakPtr<views::Widget> widget, base::OnceCallback<void(SkBitmap)> done) {
          ui::Compositor* compositor = widget ? widget->GetCompositor() : nullptr;
          if (!compositor || !compositor->root_layer() || !widget->client_view()) {
            std::move(done).Run(SkBitmap());
            return;
          }
          auto request = std::make_unique<viz::CopyOutputRequest>(
              viz::CopyOutputRequest::ResultFormat::RGBA, viz::CopyOutputRequest::ResultDestination::kSystemMemory,
              base::BindOnce(
                  [](base::OnceCallback<void(SkBitmap)> done, base::WeakPtr<views::Widget> widget, gfx::Rect area,
                     std::unique_ptr<viz::CopyOutputResult> result) {
                    SkBitmap bitmap;
                    if (result && !result->IsEmpty()) {
                      auto scoped = result->ScopedAccessSkBitmap();
                      bitmap.allocPixels(scoped.GetOutScopedBitmap().info());
                      scoped.GetOutScopedBitmap().readPixels(bitmap.pixmap(), 0, 0);
                      if (widget) {
                        bitmap = WithPointer(bitmap, area, CursorOf(widget->GetNativeWindow()));
                      }
                    }
                    std::move(done).Run(std::move(bitmap));
                  },
                  std::move(done), widget, widget->client_view()->GetBoundsInScreen()));
          const gfx::Rect client = widget->client_view()->ConvertRectToWidget(widget->client_view()->GetLocalBounds());
          request->set_area(gfx::ScaleToEnclosingRect(client, compositor->device_scale_factor()));
          compositor->root_layer()->RequestCopyOfOutput(std::move(request));
        },
        views::Widget::GetWidgetForNativeWindow(window)->GetWeakPtr());
  } else if (tab) {
    // The page as it shows, read from its view.
    grab = base::BindRepeating(
        [](base::WeakPtr<content::WebContents> contents, base::OnceCallback<void(SkBitmap)> done) {
          content::RenderWidgetHostView* view = contents ? contents->GetRenderWidgetHostView() : nullptr;
          if (!view || !view->IsSurfaceAvailableForCopy()) {
            std::move(done).Run(SkBitmap());
            return;
          }
          view->CopyFromSurface(gfx::Rect(), gfx::Size(), base::Seconds(1),
                                base::BindOnce(
                                    [](base::OnceCallback<void(SkBitmap)> done, base::WeakPtr<content::WebContents> contents,
                                       const content::CopyFromSurfaceResult& result) {
                                      if (!result.has_value() || !contents || !contents->GetRenderWidgetHostView()) {
                                        std::move(done).Run(SkBitmap());
                                        return;
                                      }
                                      // The pointer over the page, when it is inside it.
                                      content::RenderWidgetHostView* view = contents->GetRenderWidgetHostView();
                                      std::move(done).Run(WithPointer(result->bitmap, view->GetViewBounds(),
                                                                      CursorOf(contents->GetTopLevelNativeWindow())));
                                    },
                                    std::move(done), contents));
        },
        tab->GetWeakPtr());
  } else {
    std::move(started).Run("nothing to record");
    return;
  }
  path_ = path;
  // A tab's own audio (that tab only); the window and the screen take the system's output.
  std::pair<int, int> tab_audio(0, 0);
  if (system_audio && (scope == "tab" || scope == "window") && tab) {
    content::RenderFrameHost* frame = tab->GetPrimaryMainFrame();
    tab_audio = {frame->GetProcess()->GetDeprecatedID(), frame->GetRoutingID()};
  }
  worker_ = std::make_unique<Worker>(context, source, std::move(grab), system_audio, tab_audio, scope == "tab", path, base::BindOnce(
      [](base::WeakPtr<ScreenRecorder> self, base::OnceCallback<void(std::string)> started, std::string error) {
        if (self && error.empty()) {
          self->start_time_ = self->worker_->started_at();
        }
        std::move(started).Run(error);
      },
      weak_factory_.GetWeakPtr(), std::move(started)));
}

void ScreenRecorder::Stop(base::OnceCallback<void(base::FilePath path, std::string error)> done) {
  if (!worker_) {
    std::move(done).Run(base::FilePath(), "not recording");
    return;
  }
  // The worker outlives this object (the caller drops the recorder at once; the page finishes the file a moment later).
  Worker* raw = worker_.get();
  raw->Stop(base::BindOnce(
      [](std::unique_ptr<Worker> owned, base::OnceCallback<void(base::FilePath, std::string)> done, base::FilePath path,
         std::string error) {
        std::move(done).Run(path, error);
        base::SequencedTaskRunner::GetCurrentDefault()->DeleteSoon(FROM_HERE, std::move(owned));
      },
      std::move(worker_), std::move(done)));
}

}  // namespace melon
