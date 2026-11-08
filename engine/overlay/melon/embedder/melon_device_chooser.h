// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// Native (AppKit) device chooser for WebUSB / WebHID / Web Serial / Web Bluetooth. Chrome's own chooser
// (chrome::ShowDeviceChooserDialog) is a Views bubble anchored to a Browser, which Mode B doesn't have, so
// requestDevice() would otherwise never show anything. The permission model (chooser contexts, blocklists,
// persisted grants, chrome://settings/content/*Devices) is Chrome's, reused unchanged; only the picker UI
// and the thin delegate subclasses that route to it live here.

#ifndef MELON_EMBEDDER_MELON_DEVICE_CHOOSER_H_
#define MELON_EMBEDDER_MELON_DEVICE_CHOOSER_H_

#include <memory>
#include <vector>

#include "base/functional/callback.h"
#include "chrome/browser/bluetooth/chrome_bluetooth_delegate_impl_client.h"
#include "chrome/browser/hid/chrome_hid_delegate.h"
#include "chrome/browser/serial/chrome_serial_delegate.h"
#include "chrome/browser/usb/chrome_usb_delegate.h"
#include "components/permissions/chooser_controller.h"

namespace content {
class RenderFrameHost;
}

namespace melon {

// Shows `controller` as a sheet on the frame's window. The returned closure dismisses it (no-op once the
// user has already answered).
base::OnceClosure ShowDeviceChooser(content::RenderFrameHost* frame,
                                    std::unique_ptr<permissions::ChooserController> controller);

class MelonUsbDelegate : public ChromeUsbDelegate {
 public:
  std::unique_ptr<content::UsbChooser> RunChooser(
      content::RenderFrameHost& frame,
      blink::mojom::WebUsbRequestDeviceOptionsPtr options,
      blink::mojom::WebUsbService::GetPermissionCallback callback) override;
};

class MelonHidDelegate : public ChromeHidDelegate {
 public:
  std::unique_ptr<content::HidChooser> RunChooser(
      content::RenderFrameHost* frame,
      std::vector<blink::mojom::HidDeviceFilterPtr> filters,
      std::vector<blink::mojom::HidDeviceFilterPtr> exclusion_filters,
      content::HidChooser::Callback callback) override;
};

class MelonSerialDelegate : public ChromeSerialDelegate {
 public:
  std::unique_ptr<content::SerialChooser> RunChooser(
      content::RenderFrameHost* frame,
      std::vector<blink::mojom::SerialPortFilterPtr> filters,
      std::vector<device::BluetoothUUID> allowed_bluetooth_service_class_ids,
      content::SerialChooser::Callback callback) override;
};

class MelonBluetoothClient : public ChromeBluetoothDelegateImplClient {
 public:
  std::unique_ptr<content::BluetoothChooser> RunBluetoothChooser(
      content::RenderFrameHost* frame,
      const content::BluetoothChooser::EventHandler& event_handler) override;
  // Background scanning + pairing PIN prompts are Views-only upstream; deny them rather than crash.
  std::unique_ptr<content::BluetoothScanningPrompt> ShowBluetoothScanningPrompt(
      content::RenderFrameHost* frame,
      const content::BluetoothScanningPrompt::EventHandler& event_handler) override;
  void ShowBluetoothDevicePairDialog(
      content::RenderFrameHost* frame,
      const std::u16string& device_identifier,
      content::BluetoothDelegate::PairPromptCallback callback,
      content::BluetoothDelegate::PairingKind pairing_kind,
      const std::optional<std::u16string>& pin) override;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_DEVICE_CHOOSER_H_
