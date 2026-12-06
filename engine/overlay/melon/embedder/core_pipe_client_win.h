// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// The Windows end of the link to the Core: its named pipe, with the Connect/Read/Write shape of the unix-domain socket
// used elsewhere (net::UnixDomainClientSocket does not exist on Windows, and Node serves pipes there).

#ifndef MELON_EMBEDDER_CORE_PIPE_CLIENT_WIN_H_
#define MELON_EMBEDDER_CORE_PIPE_CLIENT_WIN_H_

#include <windows.h>

#include <string>

#include "base/memory/scoped_refptr.h"
#include "base/win/object_watcher.h"
#include "base/win/scoped_handle.h"
#include "net/base/completion_once_callback.h"
#include "net/base/io_buffer.h"
#include "net/traffic_annotation/network_traffic_annotation.h"

namespace melon {

class CorePipeClient {
 public:
  CorePipeClient(const std::string& pipe_name, bool use_abstract_namespace);
  CorePipeClient(const CorePipeClient&) = delete;
  CorePipeClient& operator=(const CorePipeClient&) = delete;
  // Cancels what is in flight; no callback runs afterwards.
  ~CorePipeClient();

  // Completes at once: net::OK, or an error while no Core is listening.
  int Connect(net::CompletionOnceCallback callback);
  // net::ERR_IO_PENDING, then the byte count through `callback` (0 when the Core closed the pipe), or an error.
  int Read(net::IOBuffer* buffer, int length, net::CompletionOnceCallback callback);
  int Write(net::IOBuffer* buffer,
            int length,
            net::CompletionOnceCallback callback,
            const net::NetworkTrafficAnnotationTag& traffic_annotation);

 private:
  // One direction's overlapped operation.
  class Operation : public base::win::ObjectWatcher::Delegate {
   public:
    Operation();
    ~Operation() override;

    int Start(HANDLE pipe,
              bool read,
              net::IOBuffer* buffer,
              int length,
              net::CompletionOnceCallback callback);
    void Cancel(HANDLE pipe);

   private:
    void OnObjectSignaled(HANDLE event) override;

    HANDLE pipe_ = INVALID_HANDLE_VALUE;
    base::win::ScopedHandle event_;
    OVERLAPPED overlapped_ = {};
    // Held while the system may still use it.
    scoped_refptr<net::IOBuffer> buffer_;
    net::CompletionOnceCallback callback_;
    base::win::ObjectWatcher watcher_;
  };

  const std::wstring name_;
  base::win::ScopedHandle pipe_;
  Operation read_;
  Operation write_;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_CORE_PIPE_CLIENT_WIN_H_
