#include "melon/desktop_shell/shell/downloads.h"

#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback_helpers.h"
#include "chrome/browser/download/download_prefs.h"
#include "chrome/browser/platform_util.h"
#include "chrome/browser/profiles/profile.h"
#include "components/download/public/common/download_danger_type.h"

namespace melon {
namespace {

const char* StateOf(download::DownloadItem* item) {
  switch (item->GetState()) {
    case download::DownloadItem::IN_PROGRESS:
      return item->IsPaused() ? "paused" : "active";
    case download::DownloadItem::COMPLETE:
      return "done";
    case download::DownloadItem::CANCELLED:
      return "cancelled";
    case download::DownloadItem::INTERRUPTED:
      return "failed";
    default:
      return "failed";
  }
}

}  // namespace

DownloadWatcher::DownloadWatcher(Profile* profile, Sink sink)
    : profile_(profile),
      manager_(profile->GetDownloadManager()),
      sink_(std::move(sink)) {
  manager_->AddObserver(this);
  std::vector<raw_ptr<download::DownloadItem, VectorExperimental>> items;
  manager_->GetAllDownloads(&items);
  for (auto& item : items) {
    item->AddObserver(this);
  }
}

DownloadWatcher::~DownloadWatcher() {
  if (manager_) {
    manager_->RemoveObserver(this);
    std::vector<raw_ptr<download::DownloadItem, VectorExperimental>> items;
    manager_->GetAllDownloads(&items);
    for (auto& item : items) {
      item->RemoveObserver(this);
    }
  }
}

void DownloadWatcher::OnDownloadCreated(content::DownloadManager*,
                                        download::DownloadItem* item) {
  item->AddObserver(this);
  Report(item);
}

void DownloadWatcher::ManagerGoingDown(content::DownloadManager*) {
  manager_ = nullptr;
}

void DownloadWatcher::OnDownloadUpdated(download::DownloadItem* item) {
  Report(item);
}

void DownloadWatcher::OnDownloadDestroyed(download::DownloadItem* item) {
  item->RemoveObserver(this);
  sink_.Run(base::DictValue()
                .Set("type", "download.removed")
                .Set("id", item->GetGuid()));
}

void DownloadWatcher::Report(download::DownloadItem* item) {
  const base::FilePath path = item->GetTargetFilePath().empty()
                                  ? item->GetFullPath()
                                  : item->GetTargetFilePath();
  sink_.Run(base::DictValue()
                .Set("type", "download.state")
                .Set("id", item->GetGuid())
                .Set("name", path.BaseName().AsUTF8Unsafe())
                .Set("path", path.AsUTF8Unsafe())
                .Set("url", item->GetURL().spec())
                .Set("state", StateOf(item))
                .Set("received", static_cast<double>(item->GetReceivedBytes()))
                .Set("total", static_cast<double>(item->GetTotalBytes()))
                .Set("dangerous", item->IsDangerous()));
}

download::DownloadItem* DownloadWatcher::Find(const std::string& guid) {
  return manager_ ? manager_->GetDownloadByGuid(guid) : nullptr;
}

void DownloadWatcher::Act(const std::string& guid, const std::string& action) {
  // The folder the profile downloads to, from the list's header.
  if (action == "folder") {
    platform_util::OpenItem(profile_, DownloadPrefs::FromBrowserContext(profile_)->DownloadPath(),
                            platform_util::OPEN_FOLDER, base::DoNothing());
    return;
  }
  download::DownloadItem* item = Find(guid);
  if (!item) {
    return;
  }
  if (action == "cancel") {
    item->Cancel(true);
  } else if (action == "pause") {
    item->Pause();
  } else if (action == "resume") {
    item->Resume(true);
  } else if (action == "open" && item->GetState() == download::DownloadItem::COMPLETE) {
    platform_util::OpenItem(profile_, item->GetTargetFilePath(),
                            platform_util::OPEN_FILE, base::DoNothing());
  } else if (action == "show") {
    platform_util::ShowItemInFolder(profile_, item->GetTargetFilePath());
  } else if (action == "remove") {
    item->Remove();
  }
}

}  // namespace melon
