// Bringing things over from another browser, for the first-run guide: Chrome's own importer (the one behind
// chrome://settings/importData), its source list and progress reported to the shell UI as events.
#ifndef MELON_DESKTOP_SHELL_SHELL_IMPORT_BROWSERS_H_
#define MELON_DESKTOP_SHELL_SHELL_IMPORT_BROWSERS_H_

#include <memory>

#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/timer/timer.h"
#include "base/values.h"
#include "chrome/browser/importer/importer_progress_observer.h"

class ExternalProcessImporterHost;
class ProfileWriter;
class ImporterList;
class Profile;

namespace melon {

class BrowserImport : public importer::ImporterProgressObserver {
 public:
  using Sink = base::RepeatingCallback<void(base::DictValue)>;
  explicit BrowserImport(Sink sink);
  ~BrowserImport() override;

  // Sends "import.sources": the browsers found on this computer and what each can bring.
  void List();
  // Imports `items` ("history", "favorites", "passwords", "search", "autofill") from source `index` into `profile`.
  void Run(Profile* profile, int index, const base::ListValue& items);

  // Writes what the Core read from another Chromium browser (Chrome, Edge, Brave...: {"name", "bookmarks", "history",
  // "passwords"}) into `profile` with Chrome's own writer, then sends "import.done" ({"ok", "counts"}).
  void Write(Profile* profile, const base::DictValue& data);

  // importer::ImporterProgressObserver:
  void ImportStarted() override;
  void ImportItemStarted(user_data_importer::ImportItem item) override;
  void ImportItemEnded(user_data_importer::ImportItem item) override;
  void ImportEnded() override;

 private:
  void Listed();
  void WriteWhenReady(scoped_refptr<ProfileWriter> writer, base::DictValue data, int tries);
  void Touch();
  void Stalled();

  Sink sink_;
  std::unique_ptr<ImporterList> list_;
  raw_ptr<ExternalProcessImporterHost> host_ = nullptr;
  base::OneShotTimer stall_;
  bool timed_out_ = false;
  base::WeakPtrFactory<BrowserImport> weak_factory_{this};
};

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_IMPORT_BROWSERS_H_
