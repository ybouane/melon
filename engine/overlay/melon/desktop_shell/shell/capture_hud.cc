#include "melon/desktop_shell/shell/capture_hud.h"
#include "melon/desktop_shell/shell/i18n.h"

#include <cmath>
#include <numbers>
#include <utility>

#include "base/environment.h"
#include "base/functional/bind.h"
#include "base/strings/stringprintf.h"
#include "base/strings/utf_string_conversions.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "build/build_config.h"
#include "cc/paint/paint_flags.h"
#include "ui/base/ui_base_types.h"
#include "ui/display/screen.h"
#include "ui/events/event.h"
#include "ui/gfx/animation/animation.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/text_utils.h"
#include "ui/views/view.h"
#include "ui/views/widget/widget.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include "ui/views/win/hwnd_util.h"
#ifndef WDA_EXCLUDEFROMCAPTURE
#define WDA_EXCLUDEFROMCAPTURE 0x00000011
#endif
#endif

namespace melon {

namespace {

// RecordingHUD.swift: the panel is 188 × 44 at the top centre of the screen, 16 below the top of its usable area; the
// pill inside is as wide as what it shows.
constexpr int kWidth = 188;
constexpr int kHeight = 44;
constexpr int kTop = 16;
constexpr int kPadH = 12;
constexpr int kPadV = 8;
constexpr int kSpacing = 10;
constexpr int kDot = 11;
constexpr int kStopPadH = 10;
constexpr int kStopPadV = 5;
constexpr int kSquare = 9;
constexpr int kStopSpacing = 5;
// macOS systemRed (dark appearance).
constexpr SkColor kRed = SkColorSetRGB(0xFF, 0x45, 0x3A);

class HudView : public views::View {
 public:
  explicit HudView(base::RepeatingClosure stop)
      : stop_(std::move(stop)),
        start_(base::TimeTicks::Now()),
        time_font_({"Cascadia Mono", "Consolas"}, gfx::Font::NORMAL, 13, gfx::Font::Weight::SEMIBOLD),
        stop_font_({"Segoe UI"}, gfx::Font::NORMAL, 12, gfx::Font::Weight::MEDIUM) {
    // The dot pulses (0.8 s each way) and the time moves on; nothing else redraws.
    timer_.Start(FROM_HERE, base::Milliseconds(50),
                 base::BindRepeating(&HudView::SchedulePaint, base::Unretained(this)));
  }

  void OnPaint(gfx::Canvas* canvas) override {
    const std::u16string time = Elapsed();
    const int time_w = gfx::GetStringWidth(time, time_font_);
    const std::u16string label = Tr("Stop");
    const int label_w = gfx::GetStringWidth(label, stop_font_);
    const int text_h = stop_font_.GetHeight();
    const int stop_w = kStopPadH + kSquare + kStopSpacing + label_w + kStopPadH;
    const int stop_h = text_h + 2 * kStopPadV;
    const int pill_w = kPadH + kDot + kSpacing + time_w + kSpacing + stop_w + kPadH;
    const int pill_h = stop_h + 2 * kPadV;
    const gfx::Rect pill((width() - pill_w) / 2, (height() - pill_h) / 2, pill_w, pill_h);

    cc::PaintFlags flags;
    flags.setAntiAlias(true);
    flags.setColor(SkColorSetA(SK_ColorBLACK, 0.85 * 255));
    canvas->DrawRoundRect(gfx::RectF(pill), pill_h / 2.f, flags);
    cc::PaintFlags edge;
    edge.setAntiAlias(true);
    edge.setStyle(cc::PaintFlags::kStroke_Style);
    edge.setStrokeWidth(1);
    edge.setColor(SkColorSetA(SK_ColorWHITE, 0.12 * 255));
    gfx::RectF outline(pill);
    outline.Inset(0.5f);
    canvas->DrawRoundRect(outline, outline.height() / 2, edge);

    int x = pill.x() + kPadH;
    const int mid = pill.CenterPoint().y();
    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(SkColorSetA(kRed, Pulse() * 255));
    canvas->DrawCircle(gfx::PointF(x + kDot / 2.f, mid), kDot / 2.f, dot);
    x += kDot + kSpacing;
    canvas->DrawStringRect(time, time_font_, SK_ColorWHITE,
                           gfx::Rect(x, mid - time_font_.GetHeight() / 2, time_w + 1, time_font_.GetHeight()));
    x += time_w + kSpacing;

    stop_rect_ = gfx::Rect(x, mid - stop_h / 2, stop_w, stop_h);
    cc::PaintFlags button;
    button.setAntiAlias(true);
    button.setColor(SkColorSetA(SK_ColorWHITE, (hover_ ? 0.26 : 0.18) * 255));
    canvas->DrawRoundRect(gfx::RectF(stop_rect_), stop_h / 2.f, button);
    cc::PaintFlags square;
    square.setAntiAlias(true);
    square.setColor(SK_ColorWHITE);
    canvas->DrawRoundRect(
        gfx::RectF(stop_rect_.x() + kStopPadH, mid - kSquare / 2.f, kSquare, kSquare), 2, square);
    canvas->DrawStringRect(label, stop_font_, SK_ColorWHITE,
                           gfx::Rect(stop_rect_.x() + kStopPadH + kSquare + kStopSpacing, mid - text_h / 2,
                                     label_w + 1, text_h));
  }

  bool OnMousePressed(const ui::MouseEvent& event) override {
    return event.IsOnlyLeftMouseButton() && stop_rect_.Contains(event.location());
  }
  void OnMouseReleased(const ui::MouseEvent& event) override {
    if (stop_rect_.Contains(event.location())) {
      stop_.Run();
    }
  }
  void OnMouseMoved(const ui::MouseEvent& event) override { SetHover(stop_rect_.Contains(event.location())); }
  void OnMouseExited(const ui::MouseEvent&) override { SetHover(false); }

 private:
  void SetHover(bool on) {
    if (hover_ != on) {
      hover_ = on;
      SchedulePaint();
    }
  }
  std::u16string Elapsed() const {
    const int s = static_cast<int>((base::TimeTicks::Now() - start_).InSeconds());
    return base::UTF8ToUTF16(base::StringPrintf("%d:%02d", s / 60, s % 60));
  }
  // The dot's opacity: 1 → 0.35 and back, 0.8 s each way, eased in and out (RecordingHUD.swift PulsingDot).
  double Pulse() const {
    if (gfx::Animation::PrefersReducedMotion()) {
      return 1;
    }
    const double t = std::fmod((base::TimeTicks::Now() - start_).InSecondsF(), 1.6) / 0.8;
    const double p = t > 1 ? 2 - t : t;
    return 1 - 0.65 * (1 - std::cos(p * std::numbers::pi)) / 2;
  }

  base::RepeatingClosure stop_;
  base::TimeTicks start_;
  gfx::FontList time_font_;
  gfx::FontList stop_font_;
  gfx::Rect stop_rect_;
  bool hover_ = false;
  base::RepeatingTimer timer_;
};

class NoticeView : public views::View {
 public:
  explicit NoticeView(std::u16string text) : text_(std::move(text)) {}

  void OnPaint(gfx::Canvas* canvas) override {
    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setColor(SkColorSetA(SK_ColorBLACK, 0.82 * 255));
    canvas->DrawRoundRect(gfx::RectF(GetLocalBounds()), height() / 2.f, fill);
    canvas->DrawStringRectWithFlags(text_, gfx::FontList(), SK_ColorWHITE, GetLocalBounds(),
                                    gfx::Canvas::TEXT_ALIGN_CENTER);
  }

 private:
  const std::u16string text_;
};

}  // namespace

CaptureHud::CaptureHud(gfx::NativeWindow over, base::RepeatingClosure stop) {
  const gfx::Rect work = display::Screen::Get()->GetDisplayNearestWindow(over).work_area();
  widget_ = std::make_unique<views::Widget>();
  views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                   views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
  params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
  params.z_order = ui::ZOrderLevel::kFloatingUIElement;
  params.activatable = views::Widget::InitParams::Activatable::kNo;
  params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
  params.name = "MelonRecordingHUD";
  params.bounds = gfx::Rect(work.CenterPoint().x() - kWidth / 2, work.y() + kTop, kWidth, kHeight);
  widget_->Init(std::move(params));
  widget_->SetContentsView(std::make_unique<HudView>(std::move(stop)));
  widget_->ShowInactive();
#if BUILDFLAG(IS_WIN)
  // Never in a recording, of the screen or of a window under it (a test run can ask to see it in its screenshots).
  if (!base::Environment::Create()->HasVar("MELON_TEST_SHOW_HUD")) {
    ::SetWindowDisplayAffinity(views::HWNDForWidget(widget_.get()), WDA_EXCLUDEFROMCAPTURE);
  }
#endif
}

CaptureHud::~CaptureHud() = default;

NoticePill::NoticePill(gfx::NativeWindow over, const std::u16string& text) {
  const gfx::Rect work = display::Screen::Get()->GetDisplayNearestWindow(over).work_area();
  const int width = gfx::GetStringWidth(text, gfx::FontList()) + 48;
  widget_ = std::make_unique<views::Widget>();
  views::Widget::InitParams params(views::Widget::InitParams::CLIENT_OWNS_WIDGET,
                                   views::Widget::InitParams::TYPE_WINDOW_FRAMELESS);
  params.opacity = views::Widget::InitParams::WindowOpacity::kTranslucent;
  params.z_order = ui::ZOrderLevel::kFloatingUIElement;
  params.activatable = views::Widget::InitParams::Activatable::kNo;
  params.shadow_type = views::Widget::InitParams::ShadowType::kNone;
  params.accept_events = false;
  params.name = "MelonNotice";
  params.bounds = gfx::Rect(work.CenterPoint().x() - width / 2, work.y() + 24, width, 36);
  widget_->Init(std::move(params));
  widget_->SetContentsView(std::make_unique<NoticeView>(text));
  widget_->ShowInactive();
  timer_.Start(FROM_HERE, base::Seconds(4), base::BindOnce(&views::Widget::Hide, base::Unretained(widget_.get())));
}

NoticePill::~NoticePill() = default;

}  // namespace melon
