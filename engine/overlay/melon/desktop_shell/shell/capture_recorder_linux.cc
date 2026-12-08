// Screen recording is not on Linux yet (it needs the desktop portal and PipeWire): capture.cc only starts a recorder on
// Windows. This keeps the shared types defined.
#include "base/task/sequenced_task_runner.h"
#include "melon/desktop_shell/shell/capture_recorder.h"

namespace melon {

class ScreenRecorder::Worker {};

ScreenRecorder::ScreenRecorder() = default;
ScreenRecorder::~ScreenRecorder() = default;

}  // namespace melon
