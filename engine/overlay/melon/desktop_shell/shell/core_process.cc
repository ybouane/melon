#include "melon/desktop_shell/shell/core_process.h"

#include <memory>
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
#include "base/rand_util.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/thread_pool.h"
#include "build/build_config.h"
#include "melon/desktop_shell/platform/secret.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "mojo/public/cpp/bindings/remote.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "services/network/public/cpp/resource_request.h"
#include "services/network/public/cpp/simple_url_loader.h"
#include "services/network/public/cpp/simple_url_loader_stream_consumer.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "services/network/public/mojom/url_loader_factory.mojom.h"
#include "url/gurl.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include "base/win/scoped_handle.h"
#include "base/win/win_util.h"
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

void Launch(const std::string& pipe) {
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
    return;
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
  const base::FilePath log = CoreLogFile();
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
  set("MELON_EXIT_WITH_PARENT", text("1"));
#endif
  if (!base::LaunchProcess(command, options).IsValid()) {
    LOG(ERROR) << "[Melon] could not start the Core";
  }
}

std::string& PipeName() {
  static base::NoDestructor<std::string> name;
  return *name;
}

}  // namespace

void StartCore() {
  if (!PipeName().empty()) {
    return;
  }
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
#endif
  base::ThreadPool::PostTask(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_BLOCKING},
      base::BindOnce(&Launch, PipeName()));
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
