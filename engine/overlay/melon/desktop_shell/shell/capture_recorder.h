// The screen recorder, as macOS's ScreenRecorder (Browser/ScreenRecorder.swift): frames of a part of the screen at 30 a
// second, H.264 in an .mp4 (Media Foundation's encoder; the Mac uses AVAssetWriter's), the pointer drawn in. Windows
// only: the screen is read on a thread of its own, so the browser never waits for it.
#ifndef MELON_DESKTOP_SHELL_SHELL_CAPTURE_RECORDER_H_
#define MELON_DESKTOP_SHELL_SHELL_CAPTURE_RECORDER_H_

#include <atomic>
#include <memory>
#include <optional>
#include <string>
#include <utility>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/native_ui_types.h"

class SkBitmap;

namespace content {
class BrowserContext;
class WebContents;
}  // namespace content

namespace base {
class SequencedTaskRunner;
}

namespace melon {

class ScreenRecorder {
 public:
  // Frames a second (ScreenRecorder.fps).
  static constexpr int kFps = 30;

  ScreenRecorder();
  ScreenRecorder(const ScreenRecorder&) = delete;
  ScreenRecorder& operator=(const ScreenRecorder&) = delete;
  ~ScreenRecorder();

  // Records `rect` (screen pixels) into `path`. With `follow` (a window), the rectangle moves with it: `rect` is then the
  // window's frame when the recording starts. `started` gets "" or why it couldn't start.
  void Start(gfx::AcceleratedWidget follow,
             const gfx::Rect& rect,
             const base::FilePath& path,
             base::OnceCallback<void(std::string error)> started);
  // A Glass window with real transparency (ScreenRecorder.startGlass): frames of `size` are handed in (PushFrame) with
  // their alpha (the pointer drawn in, over `window`), and written stacked, the colour (premultiplied) over the alpha as grey, in a frame twice as tall.
  void StartStacked(gfx::AcceleratedWidget window,
                    const gfx::Size& size,
                    const base::FilePath& path,
                    base::OnceCallback<void(std::string error)> started);
  void PushFrame(const SkBitmap& frame);
#if BUILDFLAG(IS_WIN)
  // Windows: a tab's own frames (of `size` pixels) are handed in (PushTabFrame), so a tab is recorded wherever its page is on
  // screen and whichever tab is in front. `pointer_origin` is the page's top-left on screen while it is in front: the pointer
  // is drawn then.
  void StartFrames(const gfx::Size& size,
                   const base::FilePath& path,
                   base::OnceCallback<void(std::string error)> started);
  void PushTabFrame(const SkBitmap& frame, std::optional<gfx::Point> pointer_origin);
#endif
#if BUILDFLAG(IS_LINUX)
  // Linux: records through Chrome's own capture (a small page of the app asks for the stream and MediaRecorder writes it,
  // WebM): `scope` "tab" the page of `tab` (nothing to ask), "window" this window, "display" the screen (Wayland: the
  // desktop's own picker asks once, as for any browser). `system_audio` records the sound too (the tab's own for "tab", the
  // system's output otherwise). `started` gets "" or why it couldn't start.
  void StartLinux(content::BrowserContext* context,
                  const std::string& scope,
                  content::WebContents* tab,
                  gfx::NativeWindow window,
                  const base::FilePath& path,
                  bool system_audio,
                  base::OnceCallback<void(std::string error)> started);
#endif
  // The system's sound goes into the file too (Windows: WASAPI loopback of the default output, AAC on the video's clock; Linux:
  // StartLinux takes it as an argument). Set before Start*.
  // `app_only`: only Melon's own sound (a tab or window recording), where the system can tell it apart.
  void SetSystemAudio(bool on, bool app_only = false);
  // When the first frame was taken (the camera's clip is placed against it).
  base::Time start_time() const { return start_time_; }

  // Finishes the file: `done` gets its path, or an empty one and why.
  void Stop(base::OnceCallback<void(base::FilePath path, std::string error)> done);

  // Where recordings go (the Mac's ~/Movies): Videos, else the temporary folder, as "Melon Recording <date> at <time>.mp4".
  static base::FilePath NewPath();

  // Reads the screen and writes the file, on the recorder's thread.
  class Worker;

 private:
  void Begin(base::OnceCallback<std::pair<std::string, base::Time>(Worker*,
                                                                   scoped_refptr<base::SequencedTaskRunner>,
                                                                   std::shared_ptr<std::atomic<bool>>)> start,
             const base::FilePath& path,
             base::OnceCallback<void(std::string error)> started);

  scoped_refptr<base::SequencedTaskRunner> runner_;
  std::unique_ptr<Worker> worker_;
  // Set when stopping, before the worker goes: frames still asked for then are not taken.
  std::shared_ptr<std::atomic<bool>> stop_;
  base::FilePath path_;
  base::Time start_time_;
  bool system_audio_ = false;
  bool app_audio_ = false;
  base::WeakPtrFactory<ScreenRecorder> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CAPTURE_RECORDER_H_
