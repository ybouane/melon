// The Core, run as a child of the shell as the macOS app does (CoreProcess.swift), and the calls the shell itself
// makes to it. Pages reach it through melon://; both go over the same local pipe.
#ifndef MELON_DESKTOP_SHELL_SHELL_CORE_PROCESS_H_
#define MELON_DESKTOP_SHELL_SHELL_CORE_PROCESS_H_

#include <optional>
#include <string>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/values.h"

namespace melon {

// Starts the Core beside the program (core/, webapp/), once. Call on the UI thread before any melon:// load: the
// relay reads the pipe's name from this process's environment.
void StartCore();

// One RPC as the shell, the trusted caller. `done` gets the reply's {ok, result | error}, or nothing if the Core
// could not be reached.
void CallCore(const std::string& method,
              base::DictValue params,
              base::OnceCallback<void(std::optional<base::DictValue>)> done);

// The Core's bus events as they happen (GET /__melon/events), for as long as `on_event` stays non-null: `event` is the
// bus name, `payload` its body. The stream opens again if it ends (the Core started late or restarted).
using CoreEventCallback = base::RepeatingCallback<void(const std::string& event, base::Value payload)>;
void ListenToCore(CoreEventCallback on_event);

// The Core's log (Help ▸ Show Logs in Explorer).
base::FilePath CoreLogFile();

// The Core's health, as macOS's CoreProcess.Status: {state: starting|ready|restarting|failed, attempt?, delay?,
// message?}. It restarts by itself after a crash, waiting longer each time, and gives up after 5 crashes in a row that
// each came within 30 s of starting. `on_status` gets every change; CoreStatus() is the latest.
using CoreStatusCallback = base::RepeatingCallback<void(const base::DictValue& status)>;
void SetCoreStatusListener(CoreStatusCallback on_status);
base::DictValue CoreStatus();
// Starts it again after it gave up (the banner's Retry).
void RetryCore();
// The program is ending: an exit from now on is not a crash.
void StopCore();

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CORE_PROCESS_H_
