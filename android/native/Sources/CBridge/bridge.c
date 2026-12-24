// JNI for surf.melon.mobile.core.Native, and the main-queue drain. The Swift entry points are plain C functions.
#include <android/looper.h>
#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "CBridge.h"

extern void melon_start(const char *files_dir);
extern void melon_command(int32_t kind, int32_t id, const char *name, const uint8_t *bytes, int32_t length);
extern uint8_t *melon_query(const char *name, const uint8_t *bytes, int32_t length, int32_t *out_length);
extern void melon_socket_opened(int32_t id);
extern void melon_socket_failed(int32_t id, const char *message);
extern void melon_socket_data(int32_t id, const uint8_t *bytes, int32_t length, bool text);
extern void melon_socket_closed(int32_t id, int32_t code, const char *reason);

static JavaVM *vm;
static jclass native_class;
static jmethodID on_event, on_sync, socket_open, socket_send, socket_shut;

jint JNI_OnLoad(JavaVM *jvm, void *reserved) {
  vm = jvm;
  JNIEnv *env;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) return JNI_ERR;
  jclass local = (*env)->FindClass(env, "surf/melon/mobile/core/Native");
  if (!local) return JNI_ERR;
  native_class = (*env)->NewGlobalRef(env, local);
  on_event = (*env)->GetStaticMethodID(env, native_class, "onEvent", "(IILjava/lang/String;[B)V");
  on_sync = (*env)->GetStaticMethodID(env, native_class, "onSync", "(Ljava/lang/String;[B)[B");
  socket_open = (*env)->GetStaticMethodID(env, native_class, "socketOpen", "(ILjava/lang/String;Ljava/lang/String;I)V");
  socket_send = (*env)->GetStaticMethodID(env, native_class, "socketSend", "(I[B)Z");
  socket_shut = (*env)->GetStaticMethodID(env, native_class, "socketShut", "(IILjava/lang/String;)V");
  return on_event && on_sync && socket_open && socket_send && socket_shut ? JNI_VERSION_1_6 : JNI_ERR;
}

static JNIEnv *jni(void) {
  JNIEnv *env = NULL;
  if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) != JNI_OK) (*vm)->AttachCurrentThreadAsDaemon(vm, &env, NULL);
  return env;
}

static jbyteArray bytes_of(JNIEnv *env, const uint8_t *bytes, int32_t length) {
  jbyteArray array = (*env)->NewByteArray(env, length);
  if (array && length) (*env)->SetByteArrayRegion(env, array, 0, length, (const jbyte *)bytes);
  return array;
}

static void clear_exception(JNIEnv *env) {
  if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionDescribe(env); (*env)->ExceptionClear(env); }
}

void melon_host_event(int32_t kind, int32_t id, const char *name, const uint8_t *bytes, int32_t length) {
  JNIEnv *env = jni();
  jstring n = (*env)->NewStringUTF(env, name);
  jbyteArray b = bytes_of(env, bytes, length);
  (*env)->CallStaticVoidMethod(env, native_class, on_event, kind, id, n, b);
  clear_exception(env);
  (*env)->DeleteLocalRef(env, n);
  (*env)->DeleteLocalRef(env, b);
}

uint8_t *melon_host_sync(const char *name, const uint8_t *bytes, int32_t length, int32_t *out_length) {
  JNIEnv *env = jni();
  jstring n = (*env)->NewStringUTF(env, name);
  jbyteArray b = bytes_of(env, bytes, length);
  jbyteArray answer = (jbyteArray)(*env)->CallStaticObjectMethod(env, native_class, on_sync, n, b);
  clear_exception(env);
  uint8_t *out = NULL;
  *out_length = 0;
  if (answer) {
    jsize count = (*env)->GetArrayLength(env, answer);
    out = malloc(count ? count : 1);
    (*env)->GetByteArrayRegion(env, answer, 0, count, (jbyte *)out);
    *out_length = count;
    (*env)->DeleteLocalRef(env, answer);
  }
  (*env)->DeleteLocalRef(env, n);
  (*env)->DeleteLocalRef(env, b);
  return out;
}

void melon_host_socket_open(int32_t id, const char *url, const char *protocol, int32_t timeout_ms) {
  JNIEnv *env = jni();
  jstring u = (*env)->NewStringUTF(env, url), p = (*env)->NewStringUTF(env, protocol);
  (*env)->CallStaticVoidMethod(env, native_class, socket_open, id, u, p, timeout_ms);
  clear_exception(env);
  (*env)->DeleteLocalRef(env, u);
  (*env)->DeleteLocalRef(env, p);
}

bool melon_host_socket_send(int32_t id, const uint8_t *bytes, int32_t length) {
  JNIEnv *env = jni();
  jbyteArray b = bytes_of(env, bytes, length);
  jboolean sent = (*env)->CallStaticBooleanMethod(env, native_class, socket_send, id, b);
  clear_exception(env);
  (*env)->DeleteLocalRef(env, b);
  return sent;
}

void melon_host_socket_shut(int32_t id, int32_t code, const char *reason) {
  JNIEnv *env = jni();
  jstring r = (*env)->NewStringUTF(env, reason);
  (*env)->CallStaticVoidMethod(env, native_class, socket_shut, id, code, r);
  clear_exception(env);
  (*env)->DeleteLocalRef(env, r);
}

// libdispatch's hooks for hosting the main queue in another run loop (what CoreFoundation uses).
extern int _dispatch_get_main_queue_handle_4CF(void);
extern void _dispatch_main_queue_callback_4CF(void *);

static int drain_main_queue(int fd, int events, void *data) {
  uint64_t signals;
  (void)read(fd, &signals, sizeof signals);
  _dispatch_main_queue_callback_4CF(NULL);
  return 1;
}

void melon_install_main_loop(void) {
  ALooper *looper = ALooper_forThread();
  ALooper_acquire(looper);
  ALooper_addFd(looper, _dispatch_get_main_queue_handle_4CF(), ALOOPER_POLL_CALLBACK, ALOOPER_EVENT_INPUT, drain_main_queue, NULL);
}

// MARK: Java -> Swift

static char *copy_string(JNIEnv *env, jstring s) {
  const char *chars = (*env)->GetStringUTFChars(env, s, NULL);
  char *copy = strdup(chars);
  (*env)->ReleaseStringUTFChars(env, s, chars);
  return copy;
}

#define JNI(name) Java_surf_melon_mobile_core_Native_##name

JNIEXPORT void JNICALL JNI(start)(JNIEnv *env, jclass c, jstring files_dir) {
  char *dir = copy_string(env, files_dir);
  melon_start(dir);
  free(dir);
}

JNIEXPORT void JNICALL JNI(command)(JNIEnv *env, jclass c, jint kind, jint id, jstring name, jbyteArray payload) {
  char *n = copy_string(env, name);
  jsize length = (*env)->GetArrayLength(env, payload);
  jbyte *bytes = (*env)->GetByteArrayElements(env, payload, NULL);
  melon_command(kind, id, n, (const uint8_t *)bytes, length);
  (*env)->ReleaseByteArrayElements(env, payload, bytes, JNI_ABORT);
  free(n);
}

JNIEXPORT jbyteArray JNICALL JNI(query)(JNIEnv *env, jclass c, jstring name, jbyteArray payload) {
  char *n = copy_string(env, name);
  jsize length = (*env)->GetArrayLength(env, payload);
  jbyte *bytes = (*env)->GetByteArrayElements(env, payload, NULL);
  int32_t out_length = 0;
  uint8_t *out = melon_query(n, (const uint8_t *)bytes, length, &out_length);
  (*env)->ReleaseByteArrayElements(env, payload, bytes, JNI_ABORT);
  free(n);
  if (!out) return NULL;
  jbyteArray answer = bytes_of(env, out, out_length);
  free(out);
  return answer;
}

JNIEXPORT void JNICALL JNI(socketOpened)(JNIEnv *env, jclass c, jint id) { melon_socket_opened(id); }

JNIEXPORT void JNICALL JNI(socketFailed)(JNIEnv *env, jclass c, jint id, jstring message) {
  char *m = copy_string(env, message);
  melon_socket_failed(id, m);
  free(m);
}

JNIEXPORT void JNICALL JNI(socketData)(JNIEnv *env, jclass c, jint id, jbyteArray data, jboolean text) {
  jsize length = (*env)->GetArrayLength(env, data);
  jbyte *bytes = (*env)->GetByteArrayElements(env, data, NULL);
  melon_socket_data(id, (const uint8_t *)bytes, length, text);
  (*env)->ReleaseByteArrayElements(env, data, bytes, JNI_ABORT);
}

JNIEXPORT void JNICALL JNI(socketClosed)(JNIEnv *env, jclass c, jint id, jint code, jstring reason) {
  char *r = copy_string(env, reason);
  melon_socket_closed(id, code, r);
  free(r);
}
