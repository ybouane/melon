// Downloads of one profile, reported to the shell UI. Chrome saves the files (to the Downloads folder, no prompt); this
// only watches them and acts on the UI's requests.
#ifndef MELON_DESKTOP_SHELL_SHELL_DOWNLOADS_H_
#define MELON_DESKTOP_SHELL_SHELL_DOWNLOADS_H_

#include <map>
#include <string>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/values.h"
#include "components/download/public/common/download_item.h"
#include "content/public/browser/download_manager.h"

class Profile;

namespace melon {

class DownloadWatcher : public content::DownloadManager::Observer,
                        public download::DownloadItem::Observer {
 public:
  using Sink = base::RepeatingCallback<void(base::DictValue)>;
  DownloadWatcher(Profile* profile, Sink sink);
  ~DownloadWatcher() override;

  // "cancel" | "pause" | "resume" | "open" | "show" | "remove"
  void Act(const std::string& guid, const std::string& action);

  // content::DownloadManager::Observer:
  void OnDownloadCreated(content::DownloadManager*,
                         download::DownloadItem* item) override;
  void ManagerGoingDown(content::DownloadManager*) override;

  // download::DownloadItem::Observer:
  void OnDownloadUpdated(download::DownloadItem* item) override;
  void OnDownloadDestroyed(download::DownloadItem* item) override;

 private:
  void Report(download::DownloadItem* item);
  download::DownloadItem* Find(const std::string& guid);

  raw_ptr<Profile> profile_;
  raw_ptr<content::DownloadManager> manager_;
  Sink sink_;
  base::WeakPtrFactory<DownloadWatcher> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_DOWNLOADS_H_
