#include "melon/desktop_shell/shell/capture_recorder.h"

#include <windows.h>

#include <dwmapi.h>
#include <mfapi.h>
#include <mferror.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <wrl/client.h>

#include <algorithm>
#include <utility>
#include <vector>

#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/path_service.h"
#include "base/strings/stringprintf.h"
#include "base/task/bind_post_task.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/time/time.h"
#include "chrome/common/chrome_paths.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "third_party/libyuv/include/libyuv/convert_from_argb.h"
#include "third_party/libyuv/include/libyuv/scale_argb.h"

namespace melon {

namespace {

using Microsoft::WRL::ComPtr;

// The largest frame the H.264 encoders take (level 5.1); a bigger screen is scaled down to fit.
constexpr int kMaxWidth = 4096;
constexpr int kMaxHeight = 2304;

std::string Why(const char* what, HRESULT hr) {
  return base::StringPrintf("%s failed (0x%08lX)", what, static_cast<unsigned long>(hr));
}

}  // namespace

// Lives on the recorder's own thread (COM initialised there), from Start to Stop.
class ScreenRecorder::Worker {
 public:
  ~Worker() { Release(); }

  std::string Start(HWND follow, const gfx::Rect& rect, const base::FilePath& path) {
    follow_ = follow;
    origin_ = rect.origin();
    // H.264 wants even sizes.
    src_w_ = rect.width() & ~1;
    src_h_ = rect.height() & ~1;
    if (src_w_ < 16 || src_h_ < 16) {
      return "nothing to record";
    }
    const double fit = std::min({1.0, double(kMaxWidth) / src_w_, double(kMaxHeight) / src_h_});
    out_w_ = static_cast<int>(src_w_ * fit) & ~1;
    out_h_ = static_cast<int>(src_h_ * fit) & ~1;
    std::string error = Begin(path, out_h_);
    if (!error.empty()) {
      return error;
    }

    screen_ = ::GetDC(nullptr);
    memory_ = ::CreateCompatibleDC(screen_);
    BITMAPINFO info = {};
    info.bmiHeader.biSize = sizeof(info.bmiHeader);
    info.bmiHeader.biWidth = src_w_;
    info.bmiHeader.biHeight = -src_h_;  // top-down
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    bitmap_ = ::CreateDIBSection(memory_, &info, DIB_RGB_COLORS, &bits_, nullptr, 0);
    if (!bitmap_ || !bits_) {
      return "The screen can't be read";
    }
    old_bitmap_ = ::SelectObject(memory_, bitmap_);
    if (out_w_ != src_w_ || out_h_ != src_h_) {
      scaled_.resize(static_cast<size_t>(4) * out_w_ * out_h_);
    }
    nv12_.resize(static_cast<size_t>(out_w_) * out_h_ * 3 / 2);
    Started();
    return std::string();
  }

  // Frames handed in, written colour over alpha: `size` is the window's, the file's frames are twice as tall.
  std::string StartStacked(HWND window, const gfx::Size& size, const base::FilePath& path) {
    follow_ = window;
    src_w_ = size.width() & ~1;
    src_h_ = size.height() & ~1;
    if (src_w_ < 16 || src_h_ < 16) {
      return "nothing to record";
    }
    const double fit = std::min({1.0, double(kMaxWidth) / src_w_, double(kMaxHeight) / (2 * src_h_)});
    out_w_ = static_cast<int>(src_w_ * fit) & ~1;
    out_h_ = static_cast<int>(src_h_ * fit) & ~1;
    std::string error = Begin(path, 2 * out_h_);
    if (!error.empty()) {
      return error;
    }
    stacked_.resize(static_cast<size_t>(4) * out_w_ * 2 * out_h_);
    nv12_.resize(static_cast<size_t>(out_w_) * 2 * out_h_ * 3 / 2);
    Started();
    return std::string();
  }

  // One handed-in frame: its colour on top, its alpha below as grey (RecordingSink .stackedAlpha).
  void Push(const SkBitmap& frame) {
    if (!writing_ || stacked_.empty() || frame.drawsNothing() || frame.colorType() != kN32_SkColorType) {
      return;
    }
    libyuv::ARGBScale(static_cast<const uint8_t*>(frame.getPixels()), static_cast<int>(frame.rowBytes()),
                      frame.width(), frame.height(), stacked_.data(), out_w_ * 4, out_w_, out_h_,
                      libyuv::kFilterBilinear);
    DrawPointerStacked(frame.width());
    const size_t half = static_cast<size_t>(4) * out_w_ * out_h_;
    for (size_t i = 0; i < half; i += 4) {
      const uint8_t a = stacked_[i + 3];
      stacked_[half + i] = stacked_[half + i + 1] = stacked_[half + i + 2] = a;
      stacked_[half + i + 3] = 255;
    }
    Write(stacked_.data(), 2 * out_h_);
  }

  // Frames handed in of one tab's page, written as they are (a tab's own frames: they follow the page wherever the window goes
  // and whichever tab is in front). `size` is the page's, in pixels.
  std::string StartFrames(const gfx::Size& size, const base::FilePath& path) {
    src_w_ = size.width() & ~1;
    src_h_ = size.height() & ~1;
    if (src_w_ < 16 || src_h_ < 16) {
      return "nothing to record";
    }
    const double fit = std::min({1.0, double(kMaxWidth) / src_w_, double(kMaxHeight) / src_h_});
    out_w_ = static_cast<int>(src_w_ * fit) & ~1;
    out_h_ = static_cast<int>(src_h_ * fit) & ~1;
    std::string error = Begin(path, out_h_);
    if (!error.empty()) {
      return error;
    }
    // The frame is scaled into this bitmap, where the pointer is drawn on it as on the screen's frames.
    memory_ = ::CreateCompatibleDC(nullptr);
    BITMAPINFO info = {};
    info.bmiHeader.biSize = sizeof(info.bmiHeader);
    info.bmiHeader.biWidth = src_w_;
    info.bmiHeader.biHeight = -src_h_;
    info.bmiHeader.biPlanes = 1;
    info.bmiHeader.biBitCount = 32;
    info.bmiHeader.biCompression = BI_RGB;
    bitmap_ = ::CreateDIBSection(memory_, &info, DIB_RGB_COLORS, &bits_, nullptr, 0);
    if (!bitmap_ || !bits_) {
      return "The page can't be read";
    }
    old_bitmap_ = ::SelectObject(memory_, bitmap_);
    if (out_w_ != src_w_ || out_h_ != src_h_) {
      scaled_.resize(static_cast<size_t>(4) * out_w_ * out_h_);
    }
    nv12_.resize(static_cast<size_t>(out_w_) * out_h_ * 3 / 2);
    Started();
    return std::string();
  }

  // One page frame; `pointer` is where the page's top-left is on screen while the page is in front (the pointer is drawn
  // then, over it), nothing while it is behind another.
  void PushPlain(const SkBitmap& frame, bool has_pointer, int origin_x, int origin_y) {
    if (!writing_ || !bits_ || frame.drawsNothing() || frame.colorType() != kN32_SkColorType) {
      return;
    }
    libyuv::ARGBScale(static_cast<const uint8_t*>(frame.getPixels()), static_cast<int>(frame.rowBytes()), frame.width(),
                      frame.height(), static_cast<uint8_t*>(bits_), src_w_ * 4, src_w_, src_h_,
                      libyuv::kFilterBilinear);
    if (has_pointer) {
      DrawPointer(POINT{origin_x, origin_y});
    }
    Emit();
  }

  base::Time start_time() const { return start_wall_; }

 private:
  void Started() {
    start_ = base::TimeTicks::Now();
    start_wall_ = base::Time::Now();
    writing_ = true;
  }

  // The file and its encoder, for frames `out_w_` × `height`.
  std::string Begin(const base::FilePath& path, int height) {
    HRESULT hr = MFStartup(MF_VERSION, MFSTARTUP_LITE);
    if (FAILED(hr)) {
      return Why("Media Foundation", hr);
    }
    started_mf_ = true;

    ComPtr<IMFAttributes> attributes;
    MFCreateAttributes(&attributes, 3);
    attributes->SetUINT32(MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, TRUE);
    attributes->SetUINT32(MF_SINK_WRITER_DISABLE_THROTTLING, TRUE);
    attributes->SetGUID(MF_TRANSCODE_CONTAINERTYPE, MFTranscodeContainerType_MPEG4);
    hr = MFCreateSinkWriterFromURL(path.value().c_str(), nullptr, attributes.Get(), &writer_);
    if (FAILED(hr)) {
      return Why("Creating the file", hr);
    }

    // At most 24 Mbit/s, at least 2 (ScreenRecorder.swift RecordingSink).
    const UINT32 rate = static_cast<UINT32>(
        std::clamp<int64_t>(int64_t{out_w_} * height * 5 / 2, 2'000'000, 24'000'000));
    ComPtr<IMFMediaType> out;
    MFCreateMediaType(&out);
    out->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    out->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_H264);
    out->SetUINT32(MF_MT_AVG_BITRATE, rate);
    out->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    out->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    MFSetAttributeSize(out.Get(), MF_MT_FRAME_SIZE, out_w_, height);
    MFSetAttributeRatio(out.Get(), MF_MT_FRAME_RATE, kFps, 1);
    MFSetAttributeRatio(out.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    hr = writer_->AddStream(out.Get(), &stream_);
    if (FAILED(hr)) {
      return Why("The H.264 encoder", hr);
    }

    ComPtr<IMFMediaType> in;
    MFCreateMediaType(&in);
    in->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
    in->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
    in->SetUINT32(MF_MT_INTERLACE_MODE, MFVideoInterlace_Progressive);
    in->SetUINT32(MF_MT_DEFAULT_STRIDE, out_w_);
    in->SetUINT32(MF_MT_YUV_MATRIX, MFVideoTransferMatrix_BT709);
    MFSetAttributeSize(in.Get(), MF_MT_FRAME_SIZE, out_w_, height);
    MFSetAttributeRatio(in.Get(), MF_MT_FRAME_RATE, kFps, 1);
    MFSetAttributeRatio(in.Get(), MF_MT_PIXEL_ASPECT_RATIO, 1, 1);
    hr = writer_->SetInputMediaType(stream_, in.Get(), nullptr);
    if (FAILED(hr)) {
      return Why("The video format", hr);
    }
    hr = writer_->BeginWriting();
    if (FAILED(hr)) {
      return Why("Writing", hr);
    }
    return std::string();
  }

 public:
  // One frame; the next is asked for at the next 1/30 s.
  void Frame() {
    if (!writing_) {
      return;
    }
    POINT origin = {origin_.x(), origin_.y()};
    if (follow_) {
      RECT frame;
      if (SUCCEEDED(::DwmGetWindowAttribute(follow_, DWMWA_EXTENDED_FRAME_BOUNDS, &frame, sizeof(frame)))) {
        origin = {frame.left, frame.top};
      }
    }
    ::BitBlt(memory_, 0, 0, src_w_, src_h_, screen_, origin.x, origin.y, SRCCOPY);
    DrawPointer(origin);
    Emit();
  }

  // Writes what is in the bitmap (src_w_ × src_h_), scaled to the file's size.
  void Emit() {
    // GDI leaves the alpha byte undefined; the encoder ignores it.
    const uint8_t* argb = static_cast<const uint8_t*>(bits_);
    if (!scaled_.empty()) {
      libyuv::ARGBScale(argb, src_w_ * 4, src_w_, src_h_, scaled_.data(), out_w_ * 4, out_w_, out_h_,
                        libyuv::kFilterBilinear);
      argb = scaled_.data();
    }
    Write(argb, out_h_);
  }

  // Encodes a frame `out_w_` × `height` (BGRA) at the time it is now.
  void Write(const uint8_t* argb, int height) {
    uint8_t* y = nv12_.data();
    uint8_t* uv = y + static_cast<size_t>(out_w_) * height;
    libyuv::ARGBToNV12Matrix(argb, out_w_ * 4, y, out_w_, uv, out_w_, &libyuv::kArgbH709Constants, out_w_,
                             height);

    // In 100 ns units, from the first frame; a frame that comes too soon after the last is left out.
    const LONGLONG at = (base::TimeTicks::Now() - start_).InMicroseconds() * 10;
    const LONGLONG step = 10'000'000 / kFps;
    if (last_ >= 0 && at < last_ + step / 2) {
      return;
    }
    ComPtr<IMFMediaBuffer> buffer;
    if (FAILED(MFCreateMemoryBuffer(static_cast<DWORD>(nv12_.size()), &buffer))) {
      return;
    }
    BYTE* data = nullptr;
    if (FAILED(buffer->Lock(&data, nullptr, nullptr))) {
      return;
    }
    std::copy(nv12_.begin(), nv12_.end(), data);
    buffer->Unlock();
    buffer->SetCurrentLength(static_cast<DWORD>(nv12_.size()));
    ComPtr<IMFSample> sample;
    MFCreateSample(&sample);
    sample->AddBuffer(buffer.Get());
    sample->SetSampleTime(at);
    sample->SetSampleDuration(step);
    if (SUCCEEDED(writer_->WriteSample(stream_, sample.Get()))) {
      last_ = at;
      ++frames_;
    }
  }

  // Finishes the file; "" when it is complete.
  std::string Finish() {
    writing_ = false;
    std::string error;
    if (writer_) {
      if (frames_ == 0) {
        error = "no frames were recorded";
      }
      const HRESULT hr = writer_->Finalize();
      if (FAILED(hr) && error.empty()) {
        error = Why("Finishing the file", hr);
      }
    }
    Release();
    return error;
  }

 private:
  void DrawPointer(POINT origin) {
    CURSORINFO cursor = {sizeof(cursor)};
    if (!::GetCursorInfo(&cursor) || !(cursor.flags & CURSOR_SHOWING) || !cursor.hCursor) {
      return;
    }
    ICONINFO icon = {};
    if (!::GetIconInfo(cursor.hCursor, &icon)) {
      return;
    }
    ::DrawIconEx(memory_, cursor.ptScreenPos.x - origin.x - static_cast<int>(icon.xHotspot),
                 cursor.ptScreenPos.y - origin.y - static_cast<int>(icon.yHotspot), cursor.hCursor, 0, 0, 0,
                 nullptr, DI_NORMAL);
    if (icon.hbmMask) {
      ::DeleteObject(icon.hbmMask);
    }
    if (icon.hbmColor) {
      ::DeleteObject(icon.hbmColor);
    }
  }

  // The pointer over a handed-in frame, with its own alpha: drawn on black and on white, the difference is its
  // coverage; laid over the colour (premultiplied) and the alpha of the top half.
  void DrawPointerStacked(int frame_w) {
    CURSORINFO cursor = {sizeof(cursor)};
    if (!follow_ || frame_w <= 0 || !::GetCursorInfo(&cursor) || !(cursor.flags & CURSOR_SHOWING) ||
        !cursor.hCursor) {
      return;
    }
    ICONINFO icon = {};
    if (!::GetIconInfo(cursor.hCursor, &icon)) {
      return;
    }
    const int hot_x = static_cast<int>(icon.xHotspot), hot_y = static_cast<int>(icon.yHotspot);
    if (icon.hbmMask) {
      ::DeleteObject(icon.hbmMask);
    }
    if (icon.hbmColor) {
      ::DeleteObject(icon.hbmColor);
    }
    POINT origin = {0, 0};
    ::ClientToScreen(follow_, &origin);
    const double k = double(out_w_) / frame_w;
    const int x0 = static_cast<int>((cursor.ptScreenPos.x - origin.x) * k) - hot_x;
    const int y0 = static_cast<int>((cursor.ptScreenPos.y - origin.y) * k) - hot_y;
    if (x0 >= out_w_ || y0 >= out_h_ || x0 + kPointerBox <= 0 || y0 + kPointerBox <= 0) {
      return;
    }
    if (!pointer_dc_) {
      pointer_dc_ = ::CreateCompatibleDC(nullptr);
      BITMAPINFO info = {};
      info.bmiHeader.biSize = sizeof(info.bmiHeader);
      info.bmiHeader.biWidth = kPointerBox;
      info.bmiHeader.biHeight = -kPointerBox;
      info.bmiHeader.biPlanes = 1;
      info.bmiHeader.biBitCount = 32;
      info.bmiHeader.biCompression = BI_RGB;
      for (int i = 0; i < 2; ++i) {
        pointer_bmp_[i] = ::CreateDIBSection(pointer_dc_, &info, DIB_RGB_COLORS, &pointer_bits_[i], nullptr, 0);
      }
      if (!pointer_bmp_[0] || !pointer_bmp_[1]) {
        return;
      }
      pointer_old_ = ::SelectObject(pointer_dc_, pointer_bmp_[0]);
    }
    const size_t bytes = static_cast<size_t>(4) * kPointerBox * kPointerBox;
    for (int i = 0; i < 2; ++i) {
      ::SelectObject(pointer_dc_, pointer_bmp_[i]);
      std::fill_n(static_cast<uint8_t*>(pointer_bits_[i]), bytes, i ? 0xFF : 0x00);
      ::DrawIconEx(pointer_dc_, 0, 0, cursor.hCursor, 0, 0, 0, nullptr, DI_NORMAL);
    }
    ::GdiFlush();
    const uint8_t* on_black = static_cast<const uint8_t*>(pointer_bits_[0]);
    const uint8_t* on_white = static_cast<const uint8_t*>(pointer_bits_[1]);
    for (int y = std::max(0, -y0); y < kPointerBox && y0 + y < out_h_; ++y) {
      for (int x = std::max(0, -x0); x < kPointerBox && x0 + x < out_w_; ++x) {
        const size_t p = (static_cast<size_t>(y) * kPointerBox + x) * 4;
        const int a = 255 - (on_white[p + 1] - on_black[p + 1]);
        if (a <= 0) {
          continue;
        }
        uint8_t* d = stacked_.data() + (static_cast<size_t>(y0 + y) * out_w_ + (x0 + x)) * 4;
        for (int c = 0; c < 3; ++c) {
          d[c] = static_cast<uint8_t>(std::min(255, on_black[p + c] + d[c] * (255 - a) / 255));
        }
        d[3] = static_cast<uint8_t>(std::min(255, a + d[3] * (255 - a) / 255));
      }
    }
  }

  void Release() {
    if (pointer_dc_) {
      if (pointer_old_) {
        ::SelectObject(pointer_dc_, pointer_old_);
      }
      ::DeleteDC(pointer_dc_);
      pointer_dc_ = nullptr;
    }
    for (HBITMAP& bmp : pointer_bmp_) {
      if (bmp) {
        ::DeleteObject(bmp);
        bmp = nullptr;
      }
    }
    writer_.Reset();
    if (memory_) {
      if (old_bitmap_) {
        ::SelectObject(memory_, old_bitmap_);
      }
      ::DeleteDC(memory_);
      memory_ = nullptr;
    }
    if (bitmap_) {
      ::DeleteObject(bitmap_);
      bitmap_ = nullptr;
    }
    if (screen_) {
      ::ReleaseDC(nullptr, screen_);
      screen_ = nullptr;
    }
    if (started_mf_) {
      MFShutdown();
      started_mf_ = false;
    }
  }

  HWND follow_ = nullptr;
  gfx::Point origin_;
  int src_w_ = 0, src_h_ = 0, out_w_ = 0, out_h_ = 0;
  bool started_mf_ = false;
  bool writing_ = false;
  ComPtr<IMFSinkWriter> writer_;
  DWORD stream_ = 0;
  HDC screen_ = nullptr;
  HDC memory_ = nullptr;
  HBITMAP bitmap_ = nullptr;
  HGDIOBJ old_bitmap_ = nullptr;
  void* bits_ = nullptr;
  std::vector<uint8_t> scaled_;
  std::vector<uint8_t> nv12_;
  std::vector<uint8_t> stacked_;
  static constexpr int kPointerBox = 64;
  HDC pointer_dc_ = nullptr;
  HBITMAP pointer_bmp_[2] = {nullptr, nullptr};
  void* pointer_bits_[2] = {nullptr, nullptr};
  HGDIOBJ pointer_old_ = nullptr;
  base::TimeTicks start_;
  base::Time start_wall_;
  LONGLONG last_ = -1;
  int frames_ = 0;
};

namespace {

// Asks for frames at 30 a second on the recorder's thread until the worker stops writing.
void Tick(ScreenRecorder::Worker* worker, base::TimeTicks next, scoped_refptr<base::SequencedTaskRunner> runner,
          std::shared_ptr<std::atomic<bool>> stop) {
  if (stop->load()) {
    return;
  }
  worker->Frame();
  const base::TimeDelta step = base::Seconds(1) / ScreenRecorder::kFps;
  next += step;
  const base::TimeTicks now = base::TimeTicks::Now();
  if (next < now) {
    next = now;  // Behind: skip what was missed rather than hurry.
  }
  runner->PostDelayedTask(FROM_HERE, base::BindOnce(&Tick, worker, next, runner, stop), next - now);
}

}  // namespace

ScreenRecorder::ScreenRecorder() = default;

ScreenRecorder::~ScreenRecorder() {
  if (stop_) {
    stop_->store(true);
  }
  if (worker_) {
    runner_->DeleteSoon(FROM_HERE, std::move(worker_));
  }
}

// static
base::FilePath ScreenRecorder::NewPath() {
  base::FilePath dir;
  if (!base::PathService::Get(chrome::DIR_USER_VIDEOS, &dir) || !base::CreateDirectory(dir)) {
    base::GetTempDir(&dir);
  }
  base::Time::Exploded t;
  base::Time::Now().LocalExplode(&t);
  return base::GetUniquePath(dir.AppendASCII(base::StringPrintf(
      "Melon Recording %04d-%02d-%02d at %02d.%02d.%02d.mp4", t.year, t.month, t.day_of_month, t.hour, t.minute,
      t.second)));
}

void ScreenRecorder::Start(gfx::AcceleratedWidget follow,
                           const gfx::Rect& rect,
                           const base::FilePath& path,
                           base::OnceCallback<void(std::string error)> started) {
  Begin(base::BindOnce(
            [](HWND follow, gfx::Rect rect, base::FilePath path, Worker* worker,
               scoped_refptr<base::SequencedTaskRunner> runner, std::shared_ptr<std::atomic<bool>> stop) {
              std::string error = worker->Start(follow, rect, path);
              if (error.empty()) {
                Tick(worker, base::TimeTicks::Now(), runner, stop);
              }
              return std::make_pair(error, worker->start_time());
            },
            follow, rect, path),
        path, std::move(started));
}

void ScreenRecorder::StartStacked(gfx::AcceleratedWidget window,
                                  const gfx::Size& size,
                                  const base::FilePath& path,
                                  base::OnceCallback<void(std::string error)> started) {
  Begin(base::BindOnce(
            [](HWND window, gfx::Size size, base::FilePath path, Worker* worker,
               scoped_refptr<base::SequencedTaskRunner>, std::shared_ptr<std::atomic<bool>>) {
              std::string error = worker->StartStacked(window, size, path);
              return std::make_pair(error, worker->start_time());
            },
            window, size, path),
        path, std::move(started));
}

void ScreenRecorder::StartFrames(const gfx::Size& size,
                                 const base::FilePath& path,
                                 base::OnceCallback<void(std::string error)> started) {
  Begin(base::BindOnce(
            [](gfx::Size size, base::FilePath path, Worker* worker, scoped_refptr<base::SequencedTaskRunner>,
               std::shared_ptr<std::atomic<bool>>) {
              std::string error = worker->StartFrames(size, path);
              return std::make_pair(error, worker->start_time());
            },
            size, path),
        path, std::move(started));
}

void ScreenRecorder::PushTabFrame(const SkBitmap& frame, std::optional<gfx::Point> pointer_origin) {
  if (worker_ && !stop_->load()) {
    runner_->PostTask(FROM_HERE, base::BindOnce(
                                     [](Worker* worker, SkBitmap frame, std::optional<gfx::Point> origin) {
                                       worker->PushPlain(frame, origin.has_value(), origin ? origin->x() : 0,
                                                         origin ? origin->y() : 0);
                                     },
                                     worker_.get(), frame, pointer_origin));
  }
}

void ScreenRecorder::Begin(
    base::OnceCallback<std::pair<std::string, base::Time>(Worker*,
                                                          scoped_refptr<base::SequencedTaskRunner>,
                                                          std::shared_ptr<std::atomic<bool>>)> start,
    const base::FilePath& path,
    base::OnceCallback<void(std::string error)> started) {
  runner_ = base::ThreadPool::CreateCOMSTATaskRunner(
      {base::MayBlock(), base::TaskPriority::USER_BLOCKING}, base::SingleThreadTaskRunnerThreadMode::DEDICATED);
  worker_ = std::make_unique<Worker>();
  stop_ = std::make_shared<std::atomic<bool>>(false);
  path_ = path;
  runner_->PostTaskAndReplyWithResult(
      FROM_HERE, base::BindOnce(std::move(start), worker_.get(), runner_, stop_),
      base::BindOnce(
          [](base::WeakPtr<ScreenRecorder> self, base::OnceCallback<void(std::string)> started,
             std::pair<std::string, base::Time> result) {
            if (self) {
              self->start_time_ = result.second;
            }
            std::move(started).Run(result.first);
          },
          weak_factory_.GetWeakPtr(), std::move(started)));
}

void ScreenRecorder::PushFrame(const SkBitmap& frame) {
  if (worker_ && !stop_->load()) {
    runner_->PostTask(FROM_HERE, base::BindOnce([](Worker* worker, SkBitmap frame) { worker->Push(frame); },
                                                worker_.get(), frame));
  }
}

void ScreenRecorder::Stop(base::OnceCallback<void(base::FilePath path, std::string error)> done) {
  if (!worker_) {
    std::move(done).Run(base::FilePath(), "not recording");
    return;
  }
  stop_->store(true);
  runner_->PostTaskAndReplyWithResult(
      FROM_HERE, base::BindOnce([](Worker* worker) { return worker->Finish(); }, worker_.get()),
      base::BindOnce(
          [](base::OnceCallback<void(base::FilePath, std::string)> done, base::FilePath path, std::string error) {
            std::move(done).Run(error.empty() ? path : base::FilePath(), error);
          },
          std::move(done), path_));
  runner_->DeleteSoon(FROM_HERE, std::move(worker_));
}

}  // namespace melon
