// The recording HUD, as macOS's RecordingHUD (UI/RecordingHUD.swift): a small always-on-top pill at the top centre of
// the screen while recording, a pulsing red dot, the time since the start and Stop. Recordings leave it out.
#ifndef MELON_DESKTOP_SHELL_SHELL_CAPTURE_HUD_H_
#define MELON_DESKTOP_SHELL_SHELL_CAPTURE_HUD_H_

#include <memory>
#include <string>

#include "base/functional/callback.h"
#include "base/timer/timer.h"
#include "ui/gfx/native_ui_types.h"

namespace views {
class Widget;
}

namespace melon {

class CaptureHud {
 public:
  // Shows it on the screen of `over`; `stop` runs when Stop is clicked.
  CaptureHud(gfx::NativeWindow over, base::RepeatingClosure stop);
  CaptureHud(const CaptureHud&) = delete;
  CaptureHud& operator=(const CaptureHud&) = delete;
  ~CaptureHud();

 private:
  std::unique_ptr<views::Widget> widget_;
};

// A line at the top of the screen for a few seconds: who is full screen and how to leave (macOS NoticeHUD).
class NoticePill {
 public:
  NoticePill(gfx::NativeWindow over, const std::u16string& text);
  NoticePill(const NoticePill&) = delete;
  NoticePill& operator=(const NoticePill&) = delete;
  ~NoticePill();

 private:
  std::unique_ptr<views::Widget> widget_;
  base::OneShotTimer timer_;
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CAPTURE_HUD_H_
