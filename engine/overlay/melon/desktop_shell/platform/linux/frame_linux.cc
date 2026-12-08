// The Linux window frame: Chromium's own client-side decoration (FrameViewLinux: shadow, rounded corners, the tiled and
// maximized states the compositor reports) without its title bar and caption buttons, which the shell UI draws itself.
#include "melon/desktop_shell/platform/frame.h"

#include <algorithm>
#include <memory>
#include <utility>

#include "base/logging.h"
#include "build/build_config.h"
#include "ui/aura/window.h"
#include "ui/aura/window_tree_host.h"
#include "ui/aura/window_tree_host_platform.h"
#include "ui/base/hit_test.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/canvas.h"
#include "ui/platform_window/platform_window.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/window/client_view.h"
#include "ui/views/window/frame_view_layout_linux.h"
#include "ui/views/window/frame_view_linux.h"
#include "ui/views/window/frame_view_utils_linux.h"

namespace melon {
namespace {

// GNOME's own windows use 12 to 15; the guide and the browser look alike.
constexpr float kCornerRadius = 12;
// The part of the client edge that resizes, on a system that gives the window no border around the client area.
constexpr int kInnerResize = 5;
constexpr int kCornerGrip = 16;

class ShellLayout : public views::FrameViewLayoutLinux {
 public:
  // No title bar: the client area starts at the frame border.
  int GetTopAreaHeight() const override { return GetFrameBorderInsets().top(); }

  // The window is translucent (glass): none of it may be declared opaque to the compositor, or it would paint it as if it
  // were. A top area taller than the window leaves the opaque region empty.
  int GetTranslucentTopAreaHeight() const override { return 1 << 20; }

  gfx::Insets GetRestoredFrameBorderInsets() const override {
    // With no client shadow (X11 without decoration insets) the client area is the window.
    return supports_client_frame_shadow() ? FrameViewLayoutLinux::GetRestoredFrameBorderInsets() : gfx::Insets();
  }
  gfx::Insets GetInputInsets() const override { return supports_client_frame_shadow() ? FrameViewLayoutLinux::GetInputInsets() : gfx::Insets(); }

  gfx::RoundedCornersF GetCornerRadii() const override {
    const views::Widget* widget = view() ? view()->GetWidget() : nullptr;
    if (!widget || widget->IsMaximized() || widget->IsFullscreen() || tiled() || !views::Widget::IsWindowCompositingSupported()) {
      return gfx::RoundedCornersF();
    }
    return gfx::RoundedCornersF(kCornerRadius);
  }

 protected:
  void LayoutWindowControls() override {}
  void LayoutTitlebar() override {}
};

class Frame : public views::FrameViewLinux {
 public:
  Frame(views::Widget* widget, FrameHitTest hit_test, gfx::Size min_client_size, base::RepeatingCallback<void(bool)> tiled_changed)
      : views::FrameViewLinux(widget, new ShellLayout()),
        hit_test_(std::move(hit_test)),
        min_client_(min_client_size),
        tiled_changed_(std::move(tiled_changed)) {}

  gfx::Size GetMinimumSize() const override {
    return GetWindowBoundsForClientBounds(gfx::Rect(min_client_)).size();
  }

  int NonClientHitTest(const gfx::Point& point) override {
    if (!bounds().Contains(point)) {
      return HTNOWHERE;
    }
    views::Widget* widget = GetWidget();
    const bool can_resize =
        widget->widget_delegate()->CanResize() && !widget->IsMaximized() && !widget->IsFullscreen() && !IsTiled();
    const gfx::Rect client = GetBoundsForClientView();
    if (!client.Contains(point)) {
      // The shadow band is the grip; the input region keeps the rest of it from the mouse.
      return can_resize ? GetHTComponentForFrame(point, GetFrameBorderInsets(), kCornerGrip, kCornerGrip, true) : HTNOWHERE;
    }
    if (can_resize && GetFrameBorderInsets().IsEmpty()) {
      const int edge = GetHTComponentForFrame(point, gfx::Insets(kInnerResize), kCornerGrip, kCornerGrip, true);
      if (edge != HTNOWHERE && edge != HTCLIENT) {
        return edge;
      }
    }
    return hit_test_.Run(point - client.OffsetFromOrigin());
  }

  void Layout(PassKey) override {
    LayoutSuperclass<views::FrameViewLinux>(this);
    UpdateCorners();
  }

 protected:
  // No caption buttons, no title, no frame colour behind the client area (the shell UI paints that, translucent).
  void CreateCaptionButtons() override {}
  void PaintTitlebar(gfx::Canvas*) override {}
  void PaintMaximizedFrameBorder(gfx::Canvas*) override {}
  void PaintRestoredFrameBorder(gfx::Canvas* canvas) override {
    const bool shadow = ShouldDrawRestoredFrameShadow();
    views::PaintRestoredFrameBorderLinux(*canvas, *this, nullptr, GetRestoredClipRegion(), shadow, ShouldPaintAsActive(),
                                         GetFrameBorderInsets(),
                                         shadow ? GetShadowValues(ShouldPaintAsActive()) : gfx::ShadowValues(), IsTiled());
  }
  // The compositor tiled or untiled the window.
  void OnThemeOrButtonOrderChanged() override {
    views::FrameViewLinux::OnThemeOrButtonOrderChanged();
    UpdateCorners();
    if (IsTiled() != tiled_) {
      tiled_ = IsTiled();
      tiled_changed_.Run(tiled_);
    }
  }

 private:
  // The contents (the shell UI and its pages) are clipped to the window's rounded corners on the compositor, so the
  // pages' own layers round off with them.
  void UpdateCorners() {
    views::Widget* widget = GetWidget();
    // The client view holds the shell's contents and is exactly the client area (Widget::GetContentsView is the whole frame).
    views::View* contents = widget ? widget->client_view() : nullptr;
    if (!contents) {
      return;
    }
    const gfx::RoundedCornersF radii = GetCornerRadii();
    if (!contents->layer()) {
      if (radii.IsEmpty()) {
        return;
      }
      contents->SetPaintToLayer();
      contents->layer()->SetFillsBoundsOpaquely(false);
    }
    contents->layer()->SetRoundedCornerRadius(radii);
    // Not the fast path: that rounds only the layer's own quads, and the contents are native layers (the UI and the pages).
    contents->layer()->SetIsFastRoundedCorner(false);
  }

  FrameHitTest hit_test_;
  gfx::Size min_client_;
  base::RepeatingCallback<void(bool)> tiled_changed_;
  bool tiled_ = false;
};

}  // namespace

std::unique_ptr<views::FrameView> CreateClientDecoratedFrameView(views::Widget* widget,
                                                                 FrameHitTest hit_test,
                                                                 gfx::Size min_client_size,
                                                                 base::RepeatingCallback<void(bool tiled)> tiled_changed) {
  auto frame = std::make_unique<Frame>(widget, std::move(hit_test), min_client_size, std::move(tiled_changed));
  // As Chromium's own frame decides it: the compositor must take decoration insets (a shadow around the window geometry).
  bool can_decorate = false;
  if (aura::Window* window = widget->GetNativeWindow()) {
    if (auto* host = static_cast<aura::WindowTreeHostPlatform*>(window->GetHost())) {
      can_decorate = host->platform_window() && host->platform_window()->CanSetDecorationInsets();
    }
  }
  frame->SetSupportsClientFrameShadow(can_decorate && views::Widget::IsWindowCompositingSupported());
  frame->InitViews();
  return frame;
}

}  // namespace melon
