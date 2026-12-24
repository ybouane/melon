// Copyright 2026 Melon.

#include "melon/embedder/melon_tab_awake.h"

#include <algorithm>

#include "base/memory/raw_ptr.h"
#include "chrome/browser/performance_manager/policies/cannot_discard_reason.h"
#include "chrome/browser/performance_manager/policies/discard_eligibility_policy.h"
#include "chrome/browser/resource_coordinator/lifecycle_unit_state.mojom.h"
#include "chrome/browser/resource_coordinator/tab_lifecycle_unit_external.h"
#include "components/download/public/common/download_item.h"
#include "components/performance_manager/public/decorators/page_live_state_decorator.h"
#include "components/performance_manager/public/graph/graph.h"
#include "components/performance_manager/public/graph/page_node.h"
#include "components/performance_manager/public/performance_manager.h"
#include "content/public/browser/browser_context.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/download_item_utils.h"
#include "content/public/browser/download_manager.h"
#include "content/public/browser/melon_live_connection.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/browser/navigation_entry.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "third_party/blink/public/mojom/frame/sudden_termination_disabler_type.mojom.h"

namespace melon {
namespace {

using performance_manager::policies::CannotDiscardReason;
using DiscardReason = ::mojom::LifecycleUnitDiscardReason;

bool Downloading(content::WebContents* contents) {
  content::DownloadManager* manager = contents->GetBrowserContext()->GetDownloadManager();
  if (!manager) {
    return false;
  }
  download::SimpleDownloadManager::DownloadVector items;
  manager->GetAllDownloads(&items);
  return std::ranges::any_of(items, [contents](download::DownloadItem* item) {
    return item->GetState() == download::DownloadItem::IN_PROGRESS &&
           content::DownloadItemUtils::GetWebContents(item) == contents;
  });
}

// What Chrome's discard rules don't look at.
std::vector<std::string> ExtraReasons(content::WebContents* contents) {
  std::vector<std::string> out;
  if (contents->IsLoading()) {
    out.push_back("Still loading");
  }
  if (Downloading(contents)) {
    out.push_back("Downloading a file");
  }
  content::NavigationEntry* entry = contents->GetController().GetLastCommittedEntry();
  if (entry && entry->GetHasPostData()) {
    out.push_back("Shows the result of a submitted form");
  }
  bool warns = false;
  bool connected = false;
  contents->ForEachRenderFrameHost([&](content::RenderFrameHost* frame) {
    if (!frame->IsActive()) {
      return;
    }
    warns = warns || frame->GetSuddenTerminationDisablerState(
                         blink::mojom::SuddenTerminationDisablerType::kBeforeUnloadHandler);
    connected = connected || content::MelonHasLiveConnection(frame);
  });
  if (warns) {
    out.push_back("Asks before you leave it");
  }
  if (connected) {
    out.push_back("Has a live connection to its server");
  }
  using Live = performance_manager::PageLiveStateDecorator;
  if (Live::IsConnectedToHidDevice(contents) || Live::IsConnectedToSerialPort(contents)) {
    out.push_back("Connected to a device");
  }
  if (content::DevToolsAgentHost::IsDebuggerAttached(contents)) {
    out.push_back("DevTools is open");
  }
  return out;
}

bool Veto(content::WebContents* contents) {
  return !ExtraReasons(contents).empty();
}

// Words for one of Chrome's reasons; empty for those that don't apply here (the caller knows what is on screen, and
// the host browser's own "active" and "pinned" tabs are not Melon's).
const char* Describe(CannotDiscardReason reason) {
  switch (reason) {
    case CannotDiscardReason::kVisible:
    case CannotDiscardReason::kRecentlyVisible:
    case CannotDiscardReason::kActiveTab:
    case CannotDiscardReason::kPinnedTab:
    case CannotDiscardReason::kAlreadyDiscarded:
    case CannotDiscardReason::kDiscardAttempted:
    case CannotDiscardReason::kOptedOut:  // Handled by the caller: the veto reports through it.
      return "";
    case CannotDiscardReason::kAudible:
      return "Playing sound";
    case CannotDiscardReason::kRecentlyAudible:
      return "Played sound in the last minute";
    case CannotDiscardReason::kPictureInPicture:
      return "Playing in Picture in Picture";
    case CannotDiscardReason::kPdf:
      return "A PDF would lose your place";
    case CannotDiscardReason::kNotWebOrInternal:
    case CannotDiscardReason::kInvalidURL:
    case CannotDiscardReason::kNotATab:
    case CannotDiscardReason::kNoMainFrame:
      return "Not a page that can be reloaded";
    case CannotDiscardReason::kNotificationsEnabled:
      return "Allowed to send notifications";
    case CannotDiscardReason::kExtensionProtected:
      return "An extension keeps it awake";
    case CannotDiscardReason::kCapturingVideo:
      return "Using the camera";
    case CannotDiscardReason::kCapturingAudio:
      return "Using the microphone";
    case CannotDiscardReason::kBeingMirrored:
      return "Being cast";
    case CannotDiscardReason::kCapturingWindow:
      return "Sharing a window";
    case CannotDiscardReason::kCapturingDisplay:
      return "Sharing the screen";
    case CannotDiscardReason::kConnectedToBluetooth:
      return "Connected to a Bluetooth device";
    case CannotDiscardReason::kConnectedToUSB:
      return "Connected to a USB device";
    case CannotDiscardReason::kDevToolsOpen:
      return "DevTools is open";
    case CannotDiscardReason::kBackgroundActivity:
      return "Updated its title or icon in the background";
    case CannotDiscardReason::kFormInteractions:
    case CannotDiscardReason::kUserEdits:
      return "You typed in it";
    case CannotDiscardReason::kGlicShared:
    case CannotDiscardReason::kWebApp:
      return "Open as an app";
  }
  return "";
}

DiscardReason ReasonFor(UnloadTrigger trigger) {
  return trigger == UnloadTrigger::kIdle ? DiscardReason::PROACTIVE : DiscardReason::URGENT;
}

}  // namespace

void InstallTabAwakeRules() {
  performance_manager::policies::SetMelonDiscardVeto(&Veto);
}

std::vector<std::string> AwakeReasons(content::WebContents* contents, UnloadTrigger trigger) {
  if (!contents) {
    return {};
  }
  std::vector<std::string> out = ExtraReasons(contents);
  if (!performance_manager::PerformanceManager::IsAvailable()) {
    out.push_back("Melon can't check this page");
    return out;
  }
  base::WeakPtr<performance_manager::PageNode> page =
      performance_manager::PerformanceManager::GetPrimaryPageNodeForWebContents(contents);
  auto* policy = performance_manager::policies::DiscardEligibilityPolicy::GetFromGraph(
      performance_manager::PerformanceManager::GetGraph());
  // Unknown pages stay loaded: unloading one that can't be checked could lose what was typed in it.
  if (!page || !policy) {
    out.push_back("Melon can't check this page");
    return out;
  }
  const bool vetoed = !out.empty();
  std::vector<CannotDiscardReason> reasons;
  policy->CanDiscard(page.get(), ReasonFor(trigger), /*ignore_recent_visibility=*/true, &reasons);
  for (CannotDiscardReason reason : reasons) {
    std::string words = Describe(reason);
    if (reason == CannotDiscardReason::kOptedOut && !vetoed) {
      words = "Excluded from Memory Saver";
    }
    if (!words.empty() && !std::ranges::contains(out, words)) {
      out.push_back(std::move(words));
    }
  }
  if (page->UsesWebRTC() && !std::ranges::contains(out, "Has a live connection to its server")) {
    out.push_back("In a call or live connection");
  }
  return out;
}

bool TryUnload(content::WebContents* contents, UnloadTrigger trigger, std::vector<std::string>* reasons) {
  if (!contents || contents->WasDiscarded()) {
    return false;
  }
  std::vector<std::string> why = AwakeReasons(contents, trigger);
  if (!why.empty()) {
    if (reasons) {
      *reasons = std::move(why);
    }
    return false;
  }
  // Through Chrome's tab lifecycle unit (the Memory Saver path), so its bookkeeping applies.
  auto* unit = resource_coordinator::TabLifecycleUnitExternal::FromWebContents(contents);
  return unit && unit->DiscardTab(ReasonFor(trigger)) && contents->WasDiscarded();
}

}  // namespace melon
