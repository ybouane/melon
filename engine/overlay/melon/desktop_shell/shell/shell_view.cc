#include "melon/desktop_shell/shell/shell_view.h"

#include <algorithm>
#include <optional>
#include <set>
#include <utility>
#include <vector>

#include <cmath>
#include "base/no_destructor.h"
#include "base/base64.h"
#include "chrome/browser/ui/passwords/manage_passwords_ui_controller.h"
#include "components/password_manager/core/browser/password_form.h"
#include "components/password_manager/core/common/password_manager_ui.h"
#include "base/files/file_util.h"
#include "base/json/json_reader.h"
#include "base/path_service.h"
#include "chrome/common/chrome_paths.h"
#include "ui/display/screen.h"
#include "chrome/browser/devtools/devtools_window.h"
#include "content/public/browser/media_session.h"
#include "services/media_session/public/mojom/media_session.mojom.h"
#include "chrome/browser/ui/browser_commands.h"
#include "components/zoom/page_zoom.h"
#include "components/zoom/zoom_controller.h"
#include "chrome/browser/content_settings/host_content_settings_map_factory.h"
#include "chrome/browser/printing/print_view_manager_common.h"
#include "chrome/browser/profiles/profile.h"
#include "components/content_settings/core/browser/host_content_settings_map.h"
#include "components/content_settings/core/common/content_settings.h"
#include "components/content_settings/core/common/content_settings_types.h"
#include "content/public/common/page_zoom.h"
#include "components/find_in_page/find_notification_details.h"
#include "components/find_in_page/find_tab_helper.h"
#include "components/find_in_page/find_types.h"
#include "base/functional/bind.h"
#include "base/json/json_writer.h"
#include "base/strings/string_util.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/profiles/keep_alive/profile_keep_alive_types.h"
#include "chrome/browser/profiles/keep_alive/scoped_profile_keep_alive.h"
#include "chrome/browser/profiles/profile_manager.h"
#include "melon/desktop_shell/shell/core_process.h"
#include "melon/desktop_shell/shell/permissions.h"
#include "melon/desktop_shell/shell/extension_actions.h"
#include "chrome/browser/shell_integration.h"
#include "chrome/browser/ui/browser.h"
#include "chrome/browser/ui/browser_commands.h"
#include "melon/desktop_shell/shell/little_melon.h"
#include "melon/desktop_shell/shell/profile_defaults.h"
#include "melon/desktop_shell/shell/settings_prefs.h"
#include "content/public/common/isolated_world_ids.h"
#include "melon/embedder/melon_url_loader_factory.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "chrome/browser/profiles/profile.h"
#include "base/task/sequenced_task_runner.h"
#include "build/build_config.h"
#include "components/input/native_web_keyboard_event.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_delegate.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/context_menu_params.h"
#include "content/public/browser/web_ui.h"
#include "third_party/blink/public/common/input/web_input_event.h"
#include "third_party/blink/public/mojom/favicon/favicon_url.mojom.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "components/viz/common/frame_sinks/copy_output_result.h"
#include "content/public/browser/render_widget_host_view.h"
#include "ui/gfx/codec/jpeg_codec.h"
#include "base/task/thread_pool.h"
#include "net/base/filename_util.h"
#include "ui/gfx/codec/png_codec.h"
#include "base/strings/stringprintf.h"
#include "ui/gfx/geometry/size.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/aura/window.h"
#include "ui/aura/window_targeter.h"
#include "ui/events/event.h"
#include "ui/base/hit_test.h"
#include "ui/base/page_transition_types.h"
#include "ui/compositor/layer.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/views/background.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/focus/focus_manager.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/window/frame_view.h"
#include "url/gurl.h"

namespace melon {
namespace {

constexpr int kTitleBar = 48;
constexpr int kWindowButtons = 3 * 46;
// The sidebar toggle at the start of the strip, which is a button and not a place to drag by.
constexpr int kLeadingButtons = 44;
constexpr char kShellURL[] = "chrome://melon-shell/";

// What a page may be sent to. Never the shell's own origin or any other privileged one.
bool IsPageURL(const GURL& url) {
  if (!url.is_valid()) {
    return false;
  }
  if (url.SchemeIs("chrome")) {
    // Chrome's own pages that are safe to show in a tab and that Melon reuses rather than rebuilds. Not the shell's
    // own page, nor anything that can start Chrome's other windows.
    static const char* const kHosts[] = {
        "history",  "bookmarks", "settings",         "extensions",
        "downloads", "flags",    "version",          "password-manager",
        "about",    "credits",   "net-internals",    "gpu",
        "inspect",  "media-engagement", "site-engagement"};
    return std::ranges::any_of(
        kHosts, [&](const char* host) { return url.host() == host; });
  }
  // The source of a web page.
  if (url.SchemeIs("view-source")) {
    return GURL(url.GetContent()).SchemeIsHTTPOrHTTPS();
  }
  return url.SchemeIsHTTPOrHTTPS() || url.SchemeIs("file") ||
         url.SchemeIs("data") || url.IsAboutBlank();
}

// A tool tab's address: one of Melon's own pages. Only the shell UI asks for one.
bool IsToolURL(const GURL& url) {
  return url.is_valid() && url.SchemeIs("melon") && !url.host().empty();
}

gfx::Rect RectFrom(const base::DictValue& d) {
  return gfx::Rect(d.FindInt("x").value_or(0) + kResizeBorder,
                   d.FindInt("y").value_or(0) + kResizeBorder,
                   std::max(0, d.FindInt("width").value_or(0)),
                   std::max(0, d.FindInt("height").value_or(0)));
}

std::string String(const base::DictValue& d, const char* key) {
  const std::string* value = d.FindString(key);
  return value ? *value : std::string();
}

base::DictValue EventOf(const char* type) {
  return base::DictValue().Set("type", type);
}

// The site permissions the page controls list, with Chrome's content settings behind them.
const std::vector<std::pair<std::string, ContentSettingsType>>& PermissionKinds() {
  static const base::NoDestructor<std::vector<std::pair<std::string, ContentSettingsType>>> kinds(
      std::vector<std::pair<std::string, ContentSettingsType>>{
          {"camera", ContentSettingsType::MEDIASTREAM_CAMERA},
          {"microphone", ContentSettingsType::MEDIASTREAM_MIC},
          {"location", ContentSettingsType::GEOLOCATION},
          {"notifications", ContentSettingsType::NOTIFICATIONS},
          {"clipboard", ContentSettingsType::CLIPBOARD_READ_WRITE}});
  return *kinds;
}

// Where the UI has buttons and fields in the title strip (client DIPs), reported by the UI: the rest of the strip drags the window.
std::vector<gfx::Rect>& NoDragRects() {
  static base::NoDestructor<std::vector<gfx::Rect>> rects;
  return *rects;
}
bool InNoDrag(const gfx::Point& point) {
  for (const gfx::Rect& r : NoDragRects()) {
    if (r.Contains(point)) {
      return true;
    }
  }
  return false;
}

// The shell UI covers the title strip but must not take the mouse there: the click has to reach the window, which
// drags and maximizes from it. The window buttons the UI draws at its right end stay the UI's.
class TitleStripTargeter : public aura::WindowTargeter {
 public:
  bool SubtreeShouldBeExploredForEvent(
      aura::Window* window,
      const ui::LocatedEvent& event) override {
    gfx::Point point = event.location();
    if (window->parent()) {
      aura::Window::ConvertPointToTarget(window->parent(), window, &point);
    }
    if (point.y() < kTitleBar && !InNoDrag(point) &&
        (!NoDragRects().empty() ||
         (point.x() >= kLeadingButtons &&
          point.x() < window->bounds().width() - kWindowButtons))) {
      return false;
    }
    return aura::WindowTargeter::SubtreeShouldBeExploredForEvent(window, event);
  }
};

// The shell UI is the window's chrome, not a page: no Back / Save as / Inspect menu on it. Text fields keep theirs
// (cut, copy, paste); the UI's own menus come from its contextmenu handlers, which cancel the page's.
class ShellUIContentsDelegate : public content::WebContentsDelegate {
 public:
  bool HandleContextMenu(content::RenderFrameHost&,
                         const content::ContextMenuParams& params) override {
    return !params.is_editable;
  }
};

ShellUIContentsDelegate* UIContentsDelegate() {
  static base::NoDestructor<ShellUIContentsDelegate> delegate;
  return delegate.get();
}

}  // namespace

// One web page: a tab of the host browser, the view showing it, and what it tells the UI.
class Page : public content::WebContentsObserver {
 public:
  Page(ShellView* shell,
       std::string id,
       content::WebContents* contents,
       views::WebView* view)
      : content::WebContentsObserver(contents),
        shell_(shell),
        id_(std::move(id)),
        view_(view) {
    view_->SetWebContents(contents);
  }

  ~Page() override { view_->SetWebContents(nullptr); }

  views::WebView* view() { return view_; }
  content::WebContents* contents() { return web_contents(); }

  void SendStateNow() { SendState(); }

  void Load(const GURL& url) {
    contents()->GetController().LoadURL(url, content::Referrer(),
                                        ui::PAGE_TRANSITION_TYPED,
                                        std::string());
  }

  // content::WebContentsObserver:
  void DidFinishNavigation(content::NavigationHandle*) override { SendState(); }
  void DidStartLoading() override { SendState(); }
  void DidStopLoading() override { SendState(); }
  void TitleWasSet(content::NavigationEntry*) override { SendState(); }
  void OnAudioStateChanged(bool) override { SendState(); }
  // Shift or Alt on a link looks at it in Little Melon instead of following it. The page cannot see this (it runs in
  // an isolated world); the link is left on the document for the shell to collect.
  void DidFinishLoad(content::RenderFrameHost* host, const GURL&) override {
    if (host != contents()->GetPrimaryMainFrame() ||
        contents()->GetLastCommittedURL().SchemeIs("melon")) {
      return;
    }
    host->ExecuteJavaScriptInIsolatedWorld(
        uR"(document.addEventListener('click', function (e) {
  if (!(e.shiftKey || e.altKey) || e.button !== 0) return;
  var a = e.target && e.target.closest && e.target.closest('a[href]');
  if (!a || !/^https?:/.test(a.href)) return;
  e.preventDefault(); e.stopPropagation();
  document.documentElement.dataset.melonPeek = a.href;
}, true);)",
        base::NullCallback(), content::ISOLATED_WORLD_ID_CONTENT_END + 1);
  }
  // Asks the page whether a link was chosen for Little Melon since last asked.
  void CollectPeek() {
    contents()->GetPrimaryMainFrame()->ExecuteJavaScriptInIsolatedWorld(
        uR"((function () { var d = document.documentElement; var u = d.dataset.melonPeek || ''; delete d.dataset.melonPeek; return u; })())",
        base::BindOnce(&Page::OnPeek, weak_factory_.GetWeakPtr()),
        content::ISOLATED_WORLD_ID_CONTENT_END + 1);
  }
  // The icon is fetched here, with the page's own context, and handed over as bytes: the shell UI loads nothing from
  // the web.
  void DidUpdateFaviconURL(
      content::RenderFrameHost*,
      const std::vector<blink::mojom::FaviconURLPtr>& candidates,
      blink::mojom::FaviconUpdateReason) override {
    for (const auto& candidate : candidates) {
      if (candidate->icon_type != blink::mojom::FaviconIconType::kFavicon) {
        continue;
      }
      contents()->DownloadImage(
          candidate->icon_url, /*is_favicon=*/true, gfx::Size(32, 32),
          /*max_bitmap_size=*/64, /*bypass_cache=*/false,
          base::BindOnce(&Page::OnIcon, weak_factory_.GetWeakPtr()));
      return;
    }
  }
  void DidGetUserInteraction(const blink::WebInputEvent& event) override {
    if (event.GetType() == blink::WebInputEvent::Type::kMouseDown) {
      shell_->SendEvent(EventOf("page.focused").Set("page", id_));
    }
  }

 private:
  void OnPeek(base::Value result) {
    const std::string* url = result.GetIfString();
    if (url && !url->empty()) {
      shell_->PeekAt(id_, GURL(*url));
    }
  }

  void OnIcon(int,
              int,
              const GURL&,
              const std::vector<SkBitmap>& bitmaps,
              const std::vector<gfx::Size>&) {
    if (bitmaps.empty()) {
      return;
    }
    std::optional<std::vector<uint8_t>> png =
        gfx::PNGCodec::EncodeBGRASkBitmap(bitmaps.front(), false);
    if (png) {
      shell_->SendEvent(
          EventOf("page.state")
              .Set("page", id_)
              .Set("favicon", "data:image/png;base64," + base::Base64Encode(*png)));
    }
  }

  void SendState() {
    content::NavigationController& history = contents()->GetController();
    base::DictValue event = EventOf("page.state");
    event.Set("page", id_);
    event.Set("title", base::Value(contents()->GetTitle()));
    event.Set("loading", contents()->IsLoading());
    event.Set("audible", contents()->IsCurrentlyAudible());
    event.Set("muted", contents()->IsAudioMuted());
    event.Set("canGoBack", history.CanGoBack());
    event.Set("canGoForward", history.CanGoForward());
    const GURL& url = contents()->GetVisibleURL();
    if (url.is_valid()) {
      event.Set("url", url.spec());
      event.Set("secure", url.SchemeIs("https"));
    }
    if (auto* zoom = zoom::ZoomController::FromWebContents(contents())) {
      event.Set("zoom", static_cast<int>(std::lround(zoom->GetZoomPercent())));
    }
    // What the site may do, as the page controls show it: "ask", "allow" or "block".
    if (url.SchemeIsHTTPOrHTTPS()) {
      auto* settings = HostContentSettingsMapFactory::GetForProfile(
          Profile::FromBrowserContext(contents()->GetBrowserContext()));
      base::DictValue perms;
      for (const auto& [name, type] : PermissionKinds()) {
        const ContentSetting setting = settings->GetContentSetting(url, url, type);
        perms.Set(name, setting == CONTENT_SETTING_ALLOW   ? "allow"
                        : setting == CONTENT_SETTING_BLOCK ? "block"
                                                           : "ask");
      }
      event.Set("permissions", std::move(perms));
    }
    shell_->SendEvent(std::move(event));
  }

  raw_ptr<ShellView> shell_;
  const std::string id_;
  raw_ptr<views::WebView> view_;
  base::WeakPtrFactory<Page> weak_factory_{this};
};

ShellView::ShellView(Profile* profile) : profile_(profile) {}

ShellView::~ShellView() {
  SetPermissionObserver(nullptr);
}

void ShellView::Populate() {
  ui_contents_ = content::WebContents::Create(
      content::WebContents::CreateParams(profile_));
  ui_ = AddChildView(std::make_unique<views::WebView>(profile_));
  ui_->SetWebContents(ui_contents_.get());
  ui_contents_->SetDelegate(UIContentsDelegate());
  ui_contents_->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
  ui_contents_->GetNativeView()->SetTransparent(true);
  ui_contents_->GetNativeView()->SetEventTargeter(
      std::make_unique<TitleStripTargeter>());

  glass_ = AddChildView(std::make_unique<views::View>());
  glass_->SetPaintToLayer();
  glass_->layer()->SetFillsBoundsOpaquely(false);
  glass_->layer()->SetBackgroundBlur(30);
  glass_->SetVisible(false);

  RegisterShellUI(this);
  SetPermissionObserver(this);
  // Chrome's password manager decides when to offer saving; its bubble needs a toolbar, so the shell asks instead.
  password_timer_.Start(FROM_HERE, base::Milliseconds(400), this,
                        &ShellView::CheckPasswordPrompts);
  ui_contents_->GetController().LoadURL(GURL(kShellURL), content::Referrer(),
                                        ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
                                        std::string());
  GetWidget()->AddObserver(this);
  InvalidateLayout();
}

bool ShellView::IsShellContents(content::WebContents* contents) const {
  return contents && contents == ui_contents_.get();
}

void ShellView::Attach(content::WebUI* web_ui) {
  web_ui_ = web_ui;
  // A reloaded UI starts over: its pages are asked for again.
  while (!pages_.empty()) {
    ClosePage(pages_.begin()->first);
  }
  focused_page_.clear();
  ui_ready_ = false;
}

void ShellView::SendEvent(base::DictValue event) {
  if (ui_ready_ && web_ui_ && ui_contents_->GetWebUI() == web_ui_) {
    web_ui_->CallJavascriptFunctionUnsafe("melonEvent",
                                          base::Value(std::move(event)));
  }
}

Page* ShellView::Find(const base::DictValue& command) {
  auto it = pages_.find(String(command, "page"));
  return it == pages_.end() ? nullptr : it->second.get();
}

std::string ShellView::IdOf(content::WebContents* contents) const {
  for (const auto& [id, page] : pages_) {
    if (contents && page->contents() == contents) {
      return id;
    }
  }
  return std::string();
}

void ShellView::AddPage(const std::string& id, content::WebContents* contents) {
  // Added after the UI, so it is drawn over it.
  auto* view = AddChildView(
      std::make_unique<views::WebView>(contents->GetBrowserContext()));
  view->SetVisible(false);
  pages_[id] = std::make_unique<Page>(this, id, contents, view);
  InstallPermissionPrompts(contents);
  if (auto* helper = find_in_page::FindTabHelper::FromWebContents(contents)) {
    helper->AddObserver(this);
  }
}

void ShellView::OnFindResultAvailable(content::WebContents* contents) {
  auto* helper = find_in_page::FindTabHelper::FromWebContents(contents);
  if (!helper) {
    return;
  }
  const auto& result = helper->find_result();
  SendEvent(EventOf("find.result")
                .Set("page", IdOf(contents))
                .Set("matches", result.number_of_matches())
                .Set("active", result.active_match_ordinal()));
}

void ShellView::OnFindTabHelperDestroyed(find_in_page::FindTabHelper* helper) {
  helper->RemoveObserver(this);
}

void ShellView::OnPermissionRequest(const std::string& id,
                                    content::WebContents* contents,
                                    const std::string& origin,
                                    const std::string& kinds) {
  SendEvent(EventOf("permission.request")
                .Set("id", id)
                .Set("page", IdOf(contents))
                .Set("origin", origin)
                .Set("kinds", kinds));
}

namespace {

// Hands the chosen item (or nothing, when the menu is dismissed) back to the shell UI.
class MenuDelegate : public ui::SimpleMenuModel::Delegate {
 public:
  explicit MenuDelegate(base::RepeatingCallback<void(int)> picked)
      : picked_(std::move(picked)) {}
  void ExecuteCommand(int command_id, int event_flags) override {
    picked_.Run(command_id);
  }

 private:
  base::RepeatingCallback<void(int)> picked_;
};

}  // namespace

// The UI asks for a context menu at a point; Windows draws it, so it looks and behaves like every other menu.
void ShellView::ShowMenu(const base::DictValue& command) {
  const base::ListValue* items = command.FindList("items");
  if (!items || !GetWidget()) {
    return;
  }
  const std::string token = String(command, "token");
  menu_runner_.reset();
  menu_delegate_ = std::make_unique<MenuDelegate>(base::BindRepeating(
      [](base::WeakPtr<ShellView> self, std::string token, int index) {
        if (self) {
          self->SendEvent(
              EventOf("menu.picked").Set("token", token).Set("index", index));
        }
      },
      weak_factory_.GetWeakPtr(), token));
  menu_model_ = std::make_unique<ui::SimpleMenuModel>(menu_delegate_.get());
  int index = 0;
  for (const base::Value& value : *items) {
    const base::DictValue* item = value.GetIfDict();
    if (!item) {
      index++;
      continue;
    }
    if (item->FindBool("separator").value_or(false)) {
      menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    } else {
      menu_model_->AddItem(index, base::UTF8ToUTF16(String(*item, "label")));
      if (item->FindBool("disabled").value_or(false)) {
        menu_model_->SetEnabledAt(menu_model_->GetItemCount() - 1, false);
      }
    }
    index++;
  }
  menu_runner_ = std::make_unique<views::MenuRunner>(
      menu_model_.get(), views::MenuRunner::CONTEXT_MENU);
  const gfx::Point at =
      ui_->GetBoundsInScreen().origin() +
      gfx::Vector2d(command.FindInt("x").value_or(0),
                    command.FindInt("y").value_or(0));
  menu_runner_->RunMenuAt(GetWidget(), nullptr, gfx::Rect(at, gfx::Size()),
                          views::MenuAnchorPosition::kTopLeft,
                          ui::mojom::MenuSourceType::kMouse);
}

void ShellView::PeekAt(const std::string& page, const GURL& url) {
  auto it = pages_.find(page);
  if (it == pages_.end() || !GetWidget()) {
    return;
  }
  Profile* profile =
      Profile::FromBrowserContext(it->second->contents()->GetBrowserContext());
  auto host = hosts_.find(profile);
  content::WebContents* contents =
      host != hosts_.end() ? host->second->AddTab() : nullptr;
  if (!contents) {
    return;
  }
  ShowLittleMelon(
      profile, GetWidget()->GetNativeWindow(), contents, url, GetWidget()->GetWindowBoundsInScreen(),
      base::BindRepeating(
          [](base::WeakPtr<ShellView> self, std::string page, const GURL& url) {
            if (self) {
              self->SendEvent(EventOf("page.open")
                                  .Set("opener", page)
                                  .Set("url", url.spec())
                                  .Set("background", false));
            }
          },
          weak_factory_.GetWeakPtr(), page),
      base::BindOnce(
          [](base::WeakPtr<ShellView> self, Profile* profile,
             content::WebContents* contents) {
            if (!self) {
              return;
            }
            auto host = self->hosts_.find(profile);
            if (host != self->hosts_.end()) {
              host->second->Close(contents);
            }
          },
          weak_factory_.GetWeakPtr(), profile, contents));
}

void ShellView::CheckPasswordPrompts() {
  // Links chosen for Little Melon, in the page that has the keyboard.
  if (auto it = pages_.find(focused_page_); it != pages_.end()) {
    it->second->CollectPeek();
  }
  for (auto& [id, page] : pages_) {
    content::WebContents* contents = page->contents();
    auto* controller = ManagePasswordsUIController::FromWebContents(contents);
    if (!controller) {
      continue;
    }
    const password_manager::ui::State state = controller->GetState();
    const bool update =
        state == password_manager::ui::PENDING_PASSWORD_UPDATE_STATE;
    if (state != password_manager::ui::PENDING_PASSWORD_STATE && !update) {
      password_asked_.erase(id);
      continue;
    }
    const password_manager::PasswordForm& form = controller->GetPendingPassword();
    const std::string username = base::UTF16ToUTF8(form.username_value);
    const std::string key = username + (update ? "|update" : "|new");
    auto asked = password_asked_.find(id);
    if (asked != password_asked_.end() && asked->second == key) {
      continue;
    }
    password_asked_[id] = key;
    SendEvent(EventOf("password.save")
                  .Set("page", id)
                  .Set("site", controller->GetOrigin().host())
                  .Set("username", username)
                  .Set("update", update));
  }
}

void ShellView::PasswordAction(const base::DictValue& command) {
  Page* page = Find(command);
  auto* controller =
      page ? ManagePasswordsUIController::FromWebContents(page->contents())
           : nullptr;
  if (!controller) {
    return;
  }
  const std::string action = String(command, "action");
  if (action == "save") {
    const password_manager::PasswordForm& form = controller->GetPendingPassword();
    controller->SavePassword(form.username_value, form.password_value);
  } else if (action == "never") {
    controller->NeverSavePassword();
  } else {
    controller->OnNoInteraction();
  }
}

void ShellView::OnPermissionCanceled(const std::string& id) {
  SendEvent(EventOf("permission.canceled").Set("id", id));
}

void ShellView::RemovePage(const std::string& id) {
  auto it = pages_.find(id);
  if (it == pages_.end()) {
    return;
  }
  CloseDevTools(id);
  frames_.erase(id);
  views::WebView* view = it->second->view();
  if (auto* helper = find_in_page::FindTabHelper::FromWebContents(
          it->second->contents())) {
    helper->RemoveObserver(this);
  }
  pages_.erase(it);
  RemoveChildViewT(view);
}

void ShellView::OnTabAdopted(content::WebContents* contents,
                             content::WebContents* opener,
                             bool foreground) {
  const std::string id = "adopted-" +
                         base::NumberToString(base::Time::Now().ToTimeT()) +
                         "-" + base::NumberToString(++next_adopted_);
  // A tool opened by a tool works in the same Space.
  if (opener && IsToolURL(opener->GetLastCommittedURL())) {
    SetPageContext(contents, PageContext(PageKeyFor(opener)));
  }
  AddPage(id, contents);
  base::DictValue event = EventOf("page.adopted");
  event.Set("page", id);
  event.Set("opener", IdOf(opener));
  event.Set("url", contents->GetVisibleURL().spec());
  event.Set("background", !foreground);
  SendEvent(std::move(event));
}

void ShellView::OnTabRemoved(content::WebContents* contents) {
  const std::string id = IdOf(contents);
  if (id.empty()) {
    return;  // Closed on the UI's own request.
  }
  RemovePage(id);
  SendEvent(EventOf("page.closed").Set("page", id));
}

content::KeyboardEventProcessingResult ShellView::OnPageKey(
    content::WebContents* contents,
    const input::NativeWebKeyboardEvent& event) {
  using Result = content::KeyboardEventProcessingResult;
  // Letting go of Ctrl ends a tab switch.
  if (event.GetType() == blink::WebInputEvent::Type::kKeyUp &&
      event.windows_key_code == ui::VKEY_CONTROL) {
    SendEvent(EventOf("shortcut").Set("name", "ctrlUp"));
    return Result::NOT_HANDLED;
  }
  if (event.GetType() != blink::WebInputEvent::Type::kRawKeyDown) {
    return Result::NOT_HANDLED;
  }
  const int modifiers = event.GetModifiers();
  const bool ctrl = modifiers & blink::WebInputEvent::kControlKey;
  const bool shift = modifiers & blink::WebInputEvent::kShiftKey;
  const bool alt = modifiers & blink::WebInputEvent::kAltKey;
  const int key = event.windows_key_code;
  const bool is_tool = contents && contents->GetLastCommittedURL().SchemeIs("melon");
  const bool terminal =
      is_tool && contents->GetLastCommittedURL().host() == "terminal";

  // Developer tools.
  if (contents && !is_tool &&
      (key == ui::VKEY_F12 || (ctrl && shift && key == ui::VKEY_I))) {
    ToggleDevTools(IdOf(contents));
    return Result::HANDLED;
  }
  if (shift && !ctrl && key == ui::VKEY_ESCAPE && !hosts_.empty() && hosts_.begin()->second->browser()) {
    chrome::OpenTaskManager(hosts_.begin()->second->browser());
    return Result::HANDLED;
  }
  if (!ctrl || alt) {
    return Result::NOT_HANDLED;
  }
  // A terminal's Ctrl keys are its own (Ctrl+W, Ctrl+R, Ctrl+L...), except the ones that open and switch tabs.
  if (terminal && key != ui::VKEY_T && key != ui::VKEY_TAB) {
    return Result::NOT_HANDLED;
  }
  // Zoom: Chrome does it from its toolbar's accelerators, which this window doesn't have.
  if (contents && !is_tool && !shift) {
    if (key == ui::VKEY_OEM_PLUS || key == ui::VKEY_ADD) {
      zoom::PageZoom::Zoom(contents, content::PAGE_ZOOM_IN);
      return Result::HANDLED;
    }
    if (key == ui::VKEY_OEM_MINUS || key == ui::VKEY_SUBTRACT) {
      zoom::PageZoom::Zoom(contents, content::PAGE_ZOOM_OUT);
      return Result::HANDLED;
    }
    if (key == ui::VKEY_0 || key == ui::VKEY_NUMPAD0) {
      zoom::PageZoom::Zoom(contents, content::PAGE_ZOOM_RESET);
      return Result::HANDLED;
    }
  }
  std::string name;
  switch (key) {
    case ui::VKEY_T:
      name = shift ? "reopenTab" : "newTab";
      break;
    case ui::VKEY_K:
      name = "newTab";
      break;
    case ui::VKEY_L:
      name = "location";
      break;
    case ui::VKEY_W:
      name = "closeTab";
      break;
    case ui::VKEY_R:
      name = "reload";
      break;
    case ui::VKEY_F:
      name = "find";
      break;
    case ui::VKEY_TAB:
      name = shift ? "prevTab" : "nextTab";
      break;
    case ui::VKEY_OEM_COMMA:
      name = "settings";
      break;
    default:
      if (key >= ui::VKEY_1 && key <= ui::VKEY_9) {
        name = "tab" + base::NumberToString(key - ui::VKEY_0);
        break;
      }
      return Result::NOT_HANDLED;
  }
  SendEvent(EventOf("shortcut").Set("name", name));
  return Result::HANDLED;
}

void ShellView::HandleCommand(const base::DictValue& command) {
  ui_ready_ = true;
  const std::string type = String(command, "type");
  views::Widget* widget = GetWidget();
  if (type == "page.create") {
    CreatePage(command);
  } else if (type == "page.close") {
    ClosePage(String(command, "page"));
  } else if (type == "extensions.query") {
    if (Page* page = Find(command)) {
      SendEvent(EventOf("extensions.list")
                    .Set("page", String(command, "page"))
                    .Set("items", ListExtensionActions(Profile::FromBrowserContext(
                                      page->contents()->GetBrowserContext()))));
    }
  } else if (type == "extension.act") {
    if (Page* page = Find(command)) {
      const gfx::Point origin = ui_->GetBoundsInScreen().origin();
      RunExtensionAction(
          Profile::FromBrowserContext(page->contents()->GetBrowserContext()),
          page->contents(), String(command, "id"), GetWidget(),
          gfx::Rect(origin.x() + command.FindInt("x").value_or(0),
                    origin.y() + command.FindInt("y").value_or(0),
                    command.FindInt("width").value_or(0),
                    command.FindInt("height").value_or(0)));
    }
  } else if (type == "menu.show") {
    ShowMenu(command);
  } else if (type == "password.act") {
    PasswordAction(command);
  } else if (type == "download.act") {
    for (auto& [profile, watcher] : downloads_) {
      watcher->Act(String(command, "id"), String(command, "action"));
      if (String(command, "action") == "folder") {
        break;  // One folder window, not one per profile.
      }
    }
  } else if (type == "permission.respond") {
    RespondToPermission(String(command, "id"),
                        command.FindBool("allow").value_or(false));
  } else if (type == "core.call") {
    CallFromUI(command);
  } else if (type == "layout.set") {
    SetFrames(command);
  } else if (type == "overlay.set") {
    SetOverlay(command);
  } else if (type == "import.list") {
    if (!import_) {
      import_ = std::make_unique<BrowserImport>(
          base::BindRepeating(&ShellView::SendEvent, weak_factory_.GetWeakPtr()));
    }
    import_->List();
  } else if (type == "import.run") {
    const base::ListValue* items = command.FindList("items");
    HostBrowser* host = HostFor(String(command, "profile"));
    if (import_ && items && host) {
      import_->Run(host->browser() ? host->browser()->GetProfile() : nullptr, command.FindInt("index").value_or(-1), *items);
    }
  } else if (type == "browser.default" || type == "browser.makeDefault") {
    auto reply = base::BindOnce(
        [](base::WeakPtr<ShellView> self, shell_integration::DefaultWebClientState state) {
          if (self) {
            self->SendEvent(EventOf("browser.default").Set("isDefault", state == shell_integration::IS_DEFAULT));
          }
        },
        weak_factory_.GetWeakPtr());
    auto worker = base::MakeRefCounted<shell_integration::DefaultBrowserWorker>();
    if (type == "browser.makeDefault") {
      worker->StartSetAsDefault(std::move(reply));
    } else {
      worker->StartCheckIsDefault(std::move(reply));
    }
  } else if (type == "prefs.get" || type == "prefs.set") {
    HandleSettingsPrefs(command, base::BindRepeating(&ShellView::SendEvent, weak_factory_.GetWeakPtr()));
  } else if (type == "window.taskManager") {
    if (!hosts_.empty() && hosts_.begin()->second->browser()) {
      chrome::OpenTaskManager(hosts_.begin()->second->browser());
    }
  } else if (type == "window.noDrag") {
    NoDragRects().clear();
    if (const base::ListValue* list = command.FindList("rects")) {
      for (const base::Value& v : *list) {
        if (const base::DictValue* d = v.GetIfDict()) {
          NoDragRects().emplace_back(d->FindInt("x").value_or(0), d->FindInt("y").value_or(0),
                                     d->FindInt("width").value_or(0), d->FindInt("height").value_or(0));
        }
      }
    }
  } else if (type == "window.minimize") {
    widget->Minimize();
  } else if (type == "window.toggleMaximize") {
    widget->IsMaximized() ? widget->Restore() : widget->Maximize();
  } else if (type == "window.material") {
    const std::string name = String(command, "material");
    const Material material = name == "mica"       ? Material::kMica
                              : name == "mica-alt" ? Material::kMicaAlt
                              : name == "none"     ? Material::kNone
                                                   : Material::kAcrylic;
    ApplyWindowMaterial(widget, material);
  } else if (type == "window.mode") {
    SetGuideMode(String(command, "mode") == "guide");
  } else if (type == "window.close") {
    widget->Close();
  } else if (Page* page = Find(command)) {
    content::NavigationController& history = page->contents()->GetController();
    if (type == "page.peek") {
      const GURL url(String(command, "url"));
      if (url.SchemeIsHTTPOrHTTPS()) {
        PeekAt(String(command, "page"), url);
      }
    } else if (type == "page.devtools") {
      ToggleDevTools(String(command, "page"));
    } else if (type == "page.media") {
      // Play, pause, next and previous for whatever the page is playing.
      const std::string action = String(command, "action");
      if (auto* session = content::MediaSession::GetIfExists(page->contents())) {
        if (action == "pause") {
          session->Suspend(content::MediaSession::SuspendType::kUI);
        } else if (action == "play") {
          session->Resume(content::MediaSession::SuspendType::kUI);
        } else if (action == "next") {
          session->DidReceiveAction(media_session::mojom::MediaSessionAction::kNextTrack);
        } else if (action == "previous") {
          session->DidReceiveAction(media_session::mojom::MediaSessionAction::kPreviousTrack);
        }
      }
    } else if (type == "page.zoom") {
      const std::string action = String(command, "action");
      if (action == "in") {
        zoom::PageZoom::Zoom(page->contents(), content::PAGE_ZOOM_IN);
      } else if (action == "out") {
        zoom::PageZoom::Zoom(page->contents(), content::PAGE_ZOOM_OUT);
      } else if (action == "reset") {
        zoom::PageZoom::Zoom(page->contents(), content::PAGE_ZOOM_RESET);
      }
      page->SendStateNow();
    } else if (type == "page.thumbnail") {
      // A small picture of what the page shows, for the tab switcher; only a page on screen has frames to copy.
      content::RenderWidgetHostView* rwhv = page->contents()->GetRenderWidgetHostView();
      if (rwhv && rwhv->IsSurfaceAvailableForCopy()) {
        const gfx::Size view = rwhv->GetViewBounds().size();
        const int width = 480;
        const int height = view.width() > 0 ? width * view.height() / view.width() : 300;
        rwhv->CopyFromSurface(
            gfx::Rect(), gfx::Size(width, height), base::Seconds(2),
            base::BindOnce(
                [](base::WeakPtr<ShellView> self, std::string id, const content::CopyFromSurfaceResult& result) {
                  if (!self || !result.has_value()) {
                    return;
                  }
                  std::optional<std::vector<uint8_t>> jpeg = gfx::JPEGCodec::Encode(result->bitmap, 82);
                  if (jpeg) {
                    self->SendEvent(EventOf("page.thumbnail")
                                        .Set("page", id)
                                        .Set("image", "data:image/jpeg;base64," + base::Base64Encode(*jpeg)));
                  }
                },
                weak_factory_.GetWeakPtr(), String(command, "page")));
      }
    } else if (type == "page.screenshot") {
      // The page as it shows, at full size, saved to Downloads as a PNG; the UI opens it in a tab.
      content::RenderWidgetHostView* rwhv = page->contents()->GetRenderWidgetHostView();
      if (rwhv && rwhv->IsSurfaceAvailableForCopy()) {
        rwhv->CopyFromSurface(
            gfx::Rect(), gfx::Size(), base::Seconds(3),
            base::BindOnce(
                [](base::WeakPtr<ShellView> self, std::string id, const content::CopyFromSurfaceResult& result) {
                  if (!self || !result.has_value()) {
                    return;
                  }
                  std::optional<std::vector<uint8_t>> png =
                      gfx::PNGCodec::EncodeBGRASkBitmap(result->bitmap, /*discard_transparency=*/true);
                  if (!png) {
                    return;
                  }
                  base::ThreadPool::PostTaskAndReplyWithResult(
                      FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
                      base::BindOnce(
                          [](std::vector<uint8_t> data) -> base::FilePath {
                            base::FilePath dir;
                            if (!base::PathService::Get(chrome::DIR_DEFAULT_DOWNLOADS, &dir)) {
                              return base::FilePath();
                            }
                            base::Time::Exploded t;
                            base::Time::Now().LocalExplode(&t);
                            const std::string name = base::StringPrintf(
                                "Melon Screenshot %04d-%02d-%02d at %02d.%02d.%02d.png", t.year, t.month,
                                t.day_of_month, t.hour, t.minute, t.second);
                            const base::FilePath path =
                                base::GetUniquePath(dir.AppendASCII(name));
                            return !path.empty() && base::WriteFile(path, data) ? path : base::FilePath();
                          },
                          std::move(*png)),
                      base::BindOnce(
                          [](base::WeakPtr<ShellView> self, std::string id, base::FilePath path) {
                            if (self && !path.empty()) {
                              self->SendEvent(EventOf("page.screenshot")
                                                  .Set("page", id)
                                                  .Set("url", net::FilePathToFileURL(path).spec()));
                            }
                          },
                          self, id));
                },
                weak_factory_.GetWeakPtr(), String(command, "page")));
      }
    } else if (type == "page.print") {
      printing::StartPrint(page->contents(), /*print_preview_disabled=*/false, /*has_selection=*/false);
    } else if (type == "page.permission") {
      const GURL url = page->contents()->GetLastCommittedURL();
      const std::string kind = String(command, "kind");
      const std::string value = String(command, "value");
      if (url.SchemeIsHTTPOrHTTPS()) {
        auto* settings = HostContentSettingsMapFactory::GetForProfile(
            Profile::FromBrowserContext(page->contents()->GetBrowserContext()));
        for (const auto& [name, setting] : PermissionKinds()) {
          if (name == kind) {
            settings->SetContentSettingDefaultScope(
                url, url, setting,
                value == "allow"   ? CONTENT_SETTING_ALLOW
                : value == "block" ? CONTENT_SETTING_BLOCK
                                   : CONTENT_SETTING_DEFAULT);
          }
        }
      }
      page->SendStateNow();
    } else if (type == "page.mute") {
      page->contents()->SetAudioMuted(command.FindBool("muted").value_or(false));
      page->SendStateNow();
    } else if (type == "page.navigate") {
      const GURL url(String(command, "url"));
      if (IsPageURL(url)) {
        page->Load(url);
        page->contents()->Focus();
      }
    } else if (type == "page.back" && history.CanGoBack()) {
      history.GoBack();
    } else if (type == "page.forward" && history.CanGoForward()) {
      history.GoForward();
    } else if (type == "page.reload") {
      history.Reload(content::ReloadType::NORMAL, true);
    } else if (type == "page.stop") {
      page->contents()->Stop();
    } else if (type == "find.start") {
      const std::string text = String(command, "text");
      auto* helper =
          find_in_page::FindTabHelper::FromWebContents(page->contents());
      if (helper && !text.empty()) {
        helper->StartFinding(base::UTF8ToUTF16(text),
                             command.FindBool("forward").value_or(true),
                             /*case_sensitive=*/false, /*find_match=*/true);
      } else if (helper) {
        helper->StopFinding(find_in_page::SelectionAction::kClear);
      }
    } else if (type == "find.stop") {
      if (auto* helper =
              find_in_page::FindTabHelper::FromWebContents(page->contents())) {
        helper->StopFinding(find_in_page::SelectionAction::kClear);
      }
      page->contents()->Focus();
    } else if (type == "page.focus") {
      page->contents()->Focus();
      Activate(page->contents());
    }
  }
}

// The shell UI keeps the Spaces in the Core, as the macOS app does. Nothing else of the Core is open to it.
void ShellView::CallFromUI(const base::DictValue& command) {
  const std::string method = String(command, "method");
  const std::string id = String(command, "id");
  // The shell UI is the only caller; the Core still gates each method by this origin.
  static constexpr std::string_view kPrefixes[] = {"spaces.", "remote.", "pairing.", "devices.", "cloud.", "appupdate.", "agentMcp."};
  bool allowed = false;
  for (std::string_view prefix : kPrefixes) {
    allowed = allowed || method.starts_with(prefix);
  }
  if (!allowed) {
    return;
  }
  const base::DictValue* params = command.FindDict("params");
  CallCore(method, params ? params->Clone() : base::DictValue(),
           base::BindOnce(&ShellView::OnCoreReply, weak_factory_.GetWeakPtr(),
                          id));
}

void ShellView::OnCoreReply(const std::string& id,
                            std::optional<base::DictValue> reply) {
  base::DictValue event = EventOf("core.result").Set("id", id);
  if (reply) {
    event.Set("reply", std::move(*reply));
  }
  SendEvent(std::move(event));
}

// Each Space's profile is its own directory, named as on macOS (melon_engine.mm, MelonSanitizeProfileDirName), so
// cookies, storage and extensions are the Space's.
HostBrowser* ShellView::HostFor(const std::string& profile_id) {
  Profile* profile = profile_;
  if (!profile_id.empty() && profile_id != "default") {
    std::string name = "melon-";
    for (char c : profile_id) {
      name += base::IsAsciiAlphaNumeric(c) || c == '-' || c == '_' ? c : '_';
    }
    ProfileManager* manager = g_browser_process->profile_manager();
    profile = manager->GetProfile(manager->user_data_dir().AppendASCII(name));
  }
  if (!profile) {
    return nullptr;
  }
  ApplyProfileDefaults(profile);
  if (!downloads_.contains(profile)) {
    downloads_[profile] = std::make_unique<DownloadWatcher>(
        profile, base::BindRepeating(&ShellView::SendEvent,
                                     weak_factory_.GetWeakPtr()));
  }
  std::unique_ptr<HostBrowser>& host = hosts_[profile];
  if (!host) {
    profile_keep_alives_.push_back(std::make_unique<ScopedProfileKeepAlive>(
        profile, ProfileKeepAliveOrigin::kBrowserWindow));
    host = std::make_unique<HostBrowser>(profile, this);
    if (GetWidget()) {
      host->SetNativeWindow(GetWidget()->GetNativeWindow());
    }
  }
  return host.get();
}

void ShellView::Activate(content::WebContents* contents) {
  auto it = hosts_.find(Profile::FromBrowserContext(contents->GetBrowserContext()));
  if (it != hosts_.end()) {
    it->second->Activate(contents);
  }
}

void ShellView::ClosePage(const std::string& id) {
  auto page = pages_.find(id);
  if (page == pages_.end()) {
    return;
  }
  content::WebContents* contents = page->second->contents();
  auto host = hosts_.find(Profile::FromBrowserContext(contents->GetBrowserContext()));
  RemovePage(id);
  if (host != hosts_.end()) {
    host->second->Close(contents);
  }
}

void ShellView::CreatePage(const base::DictValue& command) {
  const std::string id = String(command, "page");
  const GURL url(String(command, "url"));
  if (id.empty() || pages_.contains(id)) {
    return;
  }
  HostBrowser* host = HostFor(String(command, "profile"));
  content::WebContents* contents = host ? host->AddTab() : nullptr;
  if (!contents) {
    return;
  }
  AddPage(id, contents);
  // A tool's Space and theme are the tab's, set before it loads and out of the page's reach.
  if (const base::DictValue* context = command.FindDict("context")) {
    std::optional<std::string> json = base::WriteJson(*context);
    SetPageContext(contents, json.value_or(std::string()));
  }
  const bool allowed = IsPageURL(url) || IsToolURL(url);
  pages_[id]->Load(allowed ? url : GURL("about:blank"));
}

// A page, with developer tools under it if they are open.
void ShellView::PlaceFrame(const std::string& id) {
  auto page = pages_.find(id);
  auto frame = frames_.find(id);
  if (page == pages_.end() || frame == frames_.end()) {
    return;
  }
  gfx::Rect rect = frame->second;
  auto docked = devtools_.find(id);
  if (docked != devtools_.end()) {
    const int tools = rect.height() * 2 / 5;
    docked->second.view->SetBoundsRect(
        gfx::Rect(rect.x(), rect.bottom() - tools, rect.width(), tools));
    docked->second.view->SetVisible(true);
    rect.set_height(rect.height() - tools);
  }
  page->second->view()->SetBoundsRect(rect);
  page->second->view()->SetVisible(true);
}

void ShellView::ToggleDevTools(const std::string& id) {
  auto page = pages_.find(id);
  if (page == pages_.end()) {
    return;
  }
  if (devtools_.contains(id)) {
    CloseDevTools(id);
    PlaceFrame(id);
    return;
  }
  auto* view = AddChildView(std::make_unique<views::WebView>(
      page->second->contents()->GetBrowserContext()));
  auto dock = DevToolsDock::Create(
      page->second->contents(), view,
      base::BindRepeating(
          [](base::WeakPtr<ShellView> shell, std::string id) {
            if (shell) {
              shell->CloseDevTools(id);
              shell->PlaceFrame(id);
            }
          },
          weak_factory_.GetWeakPtr(), id));
  if (!dock) {
    RemoveChildViewT(view);
    return;
  }
  devtools_[id] = {std::move(dock), view};
  PlaceFrame(id);
}

void ShellView::CloseDevTools(const std::string& id) {
  auto docked = devtools_.find(id);
  if (docked == devtools_.end()) {
    return;
  }
  views::WebView* view = docked->second.view;
  devtools_.erase(docked);
  RemoveChildViewT(view);
}

void ShellView::SetFrames(const base::DictValue& command) {
  const base::ListValue* frames = command.FindList("frames");
  if (!frames) {
    return;
  }
  std::set<std::string> shown;
  for (const base::Value& value : *frames) {
    const base::DictValue* frame = value.GetIfDict();
    Page* page = frame ? Find(*frame) : nullptr;
    if (!page) {
      continue;
    }
    shown.insert(String(*frame, "page"));
    frames_[String(*frame, "page")] = RectFrom(*frame);
    PlaceFrame(String(*frame, "page"));
    page->view()->holder()->SetNativeViewCornerRadii(
        gfx::RoundedCornersF(frame->FindInt("radius").value_or(0)));
    page->view()->SetVisible(true);
  }
  for (auto& [id, page] : pages_) {
    if (!shown.contains(id)) {
      page->view()->SetVisible(false);
      if (auto docked = devtools_.find(id); docked != devtools_.end()) {
        docked->second.view->SetVisible(false);
      }
    }
  }
  // A page that has just come on screen alone takes the keyboard.
  const std::string only = shown.size() == 1 ? *shown.begin() : std::string();
  if (!only.empty() && only != focused_page_ && !glass_->GetVisible()) {
    pages_[only]->contents()->Focus();
    Activate(pages_[only]->contents());
  }
  focused_page_ = only;
  // Something must have the keyboard, or no shortcut works: nothing does after a start that restored a split.
  if (!GetWidget()->GetFocusManager()->GetFocusedView()) {
    ui_->RequestFocus();
    ui_contents_->Focus();
  }
  SendWindowState();
}

// While the overlay is up the UI is drawn above the pages (its page is clear where they are), with the pages blurred
// behind the overlay's rect by a layer between the two.
void ShellView::SetOverlay(const base::DictValue& command) {
  const base::DictValue* rect = command.FindDict("rect");
  if (rect) {
    glass_->SetBoundsRect(RectFrom(*rect));
    glass_->layer()->SetRoundedCornerRadius(
        gfx::RoundedCornersF(rect->FindInt("radius").value_or(0)));
    glass_->SetVisible(true);
    ReorderChildView(glass_, children().size());
    ReorderChildView(ui_, children().size());
    ui_contents_->Focus();
    return;
  }
  if (!glass_->GetVisible()) {
    return;
  }
  glass_->SetVisible(false);
  ReorderChildView(ui_, 0);
  auto it = pages_.find(focused_page_);
  if (it != pages_.end()) {
    it->second->contents()->Focus();
  } else {
    ui_contents_->Focus();
  }
}

void ShellView::Layout(PassKey) {
  if (!ui_) {
    return;
  }
  gfx::Rect bounds = GetLocalBounds();
  bounds.Inset(kResizeBorder);
  ui_->SetBoundsRect(bounds);
}

void ShellView::SendWindowState() {
  views::Widget* widget = GetWidget();
  if (!widget) {
    return;
  }
  SendEvent(EventOf("window.state")
                .Set("width", width())
                .Set("height", height())
                .Set("maximized", widget->IsMaximized())
                .Set("active", widget->IsActive()));
}

namespace {

// The window opened as the guide (a first start) has no browser bounds to go back to.
bool InGuideBounds(const gfx::Rect& bounds) {
  return bounds.width() == kGuideWidth && bounds.height() == kGuideHeight;
}

}  // namespace

// The guide's card on the display the window is on, centered in its work area.
static gfx::Rect GuideBounds(const gfx::Rect& near) {
  const gfx::Rect area =
      display::Screen::Get()->GetDisplayMatching(near).work_area();
  gfx::Rect bounds(0, 0, std::min(kGuideWidth, area.width()),
                   std::min(kGuideHeight, area.height()));
  bounds.set_x(area.x() + (area.width() - bounds.width()) / 2);
  bounds.set_y(area.y() + (area.height() - bounds.height()) / 2);
  return bounds;
}

void ShellView::SetGuideMode(bool guide) {
  views::Widget* widget = GetWidget();
  if (!widget) {
    return;
  }
  views::WidgetDelegate* delegate = widget->widget_delegate();
  if (guide) {
    if (!guide_ && !InGuideBounds(widget->GetRestoredBounds())) {
      browser_bounds_ = widget->GetRestoredBounds();
      browser_maximized_ = widget->IsMaximized();
    }
    guide_ = true;
    delegate->SetCanResize(false);
    delegate->SetCanMaximize(false);
    if (widget->IsMaximized()) {
      widget->Restore();
    }
    widget->SetBounds(GuideBounds(widget->GetWindowBoundsInScreen()));
    return;
  }
  // A first start opens at the guide's size; with the guide already done (or skipped), it opens out too.
  if (!guide_ && !InGuideBounds(widget->GetRestoredBounds())) {
    return;
  }
  guide_ = false;
  delegate->SetCanResize(true);
  delegate->SetCanMaximize(true);
  const gfx::Rect area = display::Screen::Get()
                             ->GetDisplayMatching(widget->GetWindowBoundsInScreen())
                             .work_area();
  gfx::Rect bounds = browser_bounds_.value_or(gfx::Rect(0, 0, 1200, 760));
  if (!browser_bounds_) {
    bounds.set_size(gfx::Size(std::min(bounds.width(), area.width()),
                              std::min(bounds.height(), area.height())));
    bounds.set_x(area.x() + (area.width() - bounds.width()) / 2);
    bounds.set_y(area.y() + (area.height() - bounds.height()) / 2);
  }
  widget->SetBounds(bounds);
  if (browser_maximized_) {
    widget->Maximize();
  }
}

void ShellView::OnWidgetBoundsChanged(views::Widget*, const gfx::Rect&) {
  SendWindowState();
}

void ShellView::OnWidgetActivationChanged(views::Widget*, bool) {
  SendWindowState();
}

namespace {

base::FilePath WindowStateFile() {
  base::FilePath dir;
  base::PathService::Get(chrome::DIR_USER_DATA, &dir);
  return dir.AppendASCII("melon-window.json");
}

// Where the window was left: its restored bounds, and whether it was maximized.
void SaveWindowState(const gfx::Rect& bounds, bool maximized) {
  std::optional<std::string> json = base::WriteJson(
      base::DictValue()
          .Set("x", bounds.x())
          .Set("y", bounds.y())
          .Set("width", bounds.width())
          .Set("height", bounds.height())
          .Set("maximized", maximized));
  if (json) {
    base::WriteFile(WindowStateFile(), *json);
  }
}

void SaveWindowState(views::Widget* widget) {
  SaveWindowState(widget->GetRestoredBounds(), widget->IsMaximized());
}

// The saved bounds, if they still land on a screen.
std::optional<gfx::Rect> LoadWindowBounds(bool* maximized) {
  std::string text;
  if (!base::ReadFileToString(WindowStateFile(), &text)) {
    return std::nullopt;
  }
  std::optional<base::DictValue> dict = base::JSONReader::ReadDict(text, base::JSON_PARSE_RFC);
  if (!dict) {
    return std::nullopt;
  }
  gfx::Rect bounds(dict->FindInt("x").value_or(0), dict->FindInt("y").value_or(0),
                   dict->FindInt("width").value_or(0),
                   dict->FindInt("height").value_or(0));
  *maximized = dict->FindBool("maximized").value_or(false);
  if (bounds.width() < 400 || bounds.height() < 300) {
    return std::nullopt;
  }
  const display::Display display =
      display::Screen::Get()->GetDisplayMatching(bounds);
  if (!display.work_area().Intersects(bounds)) {
    return std::nullopt;
  }
  return bounds;
}

}  // namespace

void ShellView::OnWidgetDestroying(views::Widget* widget) {
  // Closed during the guide: the next start shows the guide again, so nothing is kept but what the browser had.
  if (!guide_) {
    SaveWindowState(widget);
  } else if (browser_bounds_) {
    SaveWindowState(*browser_bounds_, browser_maximized_);
  }
  widget->RemoveObserver(this);
  web_ui_ = nullptr;
  while (!pages_.empty()) {
    RemovePage(pages_.begin()->first);
  }
  for (auto& [profile, host] : hosts_) {
    host->CloseAll();
  }
}

namespace {

// The whole window is client area. This only says where it can be dragged and resized.
class ShellFrameView : public views::FrameView {
 public:
  gfx::Rect GetBoundsForClientView() const override { return bounds(); }
  gfx::Rect GetWindowBoundsForClientBounds(
      const gfx::Rect& client_bounds) const override {
    return client_bounds;
  }
  int NonClientHitTest(const gfx::Point& p) override {
    if (!GetWidget()->IsMaximized() &&
        GetWidget()->widget_delegate()->CanResize()) {
      const bool left = p.x() < kResizeBorder;
      const bool right = p.x() >= width() - kResizeBorder;
      const bool top = p.y() < kResizeBorder;
      const bool bottom = p.y() >= height() - kResizeBorder;
      if (top && left) return HTTOPLEFT;
      if (top && right) return HTTOPRIGHT;
      if (bottom && left) return HTBOTTOMLEFT;
      if (bottom && right) return HTBOTTOMRIGHT;
      if (left) return HTLEFT;
      if (right) return HTRIGHT;
      if (top) return HTTOP;
      if (bottom) return HTBOTTOM;
    }
    // The title strip drags the window, except under the UI's window buttons.
    if (!NoDragRects().empty()) {
      const gfx::Point ui(p.x() - kResizeBorder, p.y() - kResizeBorder);
      return ui.y() < kTitleBar && !InNoDrag(ui) ? HTCAPTION : HTCLIENT;
    }
    return p.y() < kResizeBorder + kTitleBar &&
                   p.x() >= kResizeBorder + kLeadingButtons &&
                   p.x() < width() - kResizeBorder - kWindowButtons
               ? HTCAPTION
               : HTCLIENT;
  }
};

class ShellDelegate : public views::WidgetDelegate {
 public:
  ShellDelegate() {
    SetCanResize(true);
    SetCanMaximize(true);
    SetCanMinimize(true);
    SetTitle(u"Melon");
  }
  std::unique_ptr<views::FrameView> CreateFrameView(views::Widget*) override {
    return std::make_unique<ShellFrameView>();
  }
};

struct ShellWindow {
  std::unique_ptr<ShellDelegate> delegate;
  std::unique_ptr<views::Widget> widget;
  base::OnceClosure on_closed;

  void Close(views::Widget::ClosedReason) {
    // Not from inside the widget's own call stack.
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(
                       [](ShellWindow* self) {
                         self->widget.reset();
                         base::OnceClosure done = std::move(self->on_closed);
                         delete self;
                         std::move(done).Run();
                       },
                       this));
  }
};

}  // namespace

void ShowShellWindow(Profile* profile,
                     Material material,
                     base::OnceClosure on_closed) {
  auto* window = new ShellWindow;
  window->delegate = std::make_unique<ShellDelegate>();
  window->widget = std::make_unique<views::Widget>();
  window->on_closed = std::move(on_closed);

  // The contents go through the delegate (Widget::SetContentsView would drop the frame view).
  ShellView* view = window->delegate->SetContentsView(
      std::make_unique<ShellView>(profile));

  views::Widget::InitParams params(
      views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  params.delegate = window->delegate.get();
  bool maximized = false;
  // No saved window yet is a first start: open as the guide's card so no browser window shows behind it first.
  std::optional<gfx::Rect> saved = LoadWindowBounds(&maximized);
  params.bounds = saved ? *saved
                        : GuideBounds(display::Screen::Get()
                                          ->GetPrimaryDisplay()
                                          .work_area());
  params.remove_standard_frame = true;
#if !BUILDFLAG(IS_WIN)
  // Not on Windows: Views gives a translucent window no sizing frame and no maximize there.
  params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
#endif
  window->widget->Init(std::move(params));
  window->widget->MakeCloseSynchronous(
      base::BindOnce(&ShellWindow::Close, base::Unretained(window)));

  view->Populate();
  if (!ApplyWindowMaterial(window->widget.get(), material)) {
    view->SetBackground(
        views::CreateSolidBackground(SkColorSetRGB(236, 234, 244)));
  }
  ApplyWindowIcon(window->widget.get());
  window->widget->Show();
  if (maximized) {
    window->widget->Maximize();
  }
}

}  // namespace melon
