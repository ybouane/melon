#pragma once
#include <stdbool.h>
#include <stdint.h>

// Kinds of an event to Java (Native.onEvent).
enum { MELON_EVENT_RESULT = 0, MELON_EVENT_ERROR = 1, MELON_EVENT_STATE = 2, MELON_EVENT_HOST = 3, MELON_EVENT_BINARY = 4 };
// Kinds of a command from Java (Native.command).
enum { MELON_COMMAND_CALL = 0, MELON_COMMAND_WATCH = 1, MELON_COMMAND_UNWATCH = 2, MELON_COMMAND_REPLY = 3, MELON_COMMAND_FAIL = 4 };

// What Swift calls on the Java side (implemented in bridge.c over JNI).
void melon_host_event(int32_t kind, int32_t id, const char *name, const uint8_t *bytes, int32_t length);
// A question Java answers at once, on this thread. The answer is malloc'd (free it); NULL with *out_length 0 when none.
uint8_t *melon_host_sync(const char *name, const uint8_t *bytes, int32_t length, int32_t *out_length);
void melon_host_socket_open(int32_t id, const char *url, const char *protocol, int32_t timeout_ms);
bool melon_host_socket_send(int32_t id, const uint8_t *bytes, int32_t length);
void melon_host_socket_shut(int32_t id, int32_t code, const char *reason);

// Run Swift's main queue (the MainActor) on the calling thread's Android looper. Call once, on the UI thread.
void melon_install_main_loop(void);
