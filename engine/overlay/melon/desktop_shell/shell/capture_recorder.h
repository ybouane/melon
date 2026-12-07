// The screen recorder, as macOS's ScreenRecorder (Browser/ScreenRecorder.swift): frames of a part of the screen at 30 a
// second, H.264 in an .mp4 (Media Foundation's encoder; the Mac uses AVAssetWriter's), the pointer drawn in. Windows
// only: the screen is read on a thread of its own, so the browser never waits for it.
#ifndef MELON_DESKTOP_SHELL_SHELL_CAPTURE_RECORDER_H_
#define MELON_DESKTOP_SHELL_SHELL_CAPTURE_RECORDER_H_

#include <atomic>
#include <memory>
#include <string>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/native_ui_types.h"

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
  // Finishes the file: `done` gets its path, or an empty one and why.
  void Stop(base::OnceCallback<void(base::FilePath path, std::string error)> done);

  // Where recordings go (the Mac's ~/Movies): Videos, else the temporary folder, as "Melon Recording <date> at <time>.mp4".
  static base::FilePath NewPath();

  // Reads the screen and writes the file, on the recorder's thread.
  class Worker;

 private:
  scoped_refptr<base::SequencedTaskRunner> runner_;
  std::unique_ptr<Worker> worker_;
  // Set when stopping, before the worker goes: frames still asked for then are not taken.
  std::shared_ptr<std::atomic<bool>> stop_;
  base::FilePath path_;
  base::WeakPtrFactory<ScreenRecorder> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CAPTURE_RECORDER_H_
