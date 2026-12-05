#include "melon/desktop_shell/poc/shell_window.h"

#include <algorithm>
#include <memory>
#include <string>
#include <utility>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "build/build_config.h"
#include "content/public/browser/web_contents.h"
#include "melon/desktop_shell/poc/pages.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/aura/window.h"
#include "ui/base/accelerators/accelerator.h"
#include "ui/base/hit_test.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/dialog_button.mojom.h"
#include "ui/compositor/layer.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/views/animation/animation_builder.h"
#include "ui/views/background.h"
#include "ui/views/controls/button/label_button.h"
#include "ui/views/controls/resize_area.h"
#include "ui/views/controls/resize_area_delegate.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/window/frame_view.h"

namespace melon {
namespace {

constexpr int kTitleBar = 40;
constexpr int kSidebar = 240;
constexpr int kGap = 8;
constexpr int kResizeBorder = 6;
constexpr int kButton = 46;
constexpr float kRadius = 12;

// The whole window is client area. This only says where it can be dragged and resized.
class ShellFrameView : public views::FrameView {
 public:
  gfx::Rect GetBoundsForClientView() const override { return bounds(); }
  gfx::Rect GetWindowBoundsForClientBounds(
      const gfx::Rect& client_bounds) const override {
    return client_bounds;
  }
  int NonClientHitTest(const gfx::Point& p) override {
    const bool left = p.x() < kResizeBorder;
    const bool right = p.x() >= width() - kResizeBorder;
    const bool top = p.y() < kResizeBorder;
    const bool bottom = p.y() >= height() - kResizeBorder;
    if (!GetWidget()->IsMaximized()) {
      if (top && left) return HTTOPLEFT;
      if (top && right) return HTTOPRIGHT;
      if (bottom && left) return HTBOTTOMLEFT;
      if (bottom && right) return HTBOTTOMRIGHT;
      if (left) return HTLEFT;
      if (right) return HTRIGHT;
      if (top) return HTTOP;
      if (bottom) return HTBOTTOM;
    }
    // The title strip drags the window, except under its three buttons.
    return p.y() < kTitleBar && p.x() < width() - 3 * kButton ? HTCAPTION
                                                              : HTCLIENT;
  }
};

class ShellView : public views::View, public views::ResizeAreaDelegate {
 public:
  ShellView() = default;

  // Called once the view is in its window: a WebView created and loaded before that never showed its page.
  void Populate(content::BrowserContext* context, const ShellOptions& options) {
    sidebar_ = AddWeb(context, SidebarPage(), /*transparent=*/true);
    left_ = AddWeb(context,
                   options.left.is_valid() ? options.left : ContentPage(0),
                   false);
    right_ = AddWeb(context,
                    options.right.is_valid() ? options.right : ContentPage(1),
                    false);
    divider_ = AddChildView(std::make_unique<views::ResizeArea>(this));
    minimize_ = AddButton(u"—", &views::Widget::Minimize);
    maximize_ = AddButton(u"□", &views::Widget::Maximize);
    close_ = AddButton(u"×", &views::Widget::Close);

    // Added after the pages, so both layers composite above them: first the blur of whatever is below, then the
    // transparent web surface drawn on it.
    glass_ = AddChildView(std::make_unique<views::View>());
    glass_->SetPaintToLayer();
    glass_->layer()->SetFillsBoundsOpaquely(false);
    glass_->layer()->SetRoundedCornerRadius(gfx::RoundedCornersF(kRadius));
    glass_->layer()->SetIsFastRoundedCorner(true);
    glass_->layer()->SetBackgroundBlur(30);
    glass_->SetBackground(
        views::CreateSolidBackground(SkColorSetARGB(110, 24, 20, 44)));
    command_ = AddWeb(context, CommandBarPage(), true);
    glass_->SetVisible(false);
    command_->SetVisible(false);

    AddAccelerator(ui::Accelerator(ui::VKEY_K, ui::EF_CONTROL_DOWN));
    AddAccelerator(ui::Accelerator(ui::VKEY_ESCAPE, ui::EF_NONE));
  }

  void SetFallbackTint(bool opaque) {
    SetBackground(opaque ? views::CreateSolidBackground(
                               SkColorSetRGB(36, 30, 66))
                         : nullptr);
  }

  void ShowCommandBar(bool show) {
    glass_->SetVisible(show);
    command_->SetVisible(show);
    if (!show) {
      left_->GetWebContents()->Focus();
      return;
    }
    // The page surface has its own aura layer, so it is animated beside the glass layer.
    for (ui::Layer* layer :
         {glass_->layer(),
          command_->GetWebContents()->GetNativeView()->layer()}) {
      gfx::Transform from;
      from.Translate(0, -16);
      layer->SetOpacity(0);
      layer->SetTransform(from);
      views::AnimationBuilder()
          .Once()
          .SetDuration(base::Milliseconds(180))
          .SetOpacity(layer, 1)
          .SetTransform(layer, gfx::Transform());
    }
    command_->GetWebContents()->Focus();
  }

  bool AcceleratorPressed(const ui::Accelerator& accelerator) override {
    if (accelerator.key_code() == ui::VKEY_K) {
      ShowCommandBar(!glass_->GetVisible());
      return true;
    }
    if (!glass_->GetVisible()) {
      return false;
    }
    ShowCommandBar(false);
    return true;
  }

  void OnResize(int amount, bool done) override {
    if (drag_start_ < 0) {
      drag_start_ = split_;
    }
    const int space = width() - kSidebar - 2 * kGap;
    if (space > 0) {
      split_ = std::clamp(drag_start_ + static_cast<float>(amount) / space,
                          0.2f, 0.8f);
    }
    if (done) {
      drag_start_ = -1;
    }
    InvalidateLayout();
  }

  void Layout(PassKey) override {
    if (!sidebar_) {
      return;
    }
    const int body = std::max(0, height() - kTitleBar - kGap);
    // No web view may reach a window edge: its own child HWND takes the mouse there, and the edge stops resizing.
    sidebar_->SetBounds(kGap, kTitleBar, kSidebar - 2 * kGap, body);
    const int space = std::max(0, width() - kSidebar - 2 * kGap);
    const int first = static_cast<int>(space * split_);
    left_->SetBounds(kSidebar, kTitleBar, first, body);
    divider_->SetBounds(kSidebar + first, kTitleBar, kGap, body);
    right_->SetBounds(kSidebar + first + kGap, kTitleBar, space - first, body);
    int x = width() - 3 * kButton;
    for (views::View* button : {minimize_.get(), maximize_.get(), close_.get()}) {
      button->SetBounds(x, 0, kButton, kTitleBar);
      x += kButton;
    }
    // Straddles the sidebar and both pages: the blur has to sample across surfaces.
    const gfx::Rect bar((width() - 640) / 2, kTitleBar + 80, 640, 220);
    glass_->SetBoundsRect(bar);
    command_->SetBoundsRect(bar);
  }

 private:
  views::WebView* AddWeb(content::BrowserContext* context,
                         const GURL& url,
                         bool transparent) {
    auto* web = AddChildView(std::make_unique<views::WebView>(context));
    web->SetAcceleratorHandling(
        views::WebContentsAcceleratorHandling::kEnabled);
    if (transparent) {
      web->GetWebContents()->SetPageBaseBackgroundColor(SK_ColorTRANSPARENT);
      web->GetWebContents()->GetNativeView()->SetTransparent(true);
    }
    web->holder()->SetNativeViewCornerRadii(gfx::RoundedCornersF(kRadius));
    web->LoadInitialURL(url);
    return web;
  }

  views::View* AddButton(const std::u16string& text,
                         void (views::Widget::*action)()) {
    return AddChildView(std::make_unique<views::LabelButton>(
        base::BindRepeating(
            [](ShellView* view, void (views::Widget::*action)()) {
              views::Widget* widget = view->GetWidget();
              if (action == &views::Widget::Maximize && widget->IsMaximized()) {
                widget->Restore();
              } else {
                (widget->*action)();
              }
            },
            base::Unretained(this), action),
        text));
  }

  raw_ptr<views::WebView> sidebar_;
  raw_ptr<views::WebView> left_;
  raw_ptr<views::WebView> right_;
  raw_ptr<views::WebView> command_;
  raw_ptr<views::View> divider_;
  raw_ptr<views::View> glass_;
  raw_ptr<views::View> minimize_;
  raw_ptr<views::View> maximize_;
  raw_ptr<views::View> close_;
  float split_ = 0.5f;
  float drag_start_ = -1;
};

class ShellDelegate : public views::WidgetDelegate {
 public:
  ShellDelegate() {
    SetCanResize(true);
    SetCanMaximize(true);
    SetCanMinimize(true);
    SetTitle(u"Melon shell proof of concept");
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

void ShowShellWindow(content::BrowserContext* browser_context,
                     const ShellOptions& options,
                     base::OnceClosure on_closed) {
  auto* window = new ShellWindow;
  window->delegate = std::make_unique<ShellDelegate>();
  window->widget = std::make_unique<views::Widget>();
  window->on_closed = std::move(on_closed);

  // The contents go through the delegate: Widget::SetContentsView would replace the frame hierarchy of a window that
  // has one, leaving it dangling.
  ShellView* view =
      window->delegate->SetContentsView(std::make_unique<ShellView>());

  views::Widget::InitParams params(
      views::Widget::InitParams::CLIENT_OWNS_WIDGET);
  params.delegate = window->delegate.get();
  params.bounds = gfx::Rect(80, 60, 1200, 760);
  params.remove_standard_frame = true;
#if !BUILDFLAG(IS_WIN)
  // Windows must not get this: Views gives a translucent window no sizing frame and no maximize. Its desktop windows
  // already composite transparent contents over the DWM backdrop.
  params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
#endif
  window->widget->Init(std::move(params));
  window->widget->MakeCloseSynchronous(
      base::BindOnce(&ShellWindow::Close, base::Unretained(window)));

  view->Populate(browser_context, options);
  view->SetFallbackTint(
      !ApplyWindowMaterial(window->widget.get(), options.material));
  window->widget->Show();
  if (options.command_bar_open) {
    view->ShowCommandBar(true);
  }
}

}  // namespace melon
