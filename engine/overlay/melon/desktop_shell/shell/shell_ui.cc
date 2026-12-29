// chrome://melon-shell: the shell UI's files (shell_ui/ next to the program) and its message channel.
#include <memory>
#include <string>
#include <utility>

#include "base/base_paths.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/ref_counted_memory.h"
#include "base/path_service.h"
#include "base/task/thread_pool.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_ui.h"
#include "content/public/browser/web_ui_controller.h"
#include "content/public/browser/web_ui_data_source.h"
#include "content/public/browser/webui_config.h"
#include "content/public/browser/webui_config_map.h"
#include "content/public/common/url_constants.h"
#include "melon/desktop_shell/shell/shell_view.h"
#include "services/network/public/mojom/content_security_policy.mojom.h"

namespace melon {
namespace {

constexpr char kHost[] = "melon-shell";

// The path as Chrome gives it carries the address's query (?window=private): the file is what comes before.
std::string FileOf(const std::string& path) {
  return path.substr(0, path.find_first_of("?#"));
}

bool IsFile(const std::string& full_path) {
  const std::string path = FileOf(full_path);
  // The app and each language's catalog load as chunks of their own: chunk-<name>.js, no folders.
  if (path.starts_with("chunk-") && path.ends_with(".js") &&
      path.find('/') == std::string::npos && path.find("..") == std::string::npos) {
    return true;
  }
  return path.empty() || path == "index.html" || path == "shell.js" ||
         path == "shell.css" || path == "logo.png" || path == "appicon.png" ||
         path == "InstrumentSerif-Regular.woff2" ||
         path == "InstrumentSerif-Italic.woff2" ||
         path == "Inter-Variable.woff2";
}

scoped_refptr<base::RefCountedMemory> ReadUIFile(const std::string& name) {
  base::FilePath dir;
  std::string contents;
  if (base::PathService::Get(base::DIR_ASSETS, &dir)) {
    base::ReadFileToString(
        dir.AppendASCII("shell_ui").AppendASCII(name), &contents);
  }
  return base::MakeRefCounted<base::RefCountedString>(std::move(contents));
}

void Serve(const std::string& path,
           content::WebUIDataSource::GotDataCallback done) {
  base::ThreadPool::PostTaskAndReplyWithResult(
      FROM_HERE, {base::MayBlock()},
      base::BindOnce(&ReadUIFile, FileOf(path).empty() ? "index.html" : FileOf(path)),
      std::move(done));
}

class ShellUI : public content::WebUIController {
 public:
  explicit ShellUI(content::WebUI* web_ui)
      : content::WebUIController(web_ui),
        view_(ShellView::ForShellContents(web_ui->GetWebContents())) {
    content::WebUIDataSource* source = content::WebUIDataSource::CreateAndAdd(
        web_ui->GetWebContents()->GetBrowserContext(), kHost);
    source->OverrideContentSecurityPolicy(
        network::mojom::CSPDirectiveName::ImgSrc,
        "img-src 'self' data: https:;");
    // Melon Cloud's start-page messages may be signed https frames (sandboxed by the page).
    source->OverrideContentSecurityPolicy(
        network::mojom::CSPDirectiveName::FrameSrc, "frame-src https:;");
    source->SetRequestFilter(base::BindRepeating(&IsFile),
                             base::BindRepeating(&Serve));
    // Commands only come from the window's own UI, never from this address opened anywhere else.
    if (!view_) {
      return;
    }
    view_->Attach(web_ui);
    web_ui->RegisterMessageCallback(
        "melon", base::BindRepeating(&ShellUI::OnMessage,
                                     base::Unretained(this)));
  }

 private:
  void OnMessage(const base::ListValue& args) {
    if (view_ && args.size() == 1 && args[0].is_dict()) {
      view_->HandleCommand(args[0].GetDict());
    }
  }

  // The window owns its UI's contents, so it outlives this.
  raw_ptr<ShellView> view_;
};

class ShellUIConfig : public content::WebUIConfig {
 public:
  ShellUIConfig() : content::WebUIConfig(content::kChromeUIScheme, kHost) {}

  std::unique_ptr<content::WebUIController> CreateWebUIController(
      content::WebUI* web_ui,
      const GURL&) override {
    return std::make_unique<ShellUI>(web_ui);
  }
};

}  // namespace

void RegisterShellUI() {
  content::WebUIConfigMap::GetInstance().AddWebUIConfig(
      std::make_unique<ShellUIConfig>());
}

}  // namespace melon
