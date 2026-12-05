// melon_shell [--material=mica|mica-alt|acrylic|none]
#include <string>
#include <utility>

#include "base/base_paths.h"
#include "base/command_line.h"
#include "base/files/file_path.h"
#include "base/path_service.h"
#include "base/functional/bind.h"
#include "build/build_config.h"
#include "content/public/browser/browser_context.h"
#include "ui/base/resource/resource_bundle.h"
#include "melon/desktop_shell/shell/shell_view.h"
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
  // Acrylic is the glass the macOS app has: what is behind the window shows through, blurred.
  melon::Material material = melon::Material::kAcrylic;
  const std::string name = line.GetSwitchValueASCII("material");
  if (name == "mica") {
    material = melon::Material::kMica;
  } else if (name == "mica-alt") {
    material = melon::Material::kMicaAlt;
  } else if (name == "none") {
    material = melon::Material::kNone;
  }
  melon::ShowShellWindow(browser_context, material,
                         std::move(client->quit_closure()));
}

// Runs in every process: renderers need these.
void LoadStrings() {
  base::FilePath dir;
  CHECK(base::PathService::Get(base::DIR_ASSETS, &dir));
  for (const char* pak : {"blink_strings_en-US.pak",
                          "permission_element_strings_en-US.pak"}) {
    ui::ResourceBundle::GetSharedInstance().AddDataPackFromPath(
        dir.AppendASCII(pak), ui::kScaleFactorNone);
  }
}

int Run(ui::ViewsContentClient& client) {
  // Without a redirection surface the system backdrop shows through the window's transparent pixels. With one, DWM
  // draws it only behind a frame, and the material is a flat tint.
  base::CommandLine* line = base::CommandLine::ForCurrentProcess();
  if (!line->HasSwitch("enable-features")) {
    line->AppendSwitchASCII("enable-features", "RemoveRedirectionBitmap");
  }
  client.set_on_resources_loaded_callback(base::BindOnce(&LoadStrings));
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
