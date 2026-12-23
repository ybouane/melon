// Screenshots and screen recordings, as macOS's ScreenshotCapture + RecordingController (Browser/ScreenshotCapture.swift,
// UI/RecordingController.swift): the shell UI shows the choosers and the region overlay, this takes the picture or
// records, hands it to the Core's stash (/shot, /clip) and opens the studio tool (melon://screenshot,
// melon://videostudio) in Little Melon, as the Mac does.
#ifndef MELON_DESKTOP_SHELL_SHELL_CAPTURE_H_
#define MELON_DESKTOP_SHELL_SHELL_CAPTURE_H_

#include <memory>
#include <string>
#include <utility>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "build/build_config.h"
#include "content/public/browser/render_widget_host_view.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/rect.h"

namespace content {
class WebContents;
}

namespace viz {
class CopyOutputResult;
}

namespace views {
class View;
}

namespace melon {

class ShellView;
class CameraBubble;
class CaptureHud;
class LinuxScreenGrab;
class ScreenRecorder;

class Capture {
 public:
  explicit Capture(ShellView* shell);
  Capture(const Capture&) = delete;
  Capture& operator=(const Capture&) = delete;
  ~Capture();

  // A capture.* command (packages/bridge protocol.ts) for the page `page`, shown in `view`.
  void Handle(const std::string& type,
              const base::DictValue& command,
              const std::string& page,
              content::WebContents* contents,
              views::View* view);
  // Ends the recording under way, if any (the HUD's button, the command bar).
  void StopRecording();

 private:
  void Shot(const std::string& mode,
            const base::DictValue& command,
            const std::string& page,
            content::WebContents* contents,
            views::View* view);
  void ElementStep(const std::string& page, base::WeakPtr<content::WebContents> contents, int run, int steps);
  void OnElementFrame(const std::string& page,
                      base::WeakPtr<content::WebContents> contents,
                      int run,
                      int steps,
                      base::DictValue tile,
                      const content::CopyFromSurfaceResult& result);
  void FinishElement(const std::string& page, content::WebContents* contents);
  void CaptureWindow(const std::string& page);
  // The whole display the window is on (Linux: what Chromium's screen capture gives, on Wayland the one picked in the
  // system's dialog).
  void CaptureScreen(const std::string& page);
  // Stashes a PNG in the Core and opens the screenshot studio for it.
  void OpenShot(const std::string& page, const std::string& kind, std::string png, int radius = 0);
  void OpenStudio(const std::string& page, const std::string& tool, const std::string& query);

  void StartRecording(const std::string& scope,
                      const std::string& page,
                      content::WebContents* contents,
                      views::View* view,
                      const base::DictValue* camera,
                      bool system_audio);
  // The screen, once the camera records (or couldn't).
  void RecordScreen(bool with_camera);
  void GlassFrame();
  void OnGlassFrame(std::unique_ptr<viz::CopyOutputResult> result);
  // Windows: a tab recording reads the page's own frames (not the screen where it was), a copy of its surface 30 times a second.
  void TabFrame();
  void OnTabFrame(const content::CopyFromSurfaceResult& result);
  // The camera bubble's place in what was recorded, as the editor takes it ("x,y,size"), or "".
  std::string CameraPlace() const;
  void OnRecordingStopped();
  void SendRecording(bool on);
  void ShowError(const std::string& message);

  raw_ptr<ShellView> shell_;
  // The element shot under way: its parts so far, each with its place in the whole.
  std::vector<std::pair<SkBitmap, gfx::Point>> element_parts_;
  int element_run_ = 0;
#if BUILDFLAG(IS_LINUX)
  // A screen screenshot under way (LinuxScreenGrab owns the capturer until its frame arrives).
  std::unique_ptr<LinuxScreenGrab> screen_grab_;
#endif
  // The Space and theme of the tab the capture started from, for the studio tool (its page context).
  std::string context_;
  std::string record_page_;
  // The page being recorded (a tab recording shows it).
  base::WeakPtr<content::WebContents> record_tab_;
  std::string record_scope_;
  // The system's sound goes into the recording too (the chooser's "Record system audio").
  bool record_audio_ = false;
  // What is recorded, in screen pixels (a window's, where it was when it started).
  gfx::Rect record_rect_;
  int record_radius_ = 0;
  // A Glass window, recorded with its alpha (stacked) over the tint of its backdrop.
  std::string record_tint_;
  base::RepeatingTimer glass_timer_;
  bool glass_pending_ = false;
  base::TimeTicks glass_asked_;
  SkBitmap glass_frame_;
  // A tab being recorded keeps rendering while it is behind another tab or the window is hidden (released when it stops).
  base::ScopedClosureRunner tab_hold_;
  base::RepeatingTimer tab_timer_;
  bool tab_pending_ = false;
  SkBitmap tab_frame_;
  std::unique_ptr<CameraBubble> camera_;
  // What stopping gave: the screen's file (or why not), the camera's, its offset and place.
  base::FilePath saved_path_;
  std::string saved_error_;
  base::FilePath saved_camera_;
  double saved_offset_ = 0;
  std::string saved_place_;
  std::unique_ptr<CaptureHud> hud_;
  std::unique_ptr<ScreenRecorder> recorder_;
  base::WeakPtrFactory<Capture> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CAPTURE_H_
