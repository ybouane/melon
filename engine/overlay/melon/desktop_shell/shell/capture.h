// Screenshots and screen recordings, as macOS's ScreenshotCapture + RecordingController (Browser/ScreenshotCapture.swift,
// UI/RecordingController.swift): the shell UI shows the choosers and the region overlay, this takes the picture or
// records, hands it to the Core's stash (/shot, /clip) and opens the studio tool (melon://screenshot,
// melon://videostudio) in Little Melon, as the Mac does.
#ifndef MELON_DESKTOP_SHELL_SHELL_CAPTURE_H_
#define MELON_DESKTOP_SHELL_SHELL_CAPTURE_H_

#include <memory>
#include <string>

#include "base/files/file_path.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/time/time.h"
#include "base/values.h"
#include "ui/gfx/geometry/rect.h"

namespace content {
class WebContents;
}

namespace views {
class View;
}

namespace melon {

class ShellView;
class CaptureHud;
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

 private:
  void Shot(const std::string& mode,
            const base::DictValue& command,
            const std::string& page,
            content::WebContents* contents);
  void PickElement(const std::string& page, base::WeakPtr<content::WebContents> contents, int tries);
  void CaptureWindow(const std::string& page);
  // Stashes a PNG in the Core and opens the screenshot studio for it.
  void OpenShot(const std::string& page, const std::string& kind, std::string png, int radius = 0);
  void OpenStudio(const std::string& page, const std::string& tool, const std::string& query);

  void StartRecording(const std::string& scope, const std::string& page, views::View* view);
  void StopRecording();
  void OnRecordingStopped(base::FilePath path, std::string error);
  void SendRecording(bool on);
  void ShowError(const std::string& message);

  raw_ptr<ShellView> shell_;
  // The Space and theme of the tab the capture started from, for the studio tool (its page context).
  std::string context_;
  std::string record_page_;
  int record_radius_ = 0;
  std::unique_ptr<CaptureHud> hud_;
  std::unique_ptr<ScreenRecorder> recorder_;
  base::WeakPtrFactory<Capture> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CAPTURE_H_
