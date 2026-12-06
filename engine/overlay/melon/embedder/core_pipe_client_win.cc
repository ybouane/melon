// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.

#include "melon/embedder/core_pipe_client_win.h"

#include <utility>

#include "base/strings/utf_string_conversions.h"
#include "net/base/net_errors.h"

namespace melon {

CorePipeClient::CorePipeClient(const std::string& pipe_name,
                               bool /*use_abstract_namespace*/)
    : name_(base::UTF8ToWide(pipe_name)) {}

CorePipeClient::~CorePipeClient() {
  if (pipe_.is_valid()) {
    read_.Cancel(pipe_.get());
    write_.Cancel(pipe_.get());
  }
}

int CorePipeClient::Connect(net::CompletionOnceCallback) {
  // Anonymous: whoever serves the pipe gets no right to act as this process.
  pipe_.Set(::CreateFileW(
      name_.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
      FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS,
      nullptr));
  return pipe_.is_valid() ? net::OK : net::ERR_CONNECTION_REFUSED;
}

int CorePipeClient::Read(net::IOBuffer* buffer,
                         int length,
                         net::CompletionOnceCallback callback) {
  return read_.Start(pipe_.get(), true, buffer, length, std::move(callback));
}

int CorePipeClient::Write(net::IOBuffer* buffer,
                          int length,
                          net::CompletionOnceCallback callback,
                          const net::NetworkTrafficAnnotationTag&) {
  return write_.Start(pipe_.get(), false, buffer, length, std::move(callback));
}

CorePipeClient::Operation::Operation()
    : event_(::CreateEventW(nullptr, /*bManualReset=*/TRUE,
                            /*bInitialState=*/FALSE, nullptr)) {}

CorePipeClient::Operation::~Operation() = default;

int CorePipeClient::Operation::Start(HANDLE pipe,
                                     bool read,
                                     net::IOBuffer* buffer,
                                     int length,
                                     net::CompletionOnceCallback callback) {
  pipe_ = pipe;
  overlapped_ = {};
  overlapped_.hEvent = event_.get();
  ::ResetEvent(event_.get());
  const BOOL done =
      read ? ::ReadFile(pipe, buffer->data(), length, nullptr, &overlapped_)
           : ::WriteFile(pipe, buffer->data(), length, nullptr, &overlapped_);
  // A finished operation signals the event too, so both cases complete through the watcher.
  if (!done) {
    const DWORD error = ::GetLastError();
    if (error != ERROR_IO_PENDING) {
      return read && error == ERROR_BROKEN_PIPE ? 0 : net::ERR_FAILED;
    }
  }
  buffer_ = buffer;
  callback_ = std::move(callback);
  watcher_.StartWatchingOnce(event_.get(), this);
  return net::ERR_IO_PENDING;
}

void CorePipeClient::Operation::Cancel(HANDLE pipe) {
  if (!buffer_) {
    return;
  }
  watcher_.StopWatching();
  ::CancelIoEx(pipe, &overlapped_);
  // Wait until the system has let go of the buffer.
  DWORD bytes = 0;
  ::GetOverlappedResult(pipe, &overlapped_, &bytes, /*bWait=*/TRUE);
  buffer_ = nullptr;
  callback_.Reset();
}

void CorePipeClient::Operation::OnObjectSignaled(HANDLE) {
  DWORD bytes = 0;
  int result;
  if (::GetOverlappedResult(pipe_, &overlapped_, &bytes, /*bWait=*/FALSE)) {
    result = static_cast<int>(bytes);
  } else {
    result = ::GetLastError() == ERROR_BROKEN_PIPE ? 0 : net::ERR_FAILED;
  }
  buffer_ = nullptr;
  // May delete this.
  std::move(callback_).Run(result);
}

}  // namespace melon
