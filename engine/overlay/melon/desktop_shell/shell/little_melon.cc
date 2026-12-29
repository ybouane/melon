#include "melon/desktop_shell/shell/i18n.h"
#include "melon/desktop_shell/shell/little_melon.h"

#include "melon/desktop_shell/shell/clean_link.h"

#include <algorithm>
#include <memory>
#include <utility>
#include <vector>

#include "base/containers/adapters.h"
#include "base/functional/bind.h"
#include "base/logging.h"
#include "build/build_config.h"
#include "base/memory/ptr_util.h"
#include "base/json/json_writer.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "cc/paint/paint_flags.h"
#include "chrome/app/vector_icons/vector_icons.h"
#include "chrome/browser/printing/print_view_manager_common.h"
#include "chrome/browser/profiles/profile.h"
#include "components/find_in_page/find_tab_helper.h"
#include "components/find_in_page/find_types.h"
#include "components/zoom/page_zoom.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/reload_type.h"
#include "melon/desktop_shell/shell/devtools_dock.h"
#include "components/vector_icons/vector_icons.h"
#include "content/public/browser/host_zoom_map.h"
#include "content/public/browser/navigation_handle.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "content/public/browser/web_contents_observer.h"
#include "content/public/common/isolated_world_ids.h"
#include "third_party/blink/public/common/page/page_zoom.h"
#include "ui/aura/window.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "ui/base/cursor/cursor.h"
#include "ui/base/cursor/mojom/cursor_type.mojom-shared.h"
#include "ui/compositor/layer.h"
#include "ui/compositor/scoped_layer_animation_settings.h"
#include "ui/events/event.h"
#include "ui/events/event_handler.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/animation/tween.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rounded_corners_f.h"
#include "ui/gfx/geometry/transform.h"
#include "ui/gfx/image/image_skia.h"
#include "ui/gfx/paint_vector_icon.h"
#include "ui/gfx/shadow_value.h"
#include "ui/gfx/skia_paint_util.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/label.h"
#include "ui/views/controls/textfield/textfield.h"
#include "ui/views/controls/textfield/textfield_controller.h"
#include "ui/views/controls/throbber.h"
#include "ui/views/controls/webview/webview.h"
#include "ui/views/widget/widget.h"
#include "ui/views/window/client_view.h"
#include "ui/views/widget/widget_delegate.h"
#include "ui/views/widget/widget_observer.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/base/metadata/metadata_impl_macros.h"

namespace melon {

namespace {


// LittleArc.swift: the rail beside the card, the card's title bar, the frame's and the page's corners.
constexpr int kRailWidth = 54;
constexpr int kRailButton = 36;
constexpr int kToolbar = 30;
constexpr int kSurfaceRadius = 16;
constexpr int kCardRadius = 12;
constexpr SkAlpha kScrim = 0x57;  // 0.34
// QuickAsk.swift: the header, the corners, the edge that resizes it, its sizes and its spot from the bottom-right.
constexpr int kAskHeader = 34;
constexpr int kAskRadius = 14;
constexpr int kAskCardRadius = 10;
constexpr int kAskEdge = 6;
constexpr int kAskButton = 22;
// Room for the Quick Ask card's shadow inside its window.
constexpr int kAskPad = 14;
constexpr double kAskZoom = 0.85;

struct AskPlacement {
  gfx::Size size{380, 520};
  int right = 14;
  int bottom = 14;
};
AskPlacement& Placement() {
  static AskPlacement placement;
  return placement;
}
const gfx::Size kAskMin(300, 320);

// Theme.swift's colours for a light or a dark Space.
struct Palette {
  SkColor raised, border, text, muted, hover;
};
Palette ColorsFor(bool light) {
  return light ? Palette{SkColorSetRGB(0xFB, 0xFA, 0xF8), SkColorSetA(SK_ColorBLACK, 0x1F), SkColorSetRGB(0x1D, 0x1D, 0x21),
                         SkColorSetRGB(0x62, 0x62, 0x6A), SkColorSetA(SK_ColorBLACK, 0x12)}
               : Palette{SkColorSetRGB(0x23, 0x23, 0x27), SkColorSetA(SK_ColorWHITE, 0x1A), SkColorSetRGB(0xEC, 0xEC, 0xEF),
                         SkColorSetRGB(0x9B, 0x9B, 0xA3), SkColorSetA(SK_ColorWHITE, 0x12)};
}

gfx::FontList Font(int size, gfx::Font::Weight weight) {
  return gfx::FontList({"Segoe UI"}, gfx::Font::NORMAL, size, weight);
}

// The chats trimmed to fit the small card (QuickAsk.swift css): their own landmarks, so a change on the site leaves the
// page unstyled, never broken.
std::string AskStyle(const std::string& provider) {
  const std::string scrollbar =
      "::-webkit-scrollbar{width:6px;height:6px}::-webkit-scrollbar-thumb{background:rgba(127,127,127,.35);"
      "border-radius:3px}";
  if (provider == "ChatGPT") {
    return "#stage-slideover-sidebar,[data-testid=\"sidebar\"],nav[aria-label=\"Chat history\"]{display:none!important}"
           "#thread-bottom-container .text-token-text-secondary.text-xs,#thread-bottom-container > "
           "div:last-child:has(a[href*=\"help.openai.com\"]){display:none!important}" +
           scrollbar;
  }
  if (provider == "Claude") {
    return "nav[aria-label],[data-testid=\"sidebar\"]{display:none!important}" + scrollbar;
  }
  if (provider == "Perplexity") {
    return "[data-testid=\"sidebar\"],aside,footer{display:none!important}" + scrollbar;
  }
  return std::string();
}

std::u16string JSString(const std::string& text) {
  std::string json;
  base::JSONWriter::Write(base::Value(text), &json);
  return base::UTF8ToUTF16(json);
}

// A round button: the rail's 36 px glass circles, or Quick Ask's 22 px header buttons that only show a circle on hover.
class RoundButton : public views::Button {
  METADATA_HEADER(RoundButton, views::Button)

 public:
  RoundButton(PressedCallback callback,
              const gfx::VectorIcon& icon,
              const std::u16string& label,
              const Palette& colors,
              bool rail)
      : views::Button(std::move(callback)), icon_(&icon), colors_(colors), rail_(rail) {
    SetTooltipText(label);
    GetViewAccessibility().SetName(label);
    SetFocusBehavior(FocusBehavior::NEVER);
  }
  void SetIcon(const gfx::VectorIcon& icon) {
    icon_ = &icon;
    SchedulePaint();
  }
  gfx::Size CalculatePreferredSize(const views::SizeBounds&) const override {
    const int side = rail_ ? kRailButton : kAskButton;
    return gfx::Size(side, side);
  }
  void StateChanged(ButtonState) override { SchedulePaint(); }
  void PaintButtonContents(gfx::Canvas* canvas) override {
    const bool hover = GetState() == STATE_HOVERED || GetState() == STATE_PRESSED;
    const gfx::RectF bounds(GetLocalBounds());
    const float radius = std::min(bounds.width(), bounds.height()) / 2;
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    if (rail_) {
      // Theme.glassCircle without Liquid Glass: the raised colour, a hairline and a soft shadow.
      flags.setColor(colors_.raised);
      flags.setLooper(gfx::CreateShadowDrawLooper({gfx::ShadowValue(gfx::Vector2d(0, 2), 6, SkColorSetA(SK_ColorBLACK, 0x4D))}));
      canvas->DrawCircle(bounds.CenterPoint(), radius - 3, flags);
      flags.setLooper(nullptr);
      if (hover) {
        flags.setColor(colors_.hover);
        canvas->DrawCircle(bounds.CenterPoint(), radius - 3, flags);
      }
      flags.setStyle(cc::PaintFlags::kStroke_Style);
      flags.setStrokeWidth(1);
      flags.setColor(colors_.border);
      canvas->DrawCircle(bounds.CenterPoint(), radius - 3.5f, flags);
    } else if (hover) {
      flags.setColor(colors_.hover);
      canvas->DrawCircle(bounds.CenterPoint(), radius, flags);
    }
    const int size = rail_ ? 16 : 13;
    const gfx::ImageSkia image =
        gfx::CreateVectorIcon(*icon_, size, rail_ || hover ? colors_.text : colors_.muted);
    canvas->DrawImageInt(image, (width() - size) / 2, (height() - size) / 2);
  }

 private:
  raw_ptr<const gfx::VectorIcon> icon_;
  Palette colors_;
  bool rail_;
};

BEGIN_METADATA(RoundButton)
END_METADATA

class Peek;

// The window a peek lives in, owned here so the peek closes on Melon's terms (after its fade, or when replaced).
struct PeekWindow {
  std::unique_ptr<views::WidgetDelegate> delegate;
  std::unique_ptr<views::Widget> widget;
  raw_ptr<Peek> view = nullptr;
};
PeekWindow* g_open = nullptr;

void Destroy(PeekWindow* window) {
  if (g_open == window) {
    g_open = nullptr;
  }
  window->view = nullptr;
  // CloseNow, not just the widget's destructor: that one closes the window later, once its hiding animation has finished, and a
  // peek that was handed over (Expand, Ctrl+O) is mid-fade then, so the animation's end never came and the window stayed up,
  // see-through and over the browser, taking every click.
  if (window->widget) {
    window->widget->CloseNow();
  }
  window->widget.reset();
  delete window;
}

// The whole floating thing: for Little Melon a window over the parent's client area (the dim, the card, the rail); for
// Quick Ask a window just around its card.
class Peek : public views::View,
             public content::WebContentsObserver,
             public views::WidgetObserver,
             public views::TextfieldController {
  METADATA_HEADER(Peek, views::View)

 public:
  Peek(views::Widget* parent,
       content::WebContents* contents,
       const GURL& url,
       const PeekOptions& options,
       base::OnceCallback<void(PeekHandoff)> handoff,
       base::OnceClosure closed)
      : content::WebContentsObserver(contents),
        parent_(parent),
        contents_(contents),
        url_(url),
        options_(options),
        colors_(ColorsFor(options.light)),
        handoff_(std::move(handoff)),
        closed_(std::move(closed)) {
    // Laid out by hand, hit tests included: the same in every language (its text is still shaped right to left).
    SetMirrored(false);
    title_ = AddChildView(std::make_unique<views::Label>());
    title_->SetAutoColorReadabilityEnabled(false);
    title_->SetBackgroundColor(colors_.raised);
    title_->SetSubpixelRenderingEnabled(false);
    if (ask()) {
      title_->SetText(base::UTF8ToUTF16(options_.question));
      title_->SetFontList(Font(12, gfx::Font::Weight::MEDIUM));
      title_->SetEnabledColor(colors_.text);
      title_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
      title_->SetElideBehavior(gfx::ELIDE_TAIL);
      throbber_ = AddChildView(std::make_unique<views::Throbber>(12));
      throbber_->SetVisible(false);
      AddButton(vector_icons::kPictureInPictureAltIcon, Tr("Move to Little Melon"), PeekHandoff::kLittleMelon);
      AddButton(kSplitSceneIcon, Tr("Open in Split View"), PeekHandoff::kSplit);
      AddButton(kOpenInFullIcon, Tr("Expand to Tab"), PeekHandoff::kTab);
    } else {
      // A Melon tool's address isn't shown: its page names itself.
      title_->SetText(url.SchemeIs("melon") ? std::u16string() : base::UTF8ToUTF16(url.host()));
      title_->SetFontList(Font(12, gfx::Font::Weight::MEDIUM));
      title_->SetEnabledColor(colors_.muted);
      title_->SetHorizontalAlignment(gfx::ALIGN_CENTER);
      title_->SetElideBehavior(gfx::ELIDE_MIDDLE);
    }
    close_ = AddChildView(std::make_unique<RoundButton>(base::BindRepeating(&Peek::Dismiss, base::Unretained(this)),
                                                        vector_icons::kCloseIcon, Tr("Close (Esc)"), colors_, !ask()));
    if (!ask()) {
      AddButton(kOpenInFullIcon, Tr("Open as Tab"), PeekHandoff::kTab);
      if (options_.can_split) {
        AddButton(kSplitSceneIcon, Tr("Open in Split View"), PeekHandoff::kSplit);
      }
      copy_ = AddChildView(std::make_unique<RoundButton>(base::BindRepeating(&Peek::Copy, base::Unretained(this)),
                                                         vector_icons::kLinkIcon, Tr("Copy Link"), colors_, true));
      copy_->SetVisible(Copyable(url));
    }

    web_view_ = AddChildView(std::make_unique<views::WebView>(contents_->GetBrowserContext()));
    web_view_->SetWebContents(contents_);
    web_view_->holder()->SetNativeViewCornerRadii(gfx::RoundedCornersF(ask() ? kAskCardRadius : kCardRadius));

    if (ask()) {
      // The chat's sites rebuild their page as it loads: the compact styling is put back while it is open.
      style_timer_.Start(FROM_HERE, base::Seconds(1), base::BindRepeating(&Peek::Restyle, base::Unretained(this)));
    }
  }

  ~Peek() override {
    CloseDevTools();
    if (parent_) {
      parent_->RemoveObserver(this);
    }
    if (key_target_) {
      key_target_->RemovePreTargetHandler(&key_tap_);
    }
    if (web_view_) {
      web_view_->SetWebContents(nullptr);
    }
    // Not kept: the page is let go (it lives in a tab of the host Browser, which is the one to close it).
    if (closed_) {
      std::move(closed_).Run();
    }
  }

  void Open(PeekWindow* window) {
    window_ = window;
    window->view = this;
    window->delegate = std::make_unique<views::WidgetDelegate>();
    window->delegate->SetTitle(ask() ? Tr("Quick Ask") : std::u16string(u"Little Melon"));
    window->delegate->SetContentsView(base::WrapUnique(this));
    window->widget = std::make_unique<views::Widget>();
    views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                     views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
    params.delegate = window->delegate.get();
    params.parent = parent_->GetNativeWindow();
    params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
    params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
    params.activatable = views::Widget::InitParams::Activatable::kYes;
    params.name = ask() ? "MelonQuickAsk" : "MelonLittleMelon";
    params.bounds = WindowBounds();
    views::Widget* widget = window->widget.get();
    widget->Init(std::move(params));
    parent_->AddObserver(this);
    widget->AddObserver(this);
    opened_at_ = base::TimeTicks::Now();
    key_target_ = widget->GetNativeWindow();
    key_target_->AddPreTargetHandler(&key_tap_);
    g_open = window;
    if (gfx::Animation::ShouldRenderRichAnimation()) {
      // LittleArc.swift: fades in over 0.18 s while settling from 96.5 % over 0.22 s; QuickAsk.swift: fades in over
      // 0.16 s while rising 8 points over 0.2 s.
      ui::Layer* layer = widget->GetNativeWindow()->layer();
      layer->SetOpacity(0);
      layer->SetTransform(EntranceTransform());
      {
        ui::ScopedLayerAnimationSettings fade(layer->GetAnimator());
        fade.SetTransitionDuration(base::Milliseconds(ask() ? 160 : 180));
        fade.SetTweenType(gfx::Tween::EASE_OUT);
        layer->SetOpacity(1);
      }
      ui::ScopedLayerAnimationSettings settle(layer->GetAnimator());
      settle.SetTransitionDuration(base::Milliseconds(ask() ? 200 : 220));
      settle.SetTweenType(gfx::Tween::LINEAR_OUT_SLOW_IN);
      layer->SetTransform(gfx::Transform());
    }
    widget->Show();
    widget->Activate();
    web_view_->RequestFocus();
    contents_->Focus();
  }

  // Whether it shows a tool, which may be in the middle of long work (window.__melonBusy: an export, captions).
  bool MayBeWorking() const { return !ask() && url_.SchemeIs("melon"); }

  // Closing without having asked for it (a click outside, choosing the window behind, another peek taking the place): a
  // tool still working moves to a background tab instead (LittleArc.leave).
  void Leave() {
    if (dismissing_ || !handoff_ || !MayBeWorking()) {
      Dismiss();
      return;
    }
    contents_->GetPrimaryMainFrame()->ExecuteJavaScriptForTests(
        u"window.__melonBusy === true", base::BindOnce(&Peek::LeaveWhenKnown, weak_factory_.GetWeakPtr()),
        content::ISOLATED_WORLD_ID_GLOBAL);
  }
  void LeaveWhenKnown(base::Value busy) {
    if (busy.is_bool() && busy.GetBool()) {
      Handoff(PeekHandoff::kBackground);
    } else {
      Dismiss();
    }
  }

  // Closes it, fading out over 0.12 s.
  void Dismiss() {
    if (dismissing_ || !GetWidget()) {
      return;
    }
    dismissing_ = true;
    if (g_open == window_) {
      g_open = nullptr;
    }
    CloseDevTools();   // they're this window's: a kept page opens its own, docked
    style_timer_.Stop();
    const bool animate = gfx::Animation::ShouldRenderRichAnimation();
    if (animate) {
      ui::Layer* layer = GetWidget()->GetNativeWindow()->layer();
      ui::ScopedLayerAnimationSettings fade(layer->GetAnimator());
      fade.SetTransitionDuration(base::Milliseconds(120));
      fade.SetTweenType(gfx::Tween::EASE_IN);
      layer->SetOpacity(0);
    }
    DestroySoon(animate ? base::Milliseconds(130) : base::TimeDelta());
  }

  // Gives the live page away (no reload, nothing asked twice) and closes.
  void Handoff(PeekHandoff kind) {
    if (dismissing_ || !handoff_) {
      return;
    }
    if (ask()) {
      // Back to the site's own size and layout.
      if (content::RenderFrameHost* frame = contents_->GetPrimaryMainFrame()) {
        content::HostZoomMap::GetForWebContents(contents_)->ClearTemporaryZoomLevel(frame->GetGlobalId());
        frame->ExecuteJavaScriptForTests(u"document.getElementById('melon-quick-ask')?.remove();",
                                         base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
      }
    }
    if (find_ && find_->GetVisible()) {
      EndFind();
    }
    CloseDevTools();
    closed_.Reset();
    web_view_->SetWebContents(nullptr);
    Observe(nullptr);
    auto handoff = std::move(handoff_);
    Dismiss();
    std::move(handoff).Run(kind);
  }

  // views::View:
  void Layout(PassKey) override {
    if (ask()) {
      const gfx::Rect s = Surface();
      int right = s.right() - 6;
      const std::vector<RoundButton*> buttons = header_buttons();
      for (RoundButton* button : base::Reversed(buttons)) {
        right -= kAskButton;
        button->SetBounds(right, s.y() + (kAskHeader - kAskButton) / 2, kAskButton, kAskButton);
        right -= 8;
      }
      int left = s.x() + 12 + 14 + 8;  // the spark, then the question
      const int throbber = throbber_->GetVisible() ? 12 + 6 : 0;
      title_->SetBounds(left, s.y(), std::max(0, right - 6 - left - throbber), kAskHeader);
      if (find_) {
        find_->SetBounds(left, s.y() + 5, std::max(0, right - 6 - left), kAskHeader - 10);
      }
      throbber_->SetBounds(title_->bounds().right() + 6, s.y() + (kAskHeader - 12) / 2, 12, 12);
      web_view_->SetBounds(s.x() + 5, s.y() + kAskHeader, std::max(0, s.width() - 10),
                           std::max(0, s.height() - kAskHeader - 5));
      return;
    }
    const gfx::Rect s = Surface();
    title_->SetBounds(s.x() + 14, s.y(), std::max(0, s.width() - 28), kToolbar);
    if (find_) {
      find_->SetBounds(s.right() - 8 - kFindWidth, s.y() + 3, kFindWidth, kToolbar - 6);
      if (find_->GetVisible()) {
        title_->SetBounds(s.x() + 14, s.y(), std::max(0, s.width() - kFindWidth - 36), kToolbar);
      }
    }
    web_view_->SetBounds(s.x() + 4, s.y() + kToolbar, std::max(0, s.width() - 8), std::max(0, s.height() - kToolbar - 4));
    int y = s.y() + 2;
    for (views::View* child : children()) {
      if (child == title_ || child == web_view_ || child == find_ || !child->GetVisible()) {
        continue;
      }
      child->SetBounds(s.right() + (kRailWidth - kRailButton) / 2, y, kRailButton, kRailButton);
      y += kRailButton + 8;
    }
  }

  void OnPaint(gfx::Canvas* canvas) override {
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    if (!ask()) {
      // The dim over the window, inside its rounded corners.
      flags.setColor(SkColorSetA(SK_ColorBLACK, kScrim));
      const bool square = parent_ && (parent_->IsMaximized() || parent_->IsFullscreen());
      canvas->DrawRoundRect(GetLocalBounds(), square ? 0 : 8, flags);
    }
    const gfx::Rect s = Surface();
    const int radius = ask() ? kAskRadius : kSurfaceRadius;
    // LittleArc.swift: shadow 0.4 black, 26 radius, 10 down; QuickAsk.swift: 0.22, 14 radius, 4 down.
    flags.setColor(colors_.raised);
    flags.setLooper(gfx::CreateShadowDrawLooper(
        {ask() ? gfx::ShadowValue(gfx::Vector2d(0, 4), 14, SkColorSetA(SK_ColorBLACK, 0x38))
               : gfx::ShadowValue(gfx::Vector2d(0, 10), 26, SkColorSetA(SK_ColorBLACK, 0x66))}));
    canvas->DrawRoundRect(s, radius, flags);
    flags.setLooper(nullptr);
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setStrokeWidth(1);
    flags.setColor(colors_.border);
    gfx::RectF hairline(s);
    hairline.Inset(0.5f);
    canvas->DrawRoundRect(hairline, radius - 0.5f, flags);
    if (choosing_) {
      PaintChooser(canvas);
    }
    if (ask()) {
      const gfx::ImageSkia spark = gfx::CreateVectorIcon(kTaskSparkIcon, 14, colors_.muted);
      canvas->DrawImageInt(spark, s.x() + 12, s.y() + (kAskHeader - 14) / 2);
    }
  }

  // Little Melon: a click on the dim (outside the card and its buttons) closes it. Quick Ask: the header moves the card,
  // its edges resize it.
  bool OnMousePressed(const ui::MouseEvent& event) override {
    if (choosing_) {
      const int row = ChooserRowAt(event.location());
      if (row >= 0) {
        ChooserPick(row);
      } else if (!ChooserBox().Contains(event.location())) {
        EndChooser();
      }
      return true;
    }
    if (!ask()) {
      if (!Surface().Contains(event.location())) {
        Leave();
      }
      return true;
    }
    drag_edges_ = EdgesAt(event.location());
    moving_ = drag_edges_ == 0 && InHeader(event.location());
    if (GetWidget()) {
      drag_start_ = GetWidget()->GetWindowBoundsInScreen().origin() + event.location().OffsetFromOrigin();
      start_bounds_ = GetWidget()->GetWindowBoundsInScreen();
    }
    return moving_ || drag_edges_ != 0;
  }
  bool OnMouseDragged(const ui::MouseEvent& event) override {
    if (!GetWidget() || (!moving_ && drag_edges_ == 0)) {
      return false;
    }
    const gfx::Point now = GetWidget()->GetWindowBoundsInScreen().origin() + event.location().OffsetFromOrigin();
    const gfx::Vector2d delta = now - drag_start_;
    gfx::Rect bounds = start_bounds_;
    if (moving_) {
      bounds.Offset(delta);
    } else {
      const int min_w = kAskMin.width() + kAskPad * 2;
      const int min_h = kAskMin.height() + kAskPad * 2;
      if (drag_edges_ & kRight) {
        bounds.set_width(std::max(min_w, start_bounds_.width() + delta.x()));
      }
      if (drag_edges_ & kLeft) {
        bounds.set_width(std::max(min_w, start_bounds_.width() - delta.x()));
        bounds.set_x(start_bounds_.right() - bounds.width());
      }
      if (drag_edges_ & kBottom) {
        bounds.set_height(std::max(min_h, start_bounds_.height() + delta.y()));
      }
      if (drag_edges_ & kTop) {
        bounds.set_height(std::max(min_h, start_bounds_.height() - delta.y()));
        bounds.set_y(start_bounds_.bottom() - bounds.height());
      }
    }
    placing_ = true;
    GetWidget()->SetBounds(bounds);
    placing_ = false;
    return true;
  }
  void OnMouseMoved(const ui::MouseEvent& event) override {
    if (choosing_ && ChooserRowAt(event.location()) != chooser_row_ && ChooserRowAt(event.location()) >= 0) {
      chooser_row_ = ChooserRowAt(event.location());
      SchedulePaint();
    }
  }
  void OnMouseReleased(const ui::MouseEvent&) override {
    if (moving_ || drag_edges_ != 0) {
      Remember();
    }
    moving_ = false;
    drag_edges_ = 0;
  }
  ui::Cursor GetCursor(const ui::MouseEvent& event) override {
    if (!ask()) {
      return ui::Cursor();
    }
    switch (EdgesAt(event.location())) {
      case kLeft:
      case kRight:
        return ui::Cursor(ui::mojom::CursorType::kEastWestResize);
      case kTop:
      case kBottom:
        return ui::Cursor(ui::mojom::CursorType::kNorthSouthResize);
      case kLeft | kTop:
      case kRight | kBottom:
        return ui::Cursor(ui::mojom::CursorType::kNorthWestSouthEastResize);
      case kRight | kTop:
      case kLeft | kBottom:
        return ui::Cursor(ui::mojom::CursorType::kNorthEastSouthWestResize);
    }
    return ui::Cursor();
  }

  // ui::EventHandler: the peek's keys, taken before the page sees them (LittleArc.installKeys, PeekEscape).
  void TakeKey(ui::KeyEvent* event) {
    if (event->type() != ui::EventType::kKeyPressed) {
      return;
    }
    const int mods = event->flags() & (ui::EF_CONTROL_DOWN | ui::EF_SHIFT_DOWN | ui::EF_ALT_DOWN);
    if (find_ && find_->GetVisible() && find_->HasFocus() &&
        (event->key_code() == ui::VKEY_ESCAPE || event->key_code() == ui::VKEY_RETURN)) {
      if (event->key_code() == ui::VKEY_ESCAPE) {
        EndFind();
      } else {
        Find(!(mods & ui::EF_SHIFT_DOWN));
      }
      event->StopPropagation();
      return;
    }
    if (HandleKey(event->key_code(), mods)) {
      event->StopPropagation();
    }
  }

  // Ctrl+W closes, Ctrl+O keeps it as a tab, Ctrl+Shift+O asks which Space, Ctrl+Shift+C copies the link. Esc is the
  // page's first: it closes the peek only when the page lets it go (ShellView::OnUnhandledPageKey), so a page that uses
  // it (a menu, a dialog, full screen) keeps it (LittleArc.handleUnhandledPageKey).
  bool dismissing() const { return dismissing_; }

  // The action a peek key stands for, or none.
  enum class Key { kNone, kChooseSpace, kClose, kTab, kCopy };
  Key KeyFor(ui::KeyboardCode key, int mods) const {
    if (dismissing_ || ask()) {
      return Key::kNone;
    }
    if (key == ui::VKEY_O && mods == (ui::EF_CONTROL_DOWN | ui::EF_SHIFT_DOWN)) {
      return options_.choose_space ? Key::kChooseSpace : Key::kNone;
    }
    if (key == ui::VKEY_W && mods == ui::EF_CONTROL_DOWN) {
      return Key::kClose;
    }
    if (key == ui::VKEY_O && mods == ui::EF_CONTROL_DOWN) {
      return Key::kTab;
    }
    if (key == ui::VKEY_C && mods == (ui::EF_CONTROL_DOWN | ui::EF_SHIFT_DOWN) && copy_ && copy_->GetVisible()) {
      return Key::kCopy;
    }
    return Key::kNone;
  }

  bool HandleKey(ui::KeyboardCode key, int mods) {
    if (choosing_) {
      return ChooserKey(key, mods);
    }
    const Key action = KeyFor(key, mods);
    if (action == Key::kNone) {
      return false;
    }
    DoKey(action);
    return true;
  }

  void DoKey(Key action) {
    if (dismissing_ || ask()) {
      return;
    }
    switch (action) {
      case Key::kChooseSpace:
#if BUILDFLAG(IS_LINUX)
        if (!options_.spaces.empty() && options_.open_in_space) {
          StartChooser();
          break;
        }
#endif
        options_.choose_space.Run(url_);
        break;
      case Key::kClose:
        Dismiss();
        break;
      case Key::kTab:
        Handoff(PeekHandoff::kTab);
        break;
      case Key::kCopy:
        Copy();
        break;
      case Key::kNone:
        break;
    }
  }

  content::WebContents* page() const { return contents_; }
  bool ask() const { return !options_.provider.empty(); }

  // A Melon command (a shortcut id) typed at this peek: true when it was dealt with here (done, or nothing to do); false for
  // the window's own commands (new tab, switching tabs and Spaces, settings), which the UI runs. PeekCommands.swift.
  bool Command(const std::string& id) {
    content::NavigationController& history = contents_->GetController();
    const GURL url = contents_->GetLastCommittedURL();
    if (id == "reload") {
      history.Reload(content::ReloadType::NORMAL, /*check_for_repost=*/true);
    } else if (id == "forceReload") {
      history.Reload(content::ReloadType::BYPASSING_CACHE, /*check_for_repost=*/true);
    } else if (id == "stop") {
      contents_->Stop();
    } else if (id == "back" || id == "backAlt") {
      if (history.CanGoBack()) {
        history.GoBack();
      }
    } else if (id == "forward" || id == "forwardAlt") {
      if (history.CanGoForward()) {
        history.GoForward();
      }
    } else if (id == "zoomIn") {
      zoom::PageZoom::Zoom(contents_, content::PAGE_ZOOM_IN);
    } else if (id == "zoomOut") {
      zoom::PageZoom::Zoom(contents_, content::PAGE_ZOOM_OUT);
    } else if (id == "zoomReset") {
      zoom::PageZoom::Zoom(contents_, content::PAGE_ZOOM_RESET);
    } else if (id == "find") {
      StartFind();
    } else if (id == "findNext" || id == "findPrevious") {
      if (find_ && find_->GetVisible()) {
        Find(id == "findNext");
      } else {
        StartFind();
      }
    } else if (id == "copyURL") {
      if (Copyable(url)) {
        Copy();
      }
    } else if (id == "print") {
      printing::StartPrint(contents_, /*print_preview_disabled=*/false, /*has_selection=*/false);
    } else if (id == "devTools") {
      if (tools_) {
        CloseDevTools();
      } else {
        OpenDevTools();
      }
    } else if (id == "viewSource") {
      if (!url.SchemeIs("melon")) {
        // The source opens in a tab, so the peeked page is kept as one first (closing it would lose what's on it).
        base::WeakPtr<content::WebContents> page = contents_->GetWeakPtr();
        Handoff(PeekHandoff::kTab);
        if (page) {
          page->GetPrimaryMainFrame()->ViewSource();
        }
      }
    } else if (id == "save") {
      if (url.SchemeIs("melon")) {
        contents_->GetPrimaryMainFrame()->ExecuteJavaScriptForTests(
            u"window.__melonSave&&window.__melonSave();true", base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
      }
    } else if (id == "closeTab" || id == "closeWindow") {
      Dismiss();
    } else if (id != "pinTab" && id != "openLocation" && id != "readerMode" && id != "translatePage" &&
               id != "screenshot" && id != "home") {
      return false;  // those only mean something for a tab: swallowed above; the rest are the window's
    }
    return true;
  }

  // views::TextfieldController: find as you type.
  void ContentsChanged(views::Textfield*, const std::u16string&) override { Find(true); }

  // views::WidgetObserver (the parent window): the peek follows it, and goes when it goes.
  void OnWidgetBoundsChanged(views::Widget* widget, const gfx::Rect&) override {
    if (widget == parent_ && GetWidget()) {
      placing_ = true;
      GetWidget()->SetBounds(WindowBounds());
      placing_ = false;
      SchedulePaint();
    }
  }
  void OnWidgetActivationChanged(views::Widget* widget, bool active) override {
    if (widget != parent_) {
      return;
    }
    // Choosing the window behind (from the taskbar, Alt+Tab) closes Little Melon, as on the Mac. Not in the first moments:
    // on Wayland the compositor hands the parent its focus back as the peek maps, which is not a choice.
    if (active && !ask() && base::TimeTicks::Now() - opened_at_ > base::Milliseconds(800)) {
      LOG(ERROR) << "[Melon] Little Melon: the window behind was chosen";
      Leave();
    }
  }
  void OnWidgetDestroying(views::Widget* widget) override {
    if (widget != parent_) {
      widget->RemoveObserver(this);
      return;
    }
    if (widget == parent_) {
      parent_->RemoveObserver(this);
      parent_ = nullptr;
      dismissing_ = true;
      DestroySoon(base::TimeDelta());
    }
  }

  // content::WebContentsObserver:
  void DidFinishNavigation(content::NavigationHandle* navigation) override {
    if (!navigation->IsInPrimaryMainFrame() || !navigation->HasCommitted()) {
      return;
    }
    if (ask()) {
      // The chat reads at the size of the rest of the app; the zoom is this document's alone.
      content::HostZoomMap::GetForWebContents(contents_)->SetTemporaryZoomLevel(
          navigation->GetRenderFrameHost()->GetGlobalId(), blink::ZoomFactorToZoomLevel(kAskZoom));
      Restyle();
    }
    Refresh();
  }
  void TitleWasSet(content::NavigationEntry*) override { Refresh(); }
  void DidStartLoading() override { SetLoading(true); }
  void DidStopLoading() override {
    SetLoading(false);
    if (ask()) {
      Restyle();
      SubmitIfPrefilled();
    }
  }

 private:
  enum Edge { kLeft = 1, kRight = 2, kTop = 4, kBottom = 8 };

  // Find in page: a field in the card's title bar. Return and Shift+Return step through the matches, Esc ends it.
  static constexpr int kFindWidth = 220;
  void StartFind() {
    if (!find_) {
      find_ = AddChildView(std::make_unique<views::Textfield>());
      find_->set_controller(this);
      find_->SetPlaceholderText(Tr("Find on page"));
      find_->GetViewAccessibility().SetName(Tr("Find on page"));
    }
    find_->SetVisible(true);
    InvalidateLayout();
    find_->RequestFocus();
    find_->SelectAll(false);
  }
  void Find(bool forward) {
    auto* helper = find_in_page::FindTabHelper::FromWebContents(contents_);
    if (!helper || !find_) {
      return;
    }
    const std::u16string text(find_->GetText());
    if (text.empty()) {
      helper->StopFinding(find_in_page::SelectionAction::kClear);
    } else {
      helper->StartFinding(text, forward, /*case_sensitive=*/false, /*find_match=*/true);
    }
  }
  void EndFind() {
    if (auto* helper = find_in_page::FindTabHelper::FromWebContents(contents_)) {
      helper->StopFinding(find_in_page::SelectionAction::kClear);
    }
    find_->SetVisible(false);
    InvalidateLayout();
    web_view_->RequestFocus();
    contents_->Focus();
  }

  // Developer tools of the peeked page: a window of their own (there's no room to dock them in the card).
  void OpenDevTools() {
    Profile* profile = Profile::FromBrowserContext(contents_->GetBrowserContext());
    tools_delegate_ = std::make_unique<views::WidgetDelegate>();
    tools_delegate_->SetTitle(Tr("Developer Tools"));
    tools_delegate_->SetCanResize(true);
    tools_delegate_->SetCanMaximize(true);
    tools_delegate_->SetCanMinimize(true);
    tools_delegate_->RegisterWindowClosingCallback(base::BindOnce(&Peek::DevToolsClosedSoon, weak_factory_.GetWeakPtr()));
    views::WebView* view = tools_delegate_->SetContentsView(std::make_unique<views::WebView>(profile));
    dock_ = DevToolsDock::Create(contents_, view, base::BindRepeating(&Peek::CloseDevTools, weak_factory_.GetWeakPtr()),
                                 /*standalone=*/true);
    if (!dock_) {
      tools_delegate_.reset();
      return;
    }
    tools_ = std::make_unique<views::Widget>();
    views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET, views::Widget::InitParams::TYPE_WINDOW);
    params.delegate = tools_delegate_.get();
    // Over the peek, which is over the browser window.
    params.parent = GetWidget()->GetNativeWindow();
    params.bounds = gfx::Rect(0, 0, 900, 640);
    params.name = "MelonDevTools";
    tools_->Init(std::move(params));
    tools_->CenterWindow(gfx::Size(900, 640));
    tools_->Show();
  }
  // The window's own close button: it is still in the call, so the teardown waits.
  void DevToolsClosedSoon() {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&Peek::CloseDevTools, weak_factory_.GetWeakPtr()));
  }
  void CloseDevTools() {
    dock_.reset();  // the front-end leaves its view first,
    if (tools_) {
      std::unique_ptr<views::Widget> window = std::move(tools_);
      window->CloseNow();  // then its window goes.
    }
    tools_delegate_.reset();
  }

  // Ctrl+Shift+O on Linux: "Open in Space" as a list in the card itself (the page steps aside while it shows). Up/Down and
  // Return, the digits 1-9 and a click choose; Esc or a click beside the list goes back to the page.
  static constexpr int kChooserRow = 34;
  static constexpr int kChooserWidth = 280;
  size_t ChooserCount() const {
    const int fit = std::max(1, (Surface().height() - 120) / kChooserRow);
    return std::min(options_.spaces.size(), static_cast<size_t>(fit));
  }
  gfx::Rect ChooserBox() const {
    const gfx::Rect s = Surface();
    const int h = kChooserRow * (static_cast<int>(ChooserCount()) + 1) + 16;
    return gfx::Rect(s.x() + (s.width() - kChooserWidth) / 2, s.y() + std::max(kToolbar + 10, (s.height() - h) / 3), kChooserWidth, h);
  }
  gfx::Rect ChooserRowRect(int row) const {
    const gfx::Rect box = ChooserBox();
    return gfx::Rect(box.x() + 8, box.y() + 8 + kChooserRow * (row + 1), box.width() - 16, kChooserRow);
  }
  int ChooserRowAt(const gfx::Point& at) const {
    for (int i = 0; i < static_cast<int>(ChooserCount()); ++i) {
      if (ChooserRowRect(i).Contains(at)) {
        return i;
      }
    }
    return -1;
  }
  void StartChooser() {
    choosing_ = true;
    chooser_row_ = 0;
    web_view_->SetVisible(false);
    RequestFocus();
    SchedulePaint();
  }
  void EndChooser() {
    choosing_ = false;
    web_view_->SetVisible(true);
    web_view_->RequestFocus();
    contents_->Focus();
    SchedulePaint();
  }
  void ChooserPick(int row) {
    if (row < 0 || static_cast<size_t>(row) >= options_.spaces.size() || !options_.open_in_space) {
      return;
    }
    const auto run = options_.open_in_space;
    const std::string space = options_.spaces[row].first;
    const GURL url = url_;
    Dismiss();
    run.Run(space, url);
  }
  bool ChooserKey(ui::KeyboardCode key, int mods) {
    if (dismissing_) {
      return false;
    }
    const int count = static_cast<int>(ChooserCount());
    if (key == ui::VKEY_ESCAPE) {
      EndChooser();
    } else if (key == ui::VKEY_DOWN) {
      chooser_row_ = (chooser_row_ + 1) % count;
      SchedulePaint();
    } else if (key == ui::VKEY_UP) {
      chooser_row_ = (chooser_row_ + count - 1) % count;
      SchedulePaint();
    } else if (key == ui::VKEY_RETURN) {
      ChooserPick(chooser_row_);
    } else if (key >= ui::VKEY_1 && key <= ui::VKEY_9 && mods == 0) {
      if (key - ui::VKEY_1 < count) {
        ChooserPick(key - ui::VKEY_1);
      }
    } else if (key == ui::VKEY_O && mods == (ui::EF_CONTROL_DOWN | ui::EF_SHIFT_DOWN)) {
      EndChooser();
    } else if (key == ui::VKEY_W && mods == ui::EF_CONTROL_DOWN) {
      Dismiss();
    }
    return true;  // while it shows, the page gets no keys
  }
  void PaintChooser(gfx::Canvas* canvas) {
    const gfx::Rect box = ChooserBox();
    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(colors_.hover);
    canvas->DrawRoundRect(box, 12, flags);
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setColor(colors_.border);
    canvas->DrawRoundRect(gfx::RectF(box), 12, flags);
    const gfx::Rect head(box.x() + 16, box.y() + 8, box.width() - 32, kChooserRow);
    canvas->DrawStringRectWithFlags(Tr("Open in Space"), Font(12, gfx::Font::Weight::SEMIBOLD), colors_.muted, head,
                                    gfx::Canvas::TEXT_ALIGN_LEFT | gfx::Canvas::NO_SUBPIXEL_RENDERING);
    for (int i = 0; i < static_cast<int>(ChooserCount()); ++i) {
      const gfx::Rect row = ChooserRowRect(i);
      if (i == chooser_row_) {
        cc::PaintFlags fill;
        fill.setAntiAlias(true);
        fill.setColor(SkColorSetA(colors_.text, 0x26));
        canvas->DrawRoundRect(row, 8, fill);
      }
      gfx::Rect label = row;
      label.Inset(gfx::Insets::TLBR(0, 10, 0, 34));
      canvas->DrawStringRectWithFlags(base::UTF8ToUTF16(options_.spaces[i].second), Font(13, gfx::Font::Weight::NORMAL),
                                      colors_.text, label, gfx::Canvas::TEXT_ALIGN_LEFT | gfx::Canvas::NO_SUBPIXEL_RENDERING);
      if (i < 9) {
        gfx::Rect num = row;
        num.Inset(gfx::Insets::TLBR(0, 0, 0, 10));
        canvas->DrawStringRectWithFlags(base::NumberToString16(i + 1), Font(12, gfx::Font::Weight::NORMAL), colors_.muted, num,
                                        gfx::Canvas::TEXT_ALIGN_RIGHT | gfx::Canvas::NO_SUBPIXEL_RENDERING);
      }
    }
  }
  bool choosing_ = false;
  int chooser_row_ = 0;

  // The window goes (and this view with it) once the current call has returned.
  void DestroySoon(base::TimeDelta delay) {
    if (destroy_posted_ || !window_) {
      return;
    }
    destroy_posted_ = true;
    if (key_target_) {
      key_target_->RemovePreTargetHandler(&key_tap_);
      key_target_ = nullptr;
    }
    base::SequencedTaskRunner::GetCurrentDefault()->PostDelayedTask(FROM_HERE, base::BindOnce(&Destroy, window_.get()),
                                                                    delay);
  }

  static bool Copyable(const GURL& url) { return url.SchemeIsHTTPOrHTTPS(); }

  void AddButton(const gfx::VectorIcon& icon, const std::u16string& label, PeekHandoff kind) {
    AddChildView(std::make_unique<RoundButton>(
        base::BindRepeating(&Peek::Handoff, base::Unretained(this), kind), icon, label, colors_, !ask()));
  }

  std::vector<RoundButton*> header_buttons() {
    std::vector<RoundButton*> buttons;
    for (views::View* child : children()) {
      if (child != title_ && child != web_view_ && child != throbber_ && child != find_ && child->GetVisible()) {
        buttons.push_back(static_cast<RoundButton*>(child));
      }
    }
    return buttons;  // Little Melon · Split · Expand · Close

  }

  gfx::Transform EntranceTransform() const {
    gfx::Transform transform;
    if (ask()) {
      transform.Translate(0, 8);
      return transform;
    }
    const gfx::Rect s = Surface();
    const gfx::PointF center(s.CenterPoint());
    transform.Translate(center.x(), center.y());
    transform.Scale(0.965, 0.965);
    transform.Translate(-center.x(), -center.y());
    return transform;
  }

  // The card, in this view's coordinates.
  gfx::Rect Surface() const {
    const gfx::Rect all = GetLocalBounds();
    if (ask()) {
      gfx::Rect s = all;
      s.Inset(kAskPad);
      return s;
    }
    // LittleArc.frame(over:): centered with an even margin all round, the rail in the margin to its right.
    const int margin = std::max(40, static_cast<int>(all.height() * 0.05 + 0.5));
    const int w = std::max(320, std::min(static_cast<int>(all.width() * 0.8 + 0.5), all.width() - (kRailWidth + 14) * 2));
    const int h = std::max(240, all.height() - margin * 2);
    return gfx::Rect((all.width() - w) / 2, (all.height() - h) / 2, w, h);
  }

  // The window's own area, without the client-side frame's shadow band (Linux): on Wayland the compositor aligns the peek's
  // top-left with the parent's visible window, so a peek as large as the frame with its shadow would overhang it.
  gfx::Rect ParentArea() const {
    views::View* client = parent_->client_view();
    return client ? client->GetBoundsInScreen() : parent_->GetClientAreaBoundsInScreen();
  }

  gfx::Rect WindowBounds() const {
    const gfx::Rect area = ParentArea();
    if (!ask()) {
      return area;
    }
    // QuickAsk.frame(over:): the remembered size and distance from the window's bottom-right, kept inside it.
    const AskPlacement& p = Placement();
    const int w = std::min(std::max(kAskMin.width(), p.size.width()), std::max(kAskMin.width(), area.width() - 16));
    const int h = std::min(std::max(kAskMin.height(), p.size.height()), std::max(kAskMin.height(), area.height() - 60));
    const int right = std::clamp(p.right, 0, std::max(0, area.width() - w));
    const int bottom = std::clamp(p.bottom, 0, std::max(0, area.height() - h));
    gfx::Rect card(area.right() - right - w, area.bottom() - bottom - h, w, h);
    card.Outset(kAskPad);
    return card;
  }

  // Where the person put Quick Ask, from the window's bottom-right so it follows the window.
  void Remember() {
    if (placing_ || !GetWidget() || !parent_) {
      return;
    }
    gfx::Rect card = GetWidget()->GetWindowBoundsInScreen();
    card.Inset(kAskPad);
    const gfx::Rect area = ParentArea();
    Placement() = {card.size(), area.right() - card.right(), area.bottom() - card.bottom()};
  }

  int EdgesAt(const gfx::Point& p) const {
    const gfx::Rect s = Surface();
    if (!ask() || !s.Contains(p)) {
      return 0;
    }
    int edges = 0;
    if (p.x() < s.x() + kAskEdge) {
      edges |= kLeft;
    } else if (p.x() >= s.right() - kAskEdge) {
      edges |= kRight;
    }
    if (p.y() < s.y() + kAskEdge) {
      edges |= kTop;
    } else if (p.y() >= s.bottom() - kAskEdge) {
      edges |= kBottom;
    }
    return edges;
  }
  bool InHeader(const gfx::Point& p) const {
    const gfx::Rect s = Surface();
    return s.Contains(p) && p.y() < s.y() + kAskHeader;
  }

  void Refresh() {
    url_ = contents_->GetVisibleURL();
    if (ask()) {
      return;
    }
    const std::u16string title = contents_->GetTitle();
    title_->SetText(!title.empty() ? title
                    : url_.SchemeIs("melon") ? std::u16string()
                                             : base::UTF8ToUTF16(url_.spec()));
    if (copy_ && copy_->GetVisible() != Copyable(url_)) {
      copy_->SetVisible(Copyable(url_));
      InvalidateLayout();
    }
  }

  void SetLoading(bool loading) {
    if (!throbber_) {
      return;
    }
    throbber_->SetVisible(loading);
    if (loading) {
      throbber_->Start();
    } else {
      throbber_->Stop();
    }
    InvalidateLayout();
  }

  void Copy() {
    ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste).WriteText(base::UTF8ToUTF16(CleanLink(url_.spec())));
    if (!copy_) {
      return;  // Quick Ask has no button to confirm on
    }
    copy_->SetIcon(kCheckIcon);
    copied_timer_.Start(FROM_HERE, base::Milliseconds(1200),
                        base::BindOnce([](RoundButton* button) { button->SetIcon(vector_icons::kLinkIcon); },
                                       base::Unretained(copy_.get())));
  }

  void Restyle() {
    const std::string css = AskStyle(options_.provider);
    content::RenderFrameHost* frame = contents_ ? contents_->GetPrimaryMainFrame() : nullptr;
    if (css.empty() || !frame) {
      return;
    }
    frame->ExecuteJavaScriptForTests(
        u"(()=>{let s=document.getElementById('melon-quick-ask');if(!s){s=document.createElement('style');"
        u"s.id='melon-quick-ask';(document.head||document.documentElement).appendChild(s)}if(s.textContent!==" +
            JSString(css) + u")s.textContent=" + JSString(css) + u";return {ok:true}})()",
        base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
  }

  // Claude and ChatGPT only prefill the composer from ?q=: once the question shows there on a new chat, press Send
  // (QuickAsk.submitIfPrefilled). Once per document, gives up after 15 s, never sends anything but the question.
  void SubmitIfPrefilled() {
    content::RenderFrameHost* frame = contents_ ? contents_->GetPrimaryMainFrame() : nullptr;
    if (!frame || options_.question.empty()) {
      return;
    }
    frame->ExecuteJavaScriptForTests(
        u"(()=>{if(window.__melonQuickAsk)return {ok:true};window.__melonQuickAsk=1;const q=" +
            JSString(options_.question) +
            u".trim();const t0=Date.now();"
            u"const tick=()=>{if(Date.now()-t0>15000)return;const p=location.pathname;if(!(p==='/'||p.startsWith('/new')))"
            u"return;const ed=document.querySelector('#prompt-textarea,div.ProseMirror[contenteditable=\"true\"],"
            u"[contenteditable=\"true\"][role=\"textbox\"],div[contenteditable=\"true\"],textarea');"
            u"if(!ed){setTimeout(tick,300);return}const txt=((ed.value!==undefined?ed.value:ed.innerText)||'').trim();"
            u"if(!txt){setTimeout(tick,300);return}if(!txt.includes(q.slice(0,40)))return;"
            u"const b=document.querySelector('#composer-submit-button,button[data-testid=\"send-button\"],"
            u"button[aria-label=\"Send message\"],button[aria-label=\"Send prompt\"],button[aria-label*=\"Send\" i]');"
            u"if(b&&!b.disabled&&b.getAttribute('aria-disabled')!=='true'){b.click();return}setTimeout(tick,300)};"
            u"setTimeout(tick,500);return {ok:true}})()",
        base::NullCallback(), content::ISOLATED_WORLD_ID_GLOBAL);
  }

  raw_ptr<PeekWindow> window_ = nullptr;
  // Takes the keys before the page does. A separate handler: the view is itself an event handler, and registered as the window's
  // pre-target handler it would see every mouse press before its buttons did (and read a press on a button as one on the dim).
  class KeyTap : public ui::EventHandler {
   public:
    explicit KeyTap(Peek* peek) : peek_(peek) {}
    void OnKeyEvent(ui::KeyEvent* event) override { peek_->TakeKey(event); }

   private:
    raw_ptr<Peek> peek_;
  };
  KeyTap key_tap_{this};
  raw_ptr<aura::Window> key_target_ = nullptr;
  bool destroy_posted_ = false;
  raw_ptr<views::Widget> parent_;
  raw_ptr<content::WebContents> contents_;
  GURL url_;
  PeekOptions options_;
  Palette colors_;
  base::OnceCallback<void(PeekHandoff)> handoff_;
  base::OnceClosure closed_;
  raw_ptr<views::Label> title_ = nullptr;
  raw_ptr<views::Throbber> throbber_ = nullptr;
  raw_ptr<RoundButton> close_ = nullptr;
  raw_ptr<RoundButton> copy_ = nullptr;
  raw_ptr<views::WebView> web_view_ = nullptr;
  raw_ptr<views::Textfield> find_ = nullptr;
  std::unique_ptr<views::WidgetDelegate> tools_delegate_;
  std::unique_ptr<views::Widget> tools_;
  std::unique_ptr<DevToolsDock> dock_;
  base::RepeatingTimer style_timer_;
  base::OneShotTimer copied_timer_;
  bool dismissing_ = false;
  base::TimeTicks opened_at_;
  bool moving_ = false;
  bool placing_ = false;
  int drag_edges_ = 0;
  gfx::Point drag_start_;
  gfx::Rect start_bounds_;
  base::WeakPtrFactory<Peek> weak_factory_{this};
};

BEGIN_METADATA(Peek)
END_METADATA

}  // namespace

void ShowLittleMelon(views::Widget* parent,
                     content::WebContents* contents,
                     const GURL& url,
                     const PeekOptions& options,
                     base::OnceCallback<void(PeekHandoff)> handoff,
                     base::OnceClosure closed) {
  if (g_open && g_open->view && g_open->view->MayBeWorking() && !g_open->view->dismissing()) {
    g_open->view->Leave();
    g_open = nullptr;
  } else if (g_open) {
    Destroy(g_open);
  }
  if (!parent || !contents) {
    if (closed) {
      std::move(closed).Run();
    }
    return;
  }
  auto* peek = new Peek(parent, contents, url, options, std::move(handoff), std::move(closed));
  peek->Open(new PeekWindow());
}

bool HandleLittleMelonKey(int key, int modifiers) {
  return g_open && g_open->view && g_open->view->HandleKey(static_cast<ui::KeyboardCode>(key), modifiers);
}

views::Widget* LittleMelonWidget() {
  return g_open && g_open->widget && g_open->view && !g_open->view->dismissing() ? g_open->widget.get() : nullptr;
}

bool LittleMelonCommand(content::WebContents* source, const std::string& command) {
  Peek* peek = g_open ? g_open->view.get() : nullptr;
  if (!peek || peek->dismissing() || (source ? source != peek->page() : peek->ask())) {
    return false;
  }
  return peek->Command(command);
}

bool CloseLittleMelon() {
  if (!g_open || !g_open->view) {
    return false;
  }
  g_open->view->Dismiss();
  return true;
}

}  // namespace melon
