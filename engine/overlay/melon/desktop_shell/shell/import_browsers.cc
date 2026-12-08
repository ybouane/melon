#include "melon/desktop_shell/shell/import_browsers.h"

#include <string>

#include "base/functional/bind.h"
#include "build/build_config.h"
#include "chrome/browser/browser_process.h"
#include "chrome/browser/importer/external_process_importer_host.h"
#include "chrome/browser/importer/importer_list.h"
#include "components/user_data_importer/common/importer_data_types.h"
#include "components/user_data_importer/common/importer_type.h"

namespace melon {

namespace {

struct Item {
  const char* name;
  user_data_importer::ImportItem bit;
};
constexpr Item kItems[] = {
    {"favorites", user_data_importer::FAVORITES},
    {"history", user_data_importer::HISTORY},
    {"passwords", user_data_importer::PASSWORDS},
    {"search", user_data_importer::SEARCH_ENGINES},
    {"autofill", user_data_importer::AUTOFILL_FORM_DATA},
};

const char* KindOf(user_data_importer::ImporterType type) {
  switch (type) {
#if BUILDFLAG(IS_WIN)
    case user_data_importer::TYPE_EDGE:
      return "edge";
#endif
    case user_data_importer::TYPE_FIREFOX:
      return "firefox";
#if BUILDFLAG(IS_WIN)
    case user_data_importer::TYPE_IE:
      return "ie";
#endif
    case user_data_importer::TYPE_BOOKMARKS_FILE:
      return "file";
    default:
      return "other";
  }
}

const char* NameOf(user_data_importer::ImportItem item) {
  for (const Item& i : kItems) {
    if (i.bit == item) {
      return i.name;
    }
  }
  return "other";
}

base::DictValue Event(const char* type) {
  base::DictValue event;
  event.Set("type", type);
  return event;
}

}  // namespace

BrowserImport::BrowserImport(Sink sink) : sink_(std::move(sink)) {}

BrowserImport::~BrowserImport() {
  if (host_) {
    host_->set_observer(nullptr);
  }
}

void BrowserImport::List() {
  list_ = std::make_unique<ImporterList>();
  list_->DetectSourceProfiles(g_browser_process->GetApplicationLocale(),
                              /*include_interactive_profiles=*/true,
                              base::BindOnce(&BrowserImport::Listed, weak_factory_.GetWeakPtr()));
}

void BrowserImport::Listed() {
  base::ListValue sources;
  for (size_t i = 0; i < list_->count(); ++i) {
    const user_data_importer::SourceProfile& source = list_->GetSourceProfileAt(i);
    base::ListValue items;
    for (const Item& item : kItems) {
      if (source.services_supported & item.bit) {
        items.Append(item.name);
      }
    }
    sources.Append(base::DictValue()
                       .Set("index", static_cast<int>(i))
                       .Set("name", source.importer_name)
                       .Set("profile", source.profile)
                       .Set("kind", KindOf(source.importer_type))
                       .Set("items", std::move(items)));
  }
  sink_.Run(Event("import.sources").Set("sources", std::move(sources)));
}

void BrowserImport::Run(Profile* profile, int index, const base::ListValue& items) {
  if (!list_ || index < 0 || static_cast<size_t>(index) >= list_->count() || !profile || host_) {
    sink_.Run(Event("import.done").Set("ok", false));
    return;
  }
  const user_data_importer::SourceProfile& source = list_->GetSourceProfileAt(index);
  uint16_t chosen = user_data_importer::NONE;
  for (const base::Value& v : items) {
    for (const Item& item : kItems) {
      if (v.is_string() && v.GetString() == item.name) {
        chosen |= item.bit;
      }
    }
  }
  chosen &= source.services_supported;
  if (!chosen) {
    sink_.Run(Event("import.done").Set("ok", false));
    return;
  }
  // The host deletes itself when the import ends.
  host_ = new ExternalProcessImporterHost();
  host_->set_observer(this);
  host_->StartImportSettings(source, profile, chosen, new ProfileWriter(profile));
}

void BrowserImport::ImportStarted() {
  sink_.Run(Event("import.progress").Set("phase", "started"));
}

void BrowserImport::ImportItemStarted(user_data_importer::ImportItem item) {
  sink_.Run(Event("import.progress").Set("phase", "item").Set("item", NameOf(item)));
}

void BrowserImport::ImportItemEnded(user_data_importer::ImportItem item) {
  sink_.Run(Event("import.progress").Set("phase", "itemDone").Set("item", NameOf(item)));
}

void BrowserImport::ImportEnded() {
  if (host_) {
    host_->set_observer(nullptr);
    host_ = nullptr;
  }
  sink_.Run(Event("import.done").Set("ok", true));
}

}  // namespace melon
