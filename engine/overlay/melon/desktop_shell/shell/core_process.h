// The Core, run as a child of the shell as the macOS app does (CoreProcess.swift), and the calls the shell itself
// makes to it. Pages reach it through melon://; both go over the same local pipe.
#ifndef MELON_DESKTOP_SHELL_SHELL_CORE_PROCESS_H_
#define MELON_DESKTOP_SHELL_SHELL_CORE_PROCESS_H_

#include <optional>
#include <string>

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

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_CORE_PROCESS_H_
