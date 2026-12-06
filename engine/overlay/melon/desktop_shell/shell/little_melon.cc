#include "melon/desktop_shell/shell/little_melon.h"

#include <memory>

#include "base/functional/bind.h"
#include "base/memory/raw_ptr.h"
#include "base/strings/utf_string_conversions.h"
#include "chrome/browser/profiles/profile.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/web_contents_observer.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/views/controls/button/md_text_button.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/layout/box_layout_view.h"
#include "ui/views/layout/flex_layout.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/window/dialog_delegate.h"
#include "ui/views/widget/widget_observer.h"
#include "base/no_destructor.h"

namespace melon {

namespace {

constexpr int kBar = 40;

class Window : public views::View, public content::WebContentsObserver {
 public:
  Window(Profile* profile,
         content::WebContents* contents,
         const GURL& url,
         base::RepeatingCallback<void(const GURL&)> keep,
         base::OnceClosure closed)
      : content::WebContentsObserver(contents),
        keep_(std::move(keep)),
        closed_(std::move(closed)),
        contents_(contents) {
    contents_->GetController().LoadURL(url, content::Referrer(),
                                       ui::PAGE_TRANSITION_LINK, std::string());

    auto* bar = AddChildView(std::make_unique<views::BoxLayoutView>());
    bar->SetInsideBorderInsets(gfx::Insets::VH(6, 10));
    bar->SetBetweenChildSpacing(8);
    address_ = bar->AddChildView(std::make_unique<views::Label>(
        base::UTF8ToUTF16(url.host())));
    bar->SetFlexForView(address_, 1);
    bar->AddChildView(std::make_unique<views::MdTextButton>(
        base::BindRepeating(&Window::Keep, base::Unretained(this)),
        u"Open as tab"));
    bar->AddChildView(std::make_unique<views::MdTextButton>(
        base::BindRepeating(&Window::Dismiss, base::Unretained(this)),
        u"Close"));
    bar_ = bar;

    web_view_ = AddChildView(std::make_unique<views::WebView>(profile));
    web_view_->SetWebContents(contents_.get());
  }

  ~Window() override {
    web_view_->SetWebContents(nullptr);
    // The page lives in a tab of the host Browser, which is the one to let it go.
    std::move(closed_).Run();
  }

  // views::View:
  void Layout(PassKey) override {
    gfx::Rect all = GetLocalBounds();
    bar_->SetBounds(0, 0, all.width(), kBar);
    web_view_->SetBounds(0, kBar, all.width(), std::max(0, all.height() - kBar));
  }

  // content::WebContentsObserver:
  void DidFinishNavigation(content::NavigationHandle*) override { Refresh(); }
  void TitleWasSet(content::NavigationEntry*) override { Refresh(); }

  void set_delegate(views::DialogDelegate* delegate) { delegate_ = delegate; }

 private:
  void Refresh() {
    address_->SetText(base::UTF8ToUTF16(contents_->GetVisibleURL().host()));
    const std::u16string title = contents_->GetTitle();
    if (delegate_) {
      delegate_->SetTitle(title.empty() ? u"Little Melon" : title);
    }
  }
  void Keep() {
    keep_.Run(contents_->GetVisibleURL());
    Dismiss();
  }
  void Dismiss() {
    if (GetWidget()) {
      GetWidget()->Close();
    }
  }

  base::RepeatingCallback<void(const GURL&)> keep_;
  base::OnceClosure closed_;
  raw_ptr<content::WebContents> contents_;
  raw_ptr<views::WebView> web_view_ = nullptr;
  raw_ptr<views::View> bar_ = nullptr;
  raw_ptr<views::Label> address_ = nullptr;
  raw_ptr<views::DialogDelegate> delegate_ = nullptr;
};

views::Widget* g_open = nullptr;

class Closer : public views::WidgetObserver {
 public:
  void OnWidgetDestroying(views::Widget*) override { g_open = nullptr; }
};

}  // namespace

void ShowLittleMelon(Profile* profile,
                     gfx::NativeWindow parent,
                     content::WebContents* contents,
                     const GURL& url,
                     const gfx::Rect& over,
                     base::RepeatingCallback<void(const GURL&)> keep,
                     base::OnceClosure closed) {
  if (g_open) {
    g_open->Close();
    g_open = nullptr;
  }
  auto delegate = std::make_unique<views::DialogDelegate>();
  delegate->SetButtons(static_cast<int>(ui::mojom::DialogButton::kNone));
  delegate->SetModalType(ui::mojom::ModalType::kNone);
  delegate->SetTitle(u"Little Melon");
  delegate->SetCanResize(true);
  delegate->SetHasWindowSizeControls(true);
  auto window = std::make_unique<Window>(profile, contents, url, std::move(keep), std::move(closed));
  window->set_delegate(delegate.get());
  delegate->SetContentsView(std::move(window));
  views::Widget* widget =
      views::DialogDelegate::CreateDialogWidget(std::move(delegate), nullptr, parent);
  widget->SetBounds(gfx::Rect(over.x() + over.width() / 8,
                              over.y() + over.height() / 12,
                              over.width() * 3 / 4, over.height() * 5 / 6));
  static base::NoDestructor<Closer> closer;
  widget->AddObserver(closer.get());
  g_open = widget;
  widget->Show();
}

}  // namespace melon
