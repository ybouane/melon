// melon_shell_poc [--material=mica|mica-alt|acrylic|none] [--command-bar] [--left=URL] [--right=URL]
// Ctrl+K toggles the command bar.
#include <string>
#include <utility>

#include "base/command_line.h"
#include "base/functional/bind.h"
#include "build/build_config.h"
#include "content/public/browser/browser_context.h"
#include "melon/desktop_shell/poc/shell_window.h"
#include "ui/views_content_client/views_content_client.h"

#if BUILDFLAG(IS_WIN)
#include "base/win/windows_types.h"
#include "content/public/app/sandbox_helper_win.h"
#include "sandbox/win/src/sandbox_types.h"
#endif

namespace {

void Show(ui::ViewsContentClient* client,
          content::BrowserContext* browser_context,
          gfx::NativeWindow) {
  const base::CommandLine& line = *base::CommandLine::ForCurrentProcess();
  melon::ShellOptions options;
  const std::string material = line.GetSwitchValueASCII("material");
  if (material == "mica-alt") {
    options.material = melon::Material::kMicaAlt;
  } else if (material == "acrylic") {
    options.material = melon::Material::kAcrylic;
  } else if (material == "none") {
    options.material = melon::Material::kNone;
  }
  options.command_bar_open = line.HasSwitch("command-bar");
  options.left = GURL(line.GetSwitchValueASCII("left"));
  options.right = GURL(line.GetSwitchValueASCII("right"));
  melon::ShowShellWindow(browser_context, options,
                         std::move(client->quit_closure()));
}

int Run(ui::ViewsContentClient& client) {
  client.set_on_pre_main_message_loop_run_callback(
      base::BindOnce(&Show, base::Unretained(&client)));
  return client.RunMain();
}

}  // namespace

#if BUILDFLAG(IS_WIN)
int APIENTRY wWinMain(HINSTANCE instance, HINSTANCE, wchar_t*, int) {
  base::CommandLine::Init(0, nullptr);
  sandbox::SandboxInterfaceInfo sandbox_info = {nullptr};
  content::InitializeSandboxInfo(&sandbox_info);
  ui::ViewsContentClient client(instance, &sandbox_info);
  return Run(client);
}
#else
int main(int argc, const char** argv) {
  base::CommandLine::Init(argc, argv);
  ui::ViewsContentClient client(argc, argv);
  return Run(client);
}
#endif
