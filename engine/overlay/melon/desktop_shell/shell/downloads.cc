#include "melon/desktop_shell/shell/downloads.h"

#include <vector>

#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "build/build_config.h"
#include "components/download/public/common/download_url_parameters.h"
#include "net/traffic_annotation/network_traffic_annotation.h"
#include "ui/base/clipboard/clipboard_buffer.h"
#include "ui/base/clipboard/file_info.h"
#include "ui/base/clipboard/scoped_clipboard_writer.h"
#include "chrome/browser/download/download_prefs.h"
#include "chrome/browser/platform_util.h"
#include "chrome/browser/profiles/profile.h"
#include "components/download/public/common/download_danger_type.h"

#if BUILDFLAG(IS_WIN)
#include <windows.h>

#include <shellapi.h>
#include <shlobj.h>
#endif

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

// "Open With…": Windows' own chooser of the apps that open the file.
void OpenWith(const base::FilePath& path) {
#if BUILDFLAG(IS_WIN)
  base::ThreadPool::CreateCOMSTATaskRunner({base::MayBlock(), base::TaskPriority::USER_BLOCKING})
      ->PostTask(FROM_HERE, base::BindOnce(
                                [](base::FilePath path) {
                                  OPENASINFO info = {};
                                  info.pcszFile = path.value().c_str();
                                  info.oaifInFlags = OAIF_ALLOW_REGISTRATION | OAIF_EXEC;
                                  ::SHOpenWithDialog(nullptr, &info);
                                },
                                path));
#endif
}

void MoveToTrash(const base::FilePath& path) {
#if BUILDFLAG(IS_WIN)
  // SHFileOperation wants the path double-NUL-terminated.
  std::wstring from = path.value();
  from.push_back(L'\0');
  SHFILEOPSTRUCTW op = {};
  op.wFunc = FO_DELETE;
  op.pFrom = from.c_str();
  op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT;
  ::SHFileOperationW(&op);
#endif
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
                .Set("dangerous", item->IsDangerous())
                .Set("source", item->GetTabUrl().spec())
                .Set("missing", item->GetState() == download::DownloadItem::COMPLETE &&
                                    item->GetFileExternallyRemoved()));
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
  } else if (action == "retry") {
    // A failed download picks up where it stopped when the server allows, else starts over.
    if (item->GetState() == download::DownloadItem::INTERRUPTED && item->CanResume()) {
      item->Resume(true);
    } else if (manager_ && item->GetURL().is_valid()) {
      auto params = std::make_unique<download::DownloadUrlParameters>(item->GetURL(), net::DefineNetworkTrafficAnnotation("melon_download_retry", R"(
            semantics { sender: "Melon downloads" description: "Downloads again a file whose download failed, when the person chooses Retry." trigger: "Retry on a failed download." data: "The download's address." destination: WEBSITE }
            policy { cookies_allowed: YES setting: "None." policy_exception_justification: "Asked for by the person." })"));
      params->set_referrer(item->GetReferrerUrl());
      manager_->DownloadUrl(std::move(params));
    }
  } else if (action == "copy" && item->GetState() == download::DownloadItem::COMPLETE) {
    // The file itself, to paste into Explorer or a mail.
    ui::ScopedClipboardWriter(ui::ClipboardBuffer::kCopyPaste)
        .WriteFilenames(ui::FileInfosToURIList({ui::FileInfo(item->GetTargetFilePath(), base::FilePath())}));
  } else if (action == "openWith" && item->GetState() == download::DownloadItem::COMPLETE) {
    OpenWith(item->GetTargetFilePath());
  } else if (action == "trash" && item->GetState() == download::DownloadItem::COMPLETE) {
    // To the Recycle Bin (the Mac's Trash), then off the list.
    base::ThreadPool::PostTaskAndReply(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&MoveToTrash, item->GetTargetFilePath()),
        base::BindOnce(
            [](base::WeakPtr<DownloadWatcher> self, std::string guid) {
              if (download::DownloadItem* item = self ? self->Find(guid) : nullptr) {
                item->Remove();
              }
            },
            weak_factory_.GetWeakPtr(), guid));
  }
}

}  // namespace melon
