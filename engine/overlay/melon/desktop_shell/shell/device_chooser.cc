// The device chooser for WebUSB, WebHID, Web Serial and Web Bluetooth on Windows and Linux (macOS: embedder/
// melon_device_chooser.mm). Chrome's chooser is a bubble anchored to a Browser's toolbar, which the shell has none of,
// so requestDevice() would never show anything. Chrome's own chooser dialog (the device list, Re-scan, the Bluetooth
// adapter states) is shown over the shell's window instead; the permission model is Chrome's, unchanged.
#include <memory>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "chrome/browser/serial/web_serial_chooser.h"
#include "chrome/browser/ui/bluetooth/chrome_bluetooth_chooser_controller.h"
#include "chrome/browser/ui/hid/hid_chooser.h"
#include "chrome/browser/ui/hid/hid_chooser_controller.h"
#include "chrome/browser/ui/serial/serial_chooser_controller.h"
#include "chrome/browser/ui/views/extensions/chooser_dialog_view.h"
#include "chrome/browser/usb/usb_chooser_controller.h"
#include "chrome/browser/usb/web_usb_chooser.h"
#include "components/constrained_window/constrained_window_views.h"
#include "components/permissions/bluetooth_chooser_desktop.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "melon/desktop_shell/shell/shell_view.h"
#include "melon/embedder/melon_device_chooser.h"
#include "ui/base/mojom/ui_base_types.mojom-shared.h"
#include "ui/views/widget/widget.h"

namespace melon {

base::OnceClosure ShowDeviceChooser(content::RenderFrameHost* frame,
                                    std::unique_ptr<permissions::ChooserController> controller) {
  ShellView* shell = ShellView::ForPage(content::WebContents::FromRenderFrameHost(frame));
  if (!shell && !ShellView::All().empty()) {
    shell = ShellView::All().front();
  }
  if (!shell || !shell->GetWidget()) {
    controller->Cancel();
    return base::DoNothing();
  }
  // Over the whole window, like macOS's sheet, not over the one tab.
  auto* dialog = new ChooserDialogView(std::move(controller));
  dialog->SetModalType(ui::mojom::ModalType::kWindow);
  views::Widget* widget = constrained_window::CreateBrowserModalDialogViews(dialog, shell->GetWidget()->GetNativeWindow());
  widget->Show();
  return base::BindOnce(
      [](base::WeakPtr<views::Widget> widget) {
        if (widget) {
          widget->Close();
        }
      },
      widget->GetWeakPtr());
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
  chooser->Show(&frame, std::make_unique<UsbChooserController>(&frame, std::move(options), std::move(callback)));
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
  chooser->Show(frame, std::make_unique<SerialChooserController>(frame, std::move(filters),
                                                                 std::move(allowed_bluetooth_service_class_ids),
                                                                 std::move(callback)));
  return chooser;
}

std::unique_ptr<content::BluetoothChooser> MelonBluetoothClient::RunBluetoothChooser(
    content::RenderFrameHost* frame,
    const content::BluetoothChooser::EventHandler& event_handler) {
  auto controller = std::make_unique<ChromeBluetoothChooserController>(frame, event_handler);
  return std::make_unique<permissions::BluetoothChooserDesktop>(std::move(controller),
                                                                base::BindOnce(&ShowDeviceChooser, frame));
}

std::unique_ptr<content::BluetoothScanningPrompt> MelonBluetoothClient::ShowBluetoothScanningPrompt(
    content::RenderFrameHost*,
    const content::BluetoothScanningPrompt::EventHandler& event_handler) {
  event_handler.Run(content::BluetoothScanningPrompt::Event::kBlock);
  return nullptr;
}

void MelonBluetoothClient::ShowBluetoothDevicePairDialog(content::RenderFrameHost*,
                                                         const std::u16string&,
                                                         content::BluetoothDelegate::PairPromptCallback callback,
                                                         content::BluetoothDelegate::PairingKind,
                                                         const std::optional<std::u16string>&) {
  std::move(callback).Run(
      content::BluetoothDelegate::PairPromptResult(content::BluetoothDelegate::PairPromptStatus::kCancelled));
}

}  // namespace melon
