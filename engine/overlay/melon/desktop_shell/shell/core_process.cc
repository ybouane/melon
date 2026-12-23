#include "melon/desktop_shell/shell/core_process.h"

#include <algorithm>
#include <atomic>
#include <cmath>
#include <memory>
#include <optional>
#include <utility>

#include "base/base_paths.h"
#include "base/command_line.h"
#include "base/environment.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/json/json_reader.h"
#include "base/json/json_writer.h"
#include "base/logging.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/process/launch.h"
#include "base/process/process.h"
#include "base/process/process_handle.h"
#include "base/rand_util.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "build/build_config.h"
#include "chrome/common/chrome_paths.h"
#include "melon/desktop_shell/platform/crash_watch.h"
#include "melon/desktop_shell/platform/secret.h"
#include "melon/desktop_shell/shell/content_blocker.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/cpp/simple_url_loader_stream_consumer.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "services/network/public/mojom/url_response_head.mojom.h"
#include "net/http/http_response_headers.h"
#include "url/gurl.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include "base/win/scoped_handle.h"
#include "base/win/win_util.h"
#endif
#if BUILDFLAG(IS_POSIX)
#include <fcntl.h>
#include <unistd.h>
#include "base/files/scoped_file.h"
#include "base/posix/eintr_wrapper.h"
#endif

namespace melon {
namespace {

constexpr size_t kReplyCap = 8 * 1024 * 1024;

// Where the Core keeps its data: `--melon-home`, else its own default (%APPDATA%\Melon, XDG).
base::FilePath KeyFile() {
  const base::CommandLine& line = *base::CommandLine::ForCurrentProcess();
  base::FilePath home = line.GetSwitchValuePath("melon-home");
  if (home.empty()) {
    base::PathService::Get(base::DIR_HOME, &home);
#if BUILDFLAG(IS_WIN)
    base::PathService::Get(base::DIR_ROAMING_APP_DATA, &home);
    home = home.AppendASCII("Melon");
#else
    home = home.AppendASCII(".local").AppendASCII("share").AppendASCII("melon");
#endif
  }
  return home.AppendASCII("secret-key.bin");
}

#if BUILDFLAG(IS_WIN)
// A job whose processes end when its last handle closes, which happens however this process ends.
HANDLE ChildrenJob() {
  static HANDLE job = [] {
    HANDLE handle = ::CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    ::SetInformationJobObject(handle, JobObjectExtendedLimitInformation,
                              &limits, sizeof(limits));
    return handle;
  }();
  return job;
}
#endif

// The Core's supervision, on the UI thread.
struct Supervisor {
  CoreStatusCallback on_status;
  base::DictValue status = base::DictValue().Set("state", "starting");
  int rapid_crashes = 0;
  base::TimeTicks launched_at;
  bool stopping = false;
  bool running = false;
};
Supervisor& Core() {
  static base::NoDestructor<Supervisor> core;
  return *core;
}

void SetStatus(base::DictValue status) {
  Core().status = std::move(status);
  if (Core().on_status) {
    Core().on_status.Run(Core().status);
  }
}

void LaunchSupervised();

// The Core ended (`code`), seen on the UI thread.
void Exited(int code) {
  Supervisor& core = Core();
  core.running = false;
  if (core.stopping) {
    return;
  }
  const base::TimeDelta lived = base::TimeTicks::Now() - core.launched_at;
  if (lived >= base::Seconds(30)) {
    core.rapid_crashes = 0;
  }
  core.rapid_crashes++;
  LOG(ERROR) << "[Melon] Core exited unexpectedly (status " << code << ", ran " << lived.InSeconds() << "s, crash #"
             << core.rapid_crashes << ")";
  if (core.rapid_crashes > 5) {
    SetStatus(base::DictValue()
                  .Set("state", "failed")
                  .Set("message", "Core keeps crashing (" + base::NumberToString(core.rapid_crashes - 1) +
                                      " restarts failed)"));
    return;
  }
  const double delay = std::min(15.0, 0.5 * std::pow(2.0, core.rapid_crashes - 1));
  SetStatus(base::DictValue().Set("state", "restarting").Set("attempt", core.rapid_crashes).Set("delay", delay));
  base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(FROM_HERE, base::BindOnce([] {
                                                                      if (!Core().stopping && !Core().running) {
                                                                        LaunchSupervised();
                                                                      }
                                                                    }),
                                                                  base::Seconds(delay));
}

base::Process Launch(const std::string& pipe) {
  const base::CommandLine& line = *base::CommandLine::ForCurrentProcess();
  base::FilePath assets;
  base::PathService::Get(base::DIR_ASSETS, &assets);
  base::FilePath core = line.GetSwitchValuePath("melon-core-dir");
  if (core.empty()) {
    core = assets.AppendASCII("core");
  }
#if BUILDFLAG(IS_WIN)
  const base::FilePath node = core.AppendASCII("node").AppendASCII("bin")
                                  .AppendASCII("node.exe");
#else
  const base::FilePath node =
      core.AppendASCII("node").AppendASCII("bin").AppendASCII("node");
#endif
  const base::FilePath entry = core.AppendASCII("app").AppendASCII("dist")
                                   .AppendASCII("index.js");
  if (!base::PathExists(node) || !base::PathExists(entry)) {
    LOG(ERROR) << "[Melon] no Core beside the program: the tools are unavailable";
    return base::Process();
  }
  bool fresh = false;
  const std::string key = MasterKeyBase64(KeyFile(), &fresh);

  base::CommandLine command(node);
  command.AppendArgPath(entry);
  base::LaunchOptions options;
  const auto set = [&options](const char* name, const base::FilePath::StringType& value) {
#if BUILDFLAG(IS_WIN)
    options.environment[base::UTF8ToWide(name)] = value;
#else
    options.environment[name] = value;
#endif
  };
  const auto text = [](const std::string& value) {
#if BUILDFLAG(IS_WIN)
    return base::UTF8ToWide(value);
#else
    return value;
#endif
  };
  // A release build (cloud.json beside the program) doesn't take over the environment variables that change what Melon
  // trusts or runs; an empty value unsets one. A test copy says so with a `test-overrides` file beside the program.
  // The same list as the Mac's (macos/Sources/Melon/Support/ReleaseOverrides.swift).
  const bool release = base::PathExists(assets.AppendASCII("cloud.json")) &&
                       !base::PathExists(assets.AppendASCII("test-overrides"));
  if (release) {
    for (const char* name :
         {"MELON_UPDATE_URL", "MELON_RELEASE_PUBKEY", "MELON_CORE_VERSION",
          "MELON_SECRET_KEY", "MELON_SECRET_KEY_FRESH", "MELON_CLOUD_URL",
          "MELON_CLOUD_PUBKEY", "MELON_CLOUD_BUILD_KEY", "MELON_CLOUD_VERSION",
          "MELON_CLOUD_ALLOW_UNSIGNED", "MELON_WEBAPP_DIR", "MELON_CLOUDFLARED",
          "MELON_SSH_BIN", "MELON_RG_PATH", "MELON_ZSTD_BIN", "MELON_MCP_BRIDGE",
          "MELON_CORE_BIN", "MELON_RUNTIME_SOURCE", "MELON_MODELS_BASE",
          "NODE_OPTIONS", "NODE_PATH"}) {
      set(name, text(""));
    }
  }
  set("MELON_SOCK", text(pipe));
  set("MELON_WEBAPP_DIR", assets.AppendASCII("webapp").value());
  set("MELON_APP_DIR", assets.value());
  if (!key.empty()) {
    set("MELON_SECRET_KEY", text(key));
  }
  if (fresh) {
    set("MELON_SECRET_KEY_FRESH", text("1"));
  }
  if (line.HasSwitch("melon-home")) {
    set("MELON_HOME", line.GetSwitchValuePath("melon-home").value());
  }
  // The lists the Core keeps fresh for Safe Browsing and ad blocking (the engine reads the same files).
  set("MELON_BLOCKLIST_FILE", BlocklistFile("hosts.txt").value());
  set("MELON_ADBLOCK_FILE", BlocklistFile("ads.txt").value());
  // Melon Cloud: an official build carries cloud.json beside the program (tooling/win/stage.sh with MELON_OFFICIAL=1)
  // and hands the Core its cloud, version and build key, as the Mac's CoreProcess does from Info.plist. A self-build
  // has none, and the Core's cloud features stay off (its cloud.status says not configured).
  // Development: MELON_CLOUD_URL / _VERSION / _BUILD_KEY / _ALLOW_UNSIGNED / _PUBKEY in the program's own environment
  // reach the Core as they are (it inherits them, as on the Mac) and win over cloud.json. Without any of them a
  // self-build stays cloud-off. A release build ignores them (above).
  const bool cloud_from_env =
      !release && base::Environment::Create()->HasVar("MELON_CLOUD_URL");
  std::string cloud_text;
  if (!cloud_from_env && base::ReadFileToString(assets.AppendASCII("cloud.json"), &cloud_text)) {
    std::optional<base::DictValue> cloud = base::JSONReader::ReadDict(cloud_text, base::JSON_PARSE_RFC);
    const std::string* url = cloud ? cloud->FindString("url") : nullptr;
    const std::string* build_key = cloud ? cloud->FindString("buildKey") : nullptr;
    std::string version;
    base::ReadFileToString(assets.AppendASCII("version.txt"), &version);
    version = std::string(base::TrimWhitespaceASCII(version, base::TRIM_ALL));
    if (url && build_key && !version.empty()) {
      set("MELON_CLOUD_URL", text(*url));
      set("MELON_CLOUD_VERSION", text(version));
      set("MELON_CLOUD_BUILD_KEY", text(*build_key));
      if (const std::string* public_key = cloud->FindString("publicKey")) {
        set("MELON_CLOUD_PUBKEY", text(*public_key));
      }
    } else {
      LOG(ERROR) << "[Melon] cloud.json is incomplete: Melon Cloud is off";
    }
  }
  const base::FilePath log = CoreLogFile();
  // Report a Problem attaches its last lines (core/src/cloud/feedback.ts).
  set("MELON_LOG_FILE", log.value());
  // Where the shell notes the last crash, and Crashpad's database (Windows and Linux), for the same report's crash note and,
  // when the person turns it on, the minidump (core/src/cloud/feedback.ts).
  {
    base::FilePath user_data;
    if (base::PathService::Get(chrome::DIR_USER_DATA, &user_data)) {
      set("MELON_CRASH_DIR", user_data.value());
    }
    const base::FilePath database = CrashDumpDatabase();
    if (!database.empty()) {
      set("MELON_CRASH_DUMPS", database.value());
    }
  }
  // The last run's log is kept beside it (core.log.1): a report made after a restart still says why the Core stopped.
  base::Move(log, log.AddExtensionASCII("1"));
#if BUILDFLAG(IS_WIN)
  SECURITY_ATTRIBUTES inherit = {sizeof(inherit), nullptr, TRUE};
  base::win::ScopedHandle out(::CreateFileW(
      log.value().c_str(), GENERIC_WRITE, FILE_SHARE_READ, &inherit,
      CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr));
  if (out.is_valid()) {
    options.stdout_handle = out.get();
    options.stderr_handle = out.get();
    options.stdin_handle = INVALID_HANDLE_VALUE;
    options.handles_to_inherit = {out.get()};
  }
  options.start_hidden = true;
  options.job_handle = ChildrenJob();
#else
  // Its output goes to the same log file as on Windows (without it the log in a report was empty).
  base::ScopedFD out(HANDLE_EINTR(open(log.value().c_str(), O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600)));
  if (out.is_valid()) {
    options.fds_to_remap.emplace_back(out.get(), STDOUT_FILENO);
    options.fds_to_remap.emplace_back(out.get(), STDERR_FILENO);
  }
  set("MELON_EXIT_WITH_PARENT", text("1"));
  // How Melon was started (its profile and Core folders): the self-updater reopens it the same way. /proc/<pid>/cmdline cannot
  // say, Chromium rewrites its own with spaces.
  {
    base::ListValue launch;
    const std::vector<std::string>& argv = base::CommandLine::ForCurrentProcess()->argv();
    for (size_t i = 1; i < argv.size(); ++i) {
      launch.Append(argv[i]);
    }
    if (std::optional<std::string> json = base::WriteJson(launch)) {
      set("MELON_LAUNCH_ARGS", text(*json));
    }
  }
#endif
  // The socket token (core/src/sync/shellToken.ts) goes on the Core's stdin, never in its environment.
  const std::string token_line = melon::CoreToken() + "\n";
#if BUILDFLAG(IS_WIN)
  base::win::ScopedHandle token_read;
  {
    SECURITY_ATTRIBUTES inheritable = {sizeof(inheritable), nullptr, TRUE};
    HANDLE read = nullptr;
    HANDLE write = nullptr;
    if (::CreatePipe(&read, &write, &inheritable, 0)) {
      token_read.Set(read);
      base::win::ScopedHandle token_write(write);
      ::SetHandleInformation(write, HANDLE_FLAG_INHERIT, 0);
      DWORD written = 0;
      ::WriteFile(write, token_line.data(), static_cast<DWORD>(token_line.size()), &written, nullptr);
    }
  }
  if (token_read.is_valid()) {
    options.stdin_handle = token_read.get();
    // With one standard handle given, the other two have to be given as well.
    if (!options.stdout_handle) {
      options.stdout_handle = INVALID_HANDLE_VALUE;
      options.stderr_handle = INVALID_HANDLE_VALUE;
    }
    options.handles_to_inherit.push_back(token_read.get());
    set("MELON_SOCK_TOKEN_STDIN", text("1"));
  }
#else
  base::ScopedFD token_read;
  base::ScopedFD token_write;
  if (base::CreatePipe(&token_read, &token_write) &&
      base::WriteFileDescriptor(token_write.get(), token_line)) {
    token_write.reset();
    options.fds_to_remap.emplace_back(token_read.get(), STDIN_FILENO);
    set("MELON_SOCK_TOKEN_STDIN", text("1"));
  }
#endif
  base::Process process = base::LaunchProcess(command, options);
  if (!process.IsValid()) {
    LOG(ERROR) << "[Melon] could not start the Core";
  }
  return process;
}

// The Core's process id while it runs (read on the UI thread at quit, written by the thread that waits for it).
std::atomic<base::ProcessId>& CorePid() {
  static std::atomic<base::ProcessId> pid{base::kNullProcessId};
  return pid;
}

std::string& PipeName() {
  static base::NoDestructor<std::string> name;
  return *name;
}

// Starts the Core off the UI thread, then waits there for it to end.
void LaunchSupervised() {
  Core().running = true;
  Core().launched_at = base::TimeTicks::Now();
  if (Core().status.FindString("state") && *Core().status.FindString("state") == "failed") {
    SetStatus(base::DictValue().Set("state", "starting"));
  }
  scoped_refptr<base::SequencedTaskRunner> ui = base::SequencedTaskRunner::GetCurrentDefault();
  base::ThreadPool::PostTask(
      FROM_HERE, {base::MayBlock(), base::WithBaseSyncPrimitives(), base::TaskPriority::USER_BLOCKING},
      base::BindOnce(
          [](std::string pipe, scoped_refptr<base::SequencedTaskRunner> ui) {
            base::Process process = Launch(pipe);
            int code = -1;
            if (process.IsValid()) {
              CorePid().store(process.Pid());
              process.WaitForExit(&code);
              CorePid().store(base::kNullProcessId);
            }
            ui->PostTask(FROM_HERE, base::BindOnce(&Exited, code));
          },
          PipeName(), ui));
}

// A Core that is running but stuck (a blocked event loop answers nothing, and the sidebar would wait for it forever) is ended
// so the supervisor starts it again, the way a crashed one is. Every few seconds one cheap request goes in; no answer in half
// a minute is a stall.
struct Health {
  base::RepeatingTimer timer;
  bool pending = false;
  int generation = 0;
  base::TimeTicks since;
};
Health& CoreHealth() {
  static base::NoDestructor<Health> health;
  return *health;
}

void EndStuckCore() {
  const base::ProcessId pid = CorePid().load();
  LOG(ERROR) << "[Melon] the Core has not answered for " << (base::TimeTicks::Now() - CoreHealth().since).InSeconds()
             << " s; restarting it";
  CoreHealth().pending = false;
  CoreHealth().generation++;
  if (pid != base::kNullProcessId) {
    base::Process core = base::Process::Open(pid);
    if (core.IsValid()) {
      // The thread waiting for it sees it end and the supervisor starts it again.
      core.Terminate(1, /*wait=*/false);
    }
  }
}

void CheckCoreHealth() {
  Health& health = CoreHealth();
  const std::string* state = Core().status.FindString("state");
  if (Core().stopping || !Core().running || !state || *state != "ready") {
    health.pending = false;
    return;
  }
  if (health.pending) {
    if (base::TimeTicks::Now() - health.since > base::Seconds(30)) {
      EndStuckCore();
    }
    return;
  }
  health.pending = true;
  health.since = base::TimeTicks::Now();
  const int generation = ++health.generation;
  CallCore("core.ping", base::DictValue(), base::BindOnce(
                                                [](int generation, std::optional<base::DictValue>) {
                                                  // Any answer, even an error, is a Core that is awake.
                                                  if (generation == CoreHealth().generation) {
                                                    CoreHealth().pending = false;
                                                  }
                                                },
                                                generation));
}

}  // namespace

void StartCore() {
  if (!PipeName().empty()) {
    return;
  }
  // Before anything asks for a melon:// page: the relay sends it with every request.
  melon::SetCoreToken(base::HexEncode(base::RandBytesAsVector(32)));
  const std::string random = base::HexEncode(base::RandBytesAsVector(16));
#if BUILDFLAG(IS_WIN)
  PipeName() = "\\\\.\\pipe\\melon-" + random;
#else
  base::FilePath temp;
  base::GetTempDir(&temp);
  PipeName() = temp.AppendASCII("melon-" + random + ".sock").value();
#endif
  base::Environment::Create()->SetVar("MELON_SOCK", PipeName());
#if BUILDFLAG(IS_WIN)
  // The relay reads it with getenv, which sees the C runtime's copy of the environment.
  _putenv_s("MELON_SOCK", PipeName().c_str());
  _putenv_s("MELON_BLOCKLIST_FILE", BlocklistFile("hosts.txt").AsUTF8Unsafe().c_str());
#else
  base::Environment::Create()->SetVar("MELON_BLOCKLIST_FILE", BlocklistFile("hosts.txt").AsUTF8Unsafe());
#endif
  LaunchSupervised();
  CoreHealth().timer.Start(FROM_HERE, base::Seconds(5), base::BindRepeating(&CheckCoreHealth));
}

void SetCoreStatusListener(CoreStatusCallback on_status) {
  Core().on_status = std::move(on_status);
}

base::DictValue CoreStatus() {
  return Core().status.Clone();
}

void RetryCore() {
  Core().stopping = false;
  Core().rapid_crashes = 0;
  if (!Core().running && !PipeName().empty()) {
    SetStatus(base::DictValue().Set("state", "starting"));
    LaunchSupervised();
  }
}

void StopCore() {
  Core().stopping = true;
  // The thread waiting for the Core would otherwise hold the program open at quit (the thread pool waits for it, and the Core
  // only leaves when its parent does).
  const base::ProcessId pid = CorePid().load();
  if (pid != base::kNullProcessId) {
    base::Process core = base::Process::Open(pid);
    if (core.IsValid()) {
      core.Terminate(0, /*wait=*/false);
    }
  }
}

void CallCore(const std::string& method,
              base::DictValue params,
              base::OnceCallback<void(std::optional<base::DictValue>)> done) {
  auto request = std::make_unique<network::ResourceRequest>();
  request->url = GURL("melon://app/__melon/rpc");
  request->method = "POST";
  const net::NetworkTrafficAnnotationTag annotation =
      net::DefineNetworkTrafficAnnotation("melon_shell_core_rpc", R"cfg(
        semantics {
          sender: "Melon shell"
          description: "The shell asks the local Melon Core for its Spaces."
          trigger: "Opening the window or changing a Space."
          data: "Space names, icons and colors."
          destination: LOCAL
        }
        policy {
          cookies_allowed: NO
          setting: "Internal to Melon; cannot be disabled."
          policy_exception_justification: "Never leaves the machine."
        })cfg");
  auto loader = network::SimpleURLLoader::Create(std::move(request), annotation);
  std::optional<std::string> body = base::WriteJson(
      base::DictValue().Set("method", method).Set("params", std::move(params)));
  loader->AttachStringForUpload(body.value_or("{}"), "application/json");
  loader->SetAllowHttpErrorResults(true);
  auto factory = std::make_unique<mojo::Remote<network::mojom::URLLoaderFactory>>(
      MelonURLLoaderFactory::Create(/*page_key=*/0));
  network::SimpleURLLoader* raw = loader.get();
  network::mojom::URLLoaderFactory* target = factory->get();
  raw->DownloadToString(
      target,
      base::BindOnce(
          [](std::unique_ptr<network::SimpleURLLoader>,
             std::unique_ptr<mojo::Remote<network::mojom::URLLoaderFactory>>,
             base::OnceCallback<void(std::optional<base::DictValue>)> done,
             std::optional<std::string> reply) {
            std::optional<base::DictValue> dict;
            if (reply) {
              dict = base::JSONReader::ReadDict(*reply, base::JSON_PARSE_RFC);
            }
            std::move(done).Run(std::move(dict));
          },
          std::move(loader), std::move(factory), std::move(done)),
      kReplyCap);
}

namespace {

// One long-lived downlink of newline-delimited frames; only bus events ({"t":"evt"}) are handed on, stream data (a
// terminal's output, an agent's tokens) is dropped unparsed.
class CoreEvents : public network::SimpleURLLoaderStreamConsumer {
 public:
  explicit CoreEvents(CoreEventCallback on_event) : on_event_(std::move(on_event)) {}

  void Open() {
    auto request = std::make_unique<network::ResourceRequest>();
    request->url = GURL("melon://app/__melon/events");
    request->method = "GET";
    const net::NetworkTrafficAnnotationTag annotation =
        net::DefineNetworkTrafficAnnotation("melon_shell_core_events", R"cfg(
          semantics {
            sender: "Melon shell"
            description: "The shell listens to the local Melon Core's events (connections, prompts, approvals)."
            trigger: "The window opens."
            data: "Event names and their details."
            destination: LOCAL
          }
          policy {
            cookies_allowed: NO
            setting: "Internal to Melon; cannot be disabled."
            policy_exception_justification: "Never leaves the machine."
          })cfg");
    buffer_.clear();
    factory_ = std::make_unique<mojo::Remote<network::mojom::URLLoaderFactory>>(
        MelonURLLoaderFactory::Create(/*page_key=*/0));
    loader_ = network::SimpleURLLoader::Create(std::move(request), annotation);
    // The Core answers its event stream once it is up: it is ready.
    loader_->SetOnResponseStartedCallback(base::BindOnce(
        [](const GURL&, const network::mojom::URLResponseHead& head) {
          const std::string* state = Core().status.FindString("state");
          if (head.headers && head.headers->response_code() == 200 && (!state || *state != "ready")) {
            SetStatus(base::DictValue().Set("state", "ready"));
          }
        }));
    loader_->DownloadAsStream(factory_->get(), this);
  }

  // network::SimpleURLLoaderStreamConsumer:
  void OnDataReceived(std::string_view data, base::OnceClosure resume) override {
    buffer_.append(data);
    size_t start = 0;
    for (size_t end; (end = buffer_.find('\n', start)) != std::string::npos; start = end + 1) {
      std::string_view line(buffer_.data() + start, end - start);
      // Cheap test first: most frames are stream data.
      if (line.size() < 12 || line.find("\"t\":\"evt\"") == std::string_view::npos) {
        continue;
      }
      std::optional<base::DictValue> frame = base::JSONReader::ReadDict(line, base::JSON_PARSE_RFC);
      const std::string* event = frame ? frame->FindString("event") : nullptr;
      if (event) {
        base::Value* payload = frame->Find("payload");
        on_event_.Run(*event, payload ? std::move(*payload) : base::Value());
      }
    }
    buffer_.erase(0, start);
    // A runaway line (no newline) is not an event worth keeping.
    if (buffer_.size() > kReplyCap) {
      buffer_.clear();
    }
    std::move(resume).Run();
  }
  void OnComplete(bool) override {
    // The Core is not up yet, or went away: try again shortly.
    base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(
        FROM_HERE, base::BindOnce(&CoreEvents::Open, base::Unretained(this)), base::Seconds(2));
  }
  void OnRetry(base::OnceClosure start_retry) override { std::move(start_retry).Run(); }

 private:
  CoreEventCallback on_event_;
  std::string buffer_;
  std::unique_ptr<mojo::Remote<network::mojom::URLLoaderFactory>> factory_;
  std::unique_ptr<network::SimpleURLLoader> loader_;
};

}  // namespace

void ListenToCore(CoreEventCallback on_event) {
  // Lives for the process, as the Core does.
  static base::NoDestructor<std::unique_ptr<CoreEvents>> events;
  if (*events) {
    return;
  }
  *events = std::make_unique<CoreEvents>(std::move(on_event));
  (*events)->Open();
}

base::FilePath CoreLogFile() {
  return KeyFile().DirName().AppendASCII("core.log");
}

}  // namespace melon
