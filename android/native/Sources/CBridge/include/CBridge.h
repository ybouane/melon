#pragma once
#include <stdbool.h>
#include <stdint.h>

// What Swift calls on the Java side (implemented in bridge.c over JNI).
void melon_host_event(const char *kind, const uint8_t *bytes, int32_t length);
void melon_host_socket_open(int32_t id, const char *url, const char *protocol, int32_t timeout_ms);
bool melon_host_socket_send(int32_t id, const uint8_t *bytes, int32_t length);
void melon_host_socket_shut(int32_t id, int32_t code, const char *reason);

// Run Swift's main queue (the MainActor) on the calling thread's Android looper. Call once, on the UI thread.
void melon_install_main_loop(void);
