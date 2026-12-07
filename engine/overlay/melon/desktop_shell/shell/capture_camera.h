// The webcam while recording, as macOS's CameraRecorder (Browser/CameraRecorder.swift): a round, mirrored bubble over
// the window's bottom-left corner that floats above everything, can be dragged anywhere and never takes focus, and the
// camera (with the chosen microphone) recorded to a file of its own beside the screen's. Chrome's own media stack does
// the work: the bubble is a small page (chrome://melon-camera) that opens the camera with getUserMedia, shows it and
// records it with MediaRecorder; its file is written here. As on the Mac, the bubble is left out of the screen capture:
// the Video Studio draws the camera from its own clip, where the bubble was.
#ifndef MELON_DESKTOP_SHELL_SHELL_CAPTURE_CAMERA_H_
#define MELON_DESKTOP_SHELL_SHELL_CAPTURE_CAMERA_H_

#include <memory>
#include <string>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/threading/sequence_bound.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "content/public/browser/media_stream_request.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/native_ui_types.h"

namespace content {
class BrowserContext;
class WebContents;
class WebUI;
}  // namespace content

namespace views {
class Widget;
class WidgetDelegate;
}  // namespace views

namespace melon {

class CameraBubble {
 public:
  // Opens `camera` and `mic` (device names as the record chooser lists them; "none": no microphone) in a bubble over
  // `over`. `started` runs once: true when the camera records (its clock: started_at()), false when it can't.
  CameraBubble(content::BrowserContext* context,
               gfx::NativeWindow over,
               const std::string& camera,
               const std::string& mic,
               base::OnceCallback<void(bool)> started);
  CameraBubble(const CameraBubble&) = delete;
  CameraBubble& operator=(const CameraBubble&) = delete;
  ~CameraBubble();

  // Stops recording and hides the bubble; `done` gets the finished file (empty when nothing was recorded).
  void Stop(base::OnceCallback<void(base::FilePath)> done);

  // When the camera's recording began (its first frame, near enough).
  base::Time started_at() const { return started_at_; }
  // The bubble's circle on screen, in screen pixels.
  gfx::Rect ScreenRect() const;

  // chrome://melon-camera, served once for all profiles.
  static void RegisterUI();
  // Camera and microphone access for the app's own pages (the bubble, the record chooser's preview): granted, as the
  // Mac app asks the system once for itself; Windows' own privacy switch still applies.
  static void GrantAccess(const content::MediaStreamRequest& request, content::MediaResponseCallback callback);

  // From the page (its WebUI).
  static CameraBubble* ForContents(content::WebContents* contents);
  void Attach(content::WebUI* web_ui);
  void OnMessage(const base::ListValue& args);

  class Writer;

 private:
  void Started(bool ok);
  void Finished();

  std::unique_ptr<views::WidgetDelegate> delegate_;
  std::unique_ptr<views::Widget> widget_;
  std::unique_ptr<content::WebContents> contents_;
  raw_ptr<content::WebUI> web_ui_ = nullptr;
  base::OnceCallback<void(bool)> started_;
  base::OnceCallback<void(base::FilePath)> done_;
  base::SequenceBound<Writer> writer_;
  base::FilePath path_;
  base::Time started_at_;
  int64_t written_ = 0;
  // A page that never answers doesn't hold the recording up.
  base::OneShotTimer timeout_;
  base::WeakPtrFactory<CameraBubble> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CAPTURE_CAMERA_H_
