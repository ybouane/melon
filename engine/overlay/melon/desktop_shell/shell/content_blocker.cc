#include "melon/desktop_shell/shell/content_blocker.h"

#include <optional>
#include <set>
#include <string_view>
#include <utility>

#include "base/command_line.h"
#include "base/files/file.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/barrier_closure.h"
#include "base/task/sequenced_task_runner.h"
#include "base/logging.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/path_service.h"
#include "base/strings/string_split.h"
#include "base/strings/string_util.h"
#include "base/task/thread_pool.h"
#include "base/task/bind_post_task.h"
#include "base/values.h"
#include "build/build_config.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/extensions/component_loader.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "extensions/browser/api/declarative_net_request/rules_monitor_service.h"
#include "extensions/browser/extension_registry.h"
#include "extensions/common/api/declarative_net_request.h"
#include "melon/embedder/melon_content_rules.h"

namespace melon {

namespace {

// The hidden component extension that holds dynamic rules: block requests to the listed domains when they are third
// parties of the page (the same one the macOS engine loads, melon_engine.mm "Content blocking").

struct State {
  bool enabled = false;
  std::vector<std::string> exceptions;
  int generation = 0;
  base::Time list_time;
};

State& Get() {
  static base::NoDestructor<State> s;
  return *s;
}

// Off the UI thread: the domain list and exceptions as DNR rules (empty when the list can't be read). Also writes the
// component's folder: its manifest and script (its rules are dynamic).
std::vector<extensions::api::declarative_net_request::Rule> BuildRules(base::FilePath list, std::vector<std::string> exceptions,
                                                                       base::FilePath dir) {
  WriteContentBlockerFiles(dir);
  std::vector<extensions::api::declarative_net_request::Rule> rules;
  std::string data;
  if (!base::ReadFileToString(list, &data)) {
    return rules;
  }
  base::ListValue domains;
  std::set<std::string> seen;
  for (std::string_view line : base::SplitStringPiece(data, "\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY)) {
    if (line[0] == '#') continue;
    std::vector<std::string_view> parts = base::SplitStringPiece(line, " \t", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
    if (parts.empty()) continue;
    std::string host = base::ToLowerASCII(parts.back());
    if (host.find('.') == std::string::npos || !base::IsStringASCII(host) || !seen.insert(host).second) continue;
    domains.Append(host);
  }
  if (domains.empty()) {
    return rules;
  }
  base::ListValue types;
  for (const char* t : {"sub_frame", "stylesheet", "script", "image", "font", "object", "xmlhttprequest", "ping",
                        "csp_report", "media", "websocket", "webtransport", "webbundle", "other"}) {
    types.Append(t);
  }
  base::DictValue block;
  block.Set("id", 1);
  block.Set("priority", 1);
  block.Set("action", base::DictValue().Set("type", "block"));
  block.Set("condition", base::DictValue()
                             .Set("requestDomains", std::move(domains))
                             .Set("domainType", "thirdParty")
                             .Set("resourceTypes", std::move(types)));
  if (auto r = extensions::api::declarative_net_request::Rule::FromValue(block); r.has_value()) {
    rules.push_back(std::move(r.value()));
  }
  if (!exceptions.empty()) {
    base::ListValue hosts;
    for (const std::string& h : exceptions) hosts.Append(h);
    base::ListValue frames;
    frames.Append("main_frame");
    frames.Append("sub_frame");
    base::DictValue allow;
    allow.Set("id", 2);
    allow.Set("priority", kSiteOffPriority);
    allow.Set("action", base::DictValue().Set("type", "allowAllRequests"));
    allow.Set("condition", base::DictValue().Set("requestDomains", std::move(hosts)).Set("resourceTypes", std::move(frames)));
    if (auto r = extensions::api::declarative_net_request::Rule::FromValue(allow); r.has_value()) {
      rules.push_back(std::move(r.value()));
    }
  }
  AppendCoreRules(list, rules);
  return rules;
}

base::Time ListModified() {
  base::File::Info info;
  return base::GetFileInfo(BlocklistFile("ads.txt"), &info) ? info.last_modified : base::Time();
}

// Re-applies when the Core has rewritten the list (macOS ContentBlocker.start's 30 s timer).
void WatchList() {
  static bool started = false;
  if (started) {
    return;
  }
  started = true;
  static base::NoDestructor<base::RepeatingTimer> timer;
  timer->Start(FROM_HERE, base::Seconds(30), base::BindRepeating([] {
                 State& st = Get();
                 const base::Time now = ListModified();
                 if (!st.enabled || now == st.list_time) {
                   return;
                 }
                 st.list_time = now;
                 st.generation++;
                 ProfileManager* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
                 if (manager) {
                   for (Profile* profile : manager->GetLoadedProfiles()) {
                     ApplyContentBlocker(profile);
                   }
                 }
               }));
}

}  // namespace

base::FilePath MelonHomeDir() {
  const base::CommandLine& line = *base::CommandLine::ForCurrentProcess();
  if (line.HasSwitch("melon-home")) {
    return line.GetSwitchValuePath("melon-home");
  }
  base::FilePath dir;
#if BUILDFLAG(IS_WIN)
  base::PathService::Get(base::DIR_ROAMING_APP_DATA, &dir);
  return dir.AppendASCII("Melon");
#else
  base::PathService::Get(base::DIR_HOME, &dir);
  return dir.AppendASCII(".local").AppendASCII("share").AppendASCII("melon");
#endif
}

base::FilePath BlocklistFile(const char* name) {
  return MelonHomeDir().AppendASCII("blocklist").AppendASCII(name);
}

void SetContentBlocking(bool enabled, std::vector<std::string> exceptions, base::OnceClosure done) {
  State& st = Get();
  st.enabled = enabled;
  st.exceptions.clear();
  for (std::string& h : exceptions) {
    st.exceptions.push_back(base::ToLowerASCII(h));
  }
  st.generation++;
  st.list_time = ListModified();
  WatchList();
  ProfileManager* manager = g_browser_process ? g_browser_process->profile_manager() : nullptr;
  const std::vector<Profile*> profiles = manager ? manager->GetLoadedProfiles() : std::vector<Profile*>();
  base::RepeatingClosure applied =
      done ? base::BarrierClosure(profiles.size(), std::move(done)) : base::RepeatingClosure(base::DoNothing());
  for (Profile* profile : profiles) {
    ApplyContentBlocker(profile, applied);
  }
}

void ApplyContentBlocker(Profile* profile, base::OnceClosure done) {
  extensions::ComponentLoader* loader = profile ? extensions::ComponentLoader::Get(profile) : nullptr;
  // Runs `done` on every way out, after the caller's own work.
  base::ScopedClosureRunner finished(
      done ? base::BindPostTask(base::SequencedTaskRunner::GetCurrentDefault(), std::move(done)) : base::OnceClosure());
  if (!loader) {
    return;
  }
  State& st = Get();
  if (!st.enabled) {
    if (loader->Exists(kContentBlockerId)) {
      loader->Remove(std::string(kContentBlockerId));
    }
    return;
  }
  const int generation = st.generation;
  base::FilePath dir = profile->GetPath().AppendASCII("Melon Content Blocker");
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
      base::BindOnce(&BuildRules, BlocklistFile("ads.txt"), st.exceptions, dir),
      base::BindOnce(
          [](base::WeakPtr<Profile> weak, int generation, base::FilePath dir, base::ScopedClosureRunner finished,
             std::vector<extensions::api::declarative_net_request::Rule> rules) {
            Profile* p = weak.get();
            if (!p || generation != Get().generation || rules.empty()) {
              return;
            }
            // Loaded from its folder once per profile (AddOrReplace, like a developer-loaded component).
            extensions::ComponentLoader* loader = extensions::ComponentLoader::Get(p);
            if (loader && !loader->Exists(kContentBlockerId)) {
              loader->AddOrReplace(dir);
            }
            const extensions::Extension* ext =
                extensions::ExtensionRegistry::Get(p)->enabled_extensions().GetByID(kContentBlockerId);
            auto* svc = extensions::declarative_net_request::RulesMonitorService::Get(p);
            if (!ext || !svc) {
              LOG(WARNING) << "[Melon] CONTENT_BLOCKER: not loaded in " << p->GetPath().BaseName();
              return;
            }
            const size_t count = rules.size();
            svc->UpdateDynamicRules(*ext, AllContentRuleIds(), std::move(rules),
                                    base::BindOnce([](size_t n, base::ScopedClosureRunner finished,
                                                      std::optional<std::string> error) {
                                      LOG(INFO) << "[Melon] CONTENT_BLOCKER: " << n << " rules "
                                                << (error ? *error : std::string("applied"));
                                    }, count, std::move(finished)));
          },
          profile->GetWeakPtr(), generation, dir, std::move(finished)));
}

}  // namespace melon
