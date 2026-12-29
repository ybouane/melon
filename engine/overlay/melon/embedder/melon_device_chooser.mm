// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.

#include "melon_device_chooser.h"

#import <Cocoa/Cocoa.h>

#import "melon_l10n.h"

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/sys_string_conversions.h"
#include "chrome/browser/serial/web_serial_chooser.h"
#include "chrome/browser/ui/bluetooth/chrome_bluetooth_chooser_controller.h"
#include "chrome/browser/ui/hid/hid_chooser.h"
#include "chrome/browser/ui/hid/hid_chooser_controller.h"
#include "chrome/browser/ui/serial/serial_chooser_controller.h"
#include "chrome/browser/usb/usb_chooser_controller.h"
#include "chrome/browser/usb/web_usb_chooser.h"
#include "components/permissions/bluetooth_chooser_desktop.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"

namespace melon {
class MelonChooserDialog;
}

// Table data source / button target. Holds a raw pointer; the dialog nils it before it dies.
@interface MelonChooserTarget : NSObject <NSTableViewDataSource, NSTableViewDelegate>
@property(nonatomic, assign) melon::MelonChooserDialog* dialog;
@end

namespace melon {

namespace {
NSString* NS(const std::u16string& s) {
  return base::SysUTF16ToNSString(s);
}
}  // namespace

// Owns the controller and the AppKit panel; deletes itself once the user answers or it is dismissed.
class MelonChooserDialog : public permissions::ChooserController::View {
 public:
  MelonChooserDialog(NSWindow* parent, std::unique_ptr<permissions::ChooserController> controller)
      : controller_(std::move(controller)), parent_(parent) {
    target_ = [[MelonChooserTarget alloc] init];
    target_.dialog = this;
    BuildPanel();
    controller_->set_view(this);
    Reload();
    if (parent_) {
      [parent_ beginSheet:panel_ completionHandler:nil];
    } else {
      [panel_ center];
      [panel_ makeKeyAndOrderFront:nil];
    }
  }

  ~MelonChooserDialog() override {
    target_.dialog = nullptr;
    if (controller_) controller_->set_view(nullptr);
  }

  base::WeakPtr<MelonChooserDialog> GetWeakPtr() { return weak_factory_.GetWeakPtr(); }

  // --- AppKit callbacks ---
  size_t RowCount() const { return controller_ ? controller_->NumOptions() : 0; }
  NSString* RowText(size_t i) const {
    if (!controller_ || i >= controller_->NumOptions()) return @"";
    std::u16string t = controller_->GetOption(i);
    if (controller_->IsPaired(i)) t += u" (paired)";
    else if (controller_->IsConnected(i)) t += u" (connected)";
    return NS(t);
  }
  void SelectionChanged() { UpdateButtons(); }

  void OnConnect() {
    auto c = std::move(controller_);
    std::vector<size_t> idx;
    NSIndexSet* sel = table_.selectedRowIndexes;
    for (NSUInteger i = sel.firstIndex; i != NSNotFound; i = [sel indexGreaterThanIndex:i]) idx.push_back(i);
    c->set_view(nullptr);
    c->Select(idx);
    Finish();
  }
  void OnCancel() {
    auto c = std::move(controller_);
    c->set_view(nullptr);
    c->Cancel();
    Finish();
  }
  void OnRescan() {
    if (controller_) controller_->RefreshOptions();
  }
  void OnHelp() {
    if (!controller_) return;
    if (!adapter_authorized_) controller_->OpenPermissionPreferences();
    else if (adapter_off_) controller_->OpenAdapterOffHelpUrl();
    else controller_->OpenHelpCenterUrl();
  }
  void OnSelectAll(bool on) {
    if (on) [table_ selectAll:nil];
    else [table_ deselectAll:nil];
  }
  // Frame went away / navigated: the chooser token was destroyed.
  void Dismiss() {
    if (!controller_) return;
    auto c = std::move(controller_);
    c->set_view(nullptr);
    c->Close();
    Finish();
  }

  // --- ChooserController::View ---
  void OnOptionsInitialized() override { Reload(); }
  void OnOptionAdded(size_t) override { Reload(); }
  void OnOptionRemoved(size_t) override { Reload(); }
  void OnOptionUpdated(size_t) override { Reload(); }
  // As in Chrome's DeviceChooserContentView: a state change invalidates any selection (and so disables OK).
  void OnAdapterEnabledChanged(bool enabled) override {
    [table_ deselectAll:nil];
    adapter_off_ = !enabled;
    Reload();
  }
  void OnAdapterAuthorizationChanged(bool authorized) override {
    [table_ deselectAll:nil];
    adapter_authorized_ = authorized;
    Reload();
  }
  void OnRefreshStateChanged(bool refreshing) override {
    if (refreshing) [table_ deselectAll:nil];
    refreshing_ = refreshing;
    if (refreshing) [spinner_ startAnimation:nil];
    else [spinner_ stopAnimation:nil];
    Reload();
  }

 private:
  void BuildPanel() {
    const CGFloat W = 440, H = 330;
    panel_ = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, W, H)
                                        styleMask:NSWindowStyleMaskTitled
                                          backing:NSBackingStoreBuffered
                                            defer:NO];
    panel_.releasedWhenClosed = NO;
    NSView* v = panel_.contentView;

    NSTextField* title = [NSTextField labelWithString:NS(controller_->GetTitle())];
    title.font = [NSFont boldSystemFontOfSize:13];
    title.lineBreakMode = NSLineBreakByTruncatingTail;
    title.frame = NSMakeRect(20, H - 40, W - 40, 20);
    [v addSubview:title];

    scroll_ = [[NSScrollView alloc] initWithFrame:NSMakeRect(20, 60, W - 40, H - 112)];
    NSScrollView* scroll = scroll_;
    scroll.hasVerticalScroller = YES;
    scroll.borderType = NSBezelBorder;
    table_ = [[NSTableView alloc] initWithFrame:scroll.bounds];
    NSTableColumn* col = [[NSTableColumn alloc] initWithIdentifier:@"d"];
    col.width = scroll.bounds.size.width - 20;
    [table_ addTableColumn:col];
    table_.headerView = nil;
    table_.allowsMultipleSelection = controller_->AllowMultipleSelection();
    table_.dataSource = target_;
    table_.delegate = target_;
    table_.doubleAction = @selector(connect:);
    table_.target = target_;
    scroll.documentView = table_;
    [v addSubview:scroll];

    status_ = [NSTextField labelWithString:@""];
    status_.textColor = NSColor.secondaryLabelColor;
    status_.frame = NSMakeRect(20, 36, W - 140, 18);
    [v addSubview:status_];

    spinner_ = [[NSProgressIndicator alloc] initWithFrame:NSMakeRect(20, 14, 16, 16)];
    spinner_.style = NSProgressIndicatorStyleSpinning;
    spinner_.controlSize = NSControlSizeSmall;
    spinner_.displayedWhenStopped = NO;
    [v addSubview:spinner_];

    if (controller_->ShouldShowReScanButton()) {
      rescan_ = [NSButton buttonWithTitle:MelonL(@"Re-scan") target:target_ action:@selector(rescan:)];
      rescan_.frame = NSMakeRect(44, 8, 80, 28);
      [v addSubview:rescan_];
    }
    help_ = [NSButton buttonWithTitle:@"" target:target_ action:@selector(help:)];
    help_.bezelStyle = NSBezelStyleHelpButton;
    help_.frame = NSMakeRect(W - 20 - 90 - 10 - 90 - 38, 11, 24, 24);
    help_.hidden = !controller_->ShouldShowHelpButton();
    [v addSubview:help_];

    if (controller_->ShouldShowSelectAllCheckbox()) {
      select_all_ = [NSButton checkboxWithTitle:NS(controller_->GetSelectAllCheckboxLabel())
                                         target:target_
                                         action:@selector(selectAll:)];
      select_all_.frame = NSMakeRect(24, H - 64, W - 48, 18);
      [v addSubview:select_all_];
    }

    cancel_ = [NSButton buttonWithTitle:NS(controller_->GetCancelButtonLabel()) target:target_ action:@selector(cancel:)];
    cancel_.keyEquivalent = @"\033";
    cancel_.frame = NSMakeRect(W - 20 - 90 - 10 - 90, 8, 90, 28);
    [v addSubview:cancel_];

    connect_ = [NSButton buttonWithTitle:NS(controller_->GetOkButtonLabel()) target:target_ action:@selector(connect:)];
    connect_.keyEquivalent = @"\r";
    connect_.frame = NSMakeRect(W - 20 - 90, 8, 90, 28);
    [v addSubview:connect_];
  }

  void Reload() {
    if (!controller_) return;
    [table_ reloadData];
    size_t n = controller_->NumOptions();
    const bool has_options = !adapter_off_ && adapter_authorized_ && n > 0;
    scroll_.hidden = !has_options;
    table_.enabled = has_options && !controller_->TableViewAlwaysDisabled();
    select_all_.hidden = !(has_options && controller_->ShouldShowSelectAllCheckbox());
    if (!adapter_authorized_) {
      status_.stringValue = MelonL(@"Melon doesn't have permission to use Bluetooth. Allow it in System Settings.");
    } else if (adapter_off_) {
      status_.stringValue = MelonL(@"Bluetooth is turned off.");
    } else if (n == 0) {
      status_.stringValue = refreshing_ ? NS(controller_->GetThrobberLabelAndTooltip().first)
                                        : NS(controller_->GetNoOptionsText());
    } else {
      status_.stringValue = refreshing_ ? NS(controller_->GetThrobberLabelAndTooltip().first) : @"";
    }
    // Re-scan only makes sense when it can run; a permission/adapter problem gets the help button instead.
    rescan_.hidden = refreshing_ || adapter_off_ || !adapter_authorized_;
    help_.hidden = !(controller_->ShouldShowHelpButton() || adapter_off_ || !adapter_authorized_);
    UpdateButtons();
  }

  void UpdateButtons() {
    if (!controller_) return;
    connect_.enabled = table_.selectedRowIndexes.count > 0 || controller_->BothButtonsAlwaysEnabled();
  }

  void Finish() {
    [spinner_ stopAnimation:nil];
    if (parent_ && panel_.sheetParent) {
      [parent_ endSheet:panel_];
    }
    [panel_ orderOut:nil];
    delete this;
  }

  std::unique_ptr<permissions::ChooserController> controller_;
  NSWindow* __strong parent_;
  MelonChooserTarget* __strong target_;
  NSPanel* __strong panel_;
  NSTableView* __strong table_;
  NSTextField* __strong status_;
  NSProgressIndicator* __strong spinner_;
  NSButton* __strong connect_;
  NSButton* __strong cancel_;
  NSButton* __strong rescan_;
  NSButton* __strong help_;
  NSButton* __strong select_all_;
  NSScrollView* __strong scroll_;
  bool adapter_authorized_ = true;
  bool adapter_off_ = false;
  bool refreshing_ = false;
  base::WeakPtrFactory<MelonChooserDialog> weak_factory_{this};
};

base::OnceClosure ShowDeviceChooser(content::RenderFrameHost* frame,
                                    std::unique_ptr<permissions::ChooserController> controller) {
  NSWindow* parent = nil;
  if (auto* wc = content::WebContents::FromRenderFrameHost(frame)) {
    parent = wc->GetNativeView().GetNativeNSView().window;
    // A sheet can't stack on another sheet; fall back to a free-standing panel.
    if (parent.attachedSheet) parent = nil;
  }
  auto* dialog = new MelonChooserDialog(parent, std::move(controller));
  return base::BindOnce(
      [](base::WeakPtr<MelonChooserDialog> d) {
        if (d) d->Dismiss();
      },
      dialog->GetWeakPtr());
}

namespace {

class MelonUsbChooser : public WebUsbChooser {
 public:
  MelonUsbChooser() = default;
  void Show(content::RenderFrameHost* f, std::unique_ptr<UsbChooserController> c) { ShowChooser(f, std::move(c)); }
 protected:
  void ShowChooser(content::RenderFrameHost* frame, std::unique_ptr<UsbChooserController> c) override {
    closer_.ReplaceClosure(ShowDeviceChooser(frame, std::move(c)));
  }
 private:
  base::ScopedClosureRunner closer_;
};

class MelonSerialChooser : public WebSerialChooser {
 public:
  MelonSerialChooser() = default;
  void Show(content::RenderFrameHost* f, std::unique_ptr<SerialChooserController> c) { ShowChooser(f, std::move(c)); }
 protected:
  void ShowChooser(content::RenderFrameHost* frame, std::unique_ptr<SerialChooserController> c) override {
    closer_.ReplaceClosure(ShowDeviceChooser(frame, std::move(c)));
  }
 private:
  base::ScopedClosureRunner closer_;
};

}  // namespace

std::unique_ptr<content::UsbChooser> MelonUsbDelegate::RunChooser(
    content::RenderFrameHost& frame,
    blink::mojom::WebUsbRequestDeviceOptionsPtr options,
    blink::mojom::WebUsbService::GetPermissionCallback callback) {
  auto chooser = std::make_unique<MelonUsbChooser>();
  chooser->Show(&frame,
                       std::make_unique<UsbChooserController>(&frame, std::move(options), std::move(callback)));
  return chooser;
}

std::unique_ptr<content::HidChooser> MelonHidDelegate::RunChooser(
    content::RenderFrameHost* frame,
    std::vector<blink::mojom::HidDeviceFilterPtr> filters,
    std::vector<blink::mojom::HidDeviceFilterPtr> exclusion_filters,
    content::HidChooser::Callback callback) {
  return std::make_unique<HidChooser>(ShowDeviceChooser(
      frame, std::make_unique<HidChooserController>(frame, std::move(filters), std::move(exclusion_filters),
                                                    std::move(callback))));
}

std::unique_ptr<content::SerialChooser> MelonSerialDelegate::RunChooser(
    content::RenderFrameHost* frame,
    std::vector<blink::mojom::SerialPortFilterPtr> filters,
    std::vector<device::BluetoothUUID> allowed_bluetooth_service_class_ids,
    content::SerialChooser::Callback callback) {
  auto chooser = std::make_unique<MelonSerialChooser>();
  chooser->Show(frame, std::make_unique<SerialChooserController>(
                                  frame, std::move(filters), std::move(allowed_bluetooth_service_class_ids),
                                  std::move(callback)));
  return chooser;
}

std::unique_ptr<content::BluetoothChooser> MelonBluetoothClient::RunBluetoothChooser(
    content::RenderFrameHost* frame,
    const content::BluetoothChooser::EventHandler& event_handler) {
  auto controller = std::make_unique<ChromeBluetoothChooserController>(frame, event_handler);
  return std::make_unique<permissions::BluetoothChooserDesktop>(
      std::move(controller), base::BindOnce(&ShowDeviceChooser, frame));
}

std::unique_ptr<content::BluetoothScanningPrompt> MelonBluetoothClient::ShowBluetoothScanningPrompt(
    content::RenderFrameHost*, const content::BluetoothScanningPrompt::EventHandler& event_handler) {
  event_handler.Run(content::BluetoothScanningPrompt::Event::kBlock);
  return nullptr;
}

void MelonBluetoothClient::ShowBluetoothDevicePairDialog(
    content::RenderFrameHost*, const std::u16string&, content::BluetoothDelegate::PairPromptCallback callback,
    content::BluetoothDelegate::PairingKind, const std::optional<std::u16string>&) {
  std::move(callback).Run(content::BluetoothDelegate::PairPromptResult(
      content::BluetoothDelegate::PairPromptStatus::kCancelled));
}

}  // namespace melon

@implementation MelonChooserTarget
- (NSInteger)numberOfRowsInTableView:(NSTableView*)t {
  return _dialog ? (NSInteger)_dialog->RowCount() : 0;
}
- (id)tableView:(NSTableView*)t objectValueForTableColumn:(NSTableColumn*)c row:(NSInteger)r {
  return _dialog ? _dialog->RowText((size_t)r) : @"";
}
- (void)tableViewSelectionDidChange:(NSNotification*)n {
  if (_dialog) _dialog->SelectionChanged();
}
- (void)connect:(id)s { if (_dialog) _dialog->OnConnect(); }
- (void)cancel:(id)s { if (_dialog) _dialog->OnCancel(); }
- (void)rescan:(id)s { if (_dialog) _dialog->OnRescan(); }
- (void)help:(id)s { if (_dialog) _dialog->OnHelp(); }
- (void)selectAll:(NSButton*)s { if (_dialog) _dialog->OnSelectAll(s.state == NSControlStateValueOn); }
@end
