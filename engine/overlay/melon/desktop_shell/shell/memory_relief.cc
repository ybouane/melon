// Copyright 2026 Melon.

#include "melon/desktop_shell/shell/memory_relief.h"

#include <algorithm>
#include <vector>

#include "base/logging.h"
#include "base/memory/raw_ptr.h"
#include "base/no_destructor.h"
#include "base/system/sys_info.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/browser_window/public/global_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "content/public/browser/visibility.h"
#include "content/public/browser/web_contents.h"
#include "melon/embedder/melon_tab_awake.h"

namespace melon {
namespace {

// Loaded hidden pages kept when memory is short, and before an idle one is unloaded.
constexpr size_t kKeptWhenShort = 4;
constexpr size_t kKeptLoaded = 8;
constexpr base::TimeDelta kIdle = base::Minutes(60);

// Every loaded page out of sight, most recently used first.
std::vector<content::WebContents*> Hidden() {
  std::vector<content::WebContents*> out;
  GlobalBrowserCollection::GetInstance()->ForEach([&out](BrowserWindowInterface* browser) {
    TabStripModel* tabs = browser->GetTabStripModel();
    for (int i = 0; tabs && i < tabs->count(); ++i) {
      content::WebContents* contents = tabs->GetWebContentsAt(i);
      if (contents && !contents->WasDiscarded() && contents->GetVisibility() == content::Visibility::HIDDEN) {
        out.push_back(contents);
      }
    }
    return true;
  });
  std::ranges::sort(out, std::ranges::greater(),
                    [](content::WebContents* contents) { return contents->GetLastActiveTimeTicks(); });
  return out;
}

// Unloads the pages from `first` on that have been out of sight for `unused` and that nothing keeps.
void Unload(size_t first, base::TimeDelta unused, UnloadTrigger trigger) {
  const std::vector<content::WebContents*> pages = Hidden();
  const base::TimeTicks cutoff = base::TimeTicks::Now() - unused;
  int unloaded = 0;
  for (size_t i = first; i < pages.size(); ++i) {
    if (pages[i]->GetLastActiveTimeTicks() <= cutoff && TryUnload(pages[i], trigger)) {
      ++unloaded;
    }
  }
  if (unloaded) {
    LOG(INFO) << "[Melon] memory: unloaded " << unloaded << " of " << pages.size() << " hidden pages";
  }
}

// Linux has no memory pressure signal in Chromium, so both systems are read the same way: the share of memory free.
void CheckPressure() {
  const double free = static_cast<double>(base::SysInfo::AmountOfAvailablePhysicalMemory().InBytes()) /
                      static_cast<double>(base::SysInfo::AmountOfTotalPhysicalMemory().InBytes());
  if (free < 0.05) {
    Unload(0, base::TimeDelta(), UnloadTrigger::kPressure);
  } else if (free < 0.12) {
    Unload(kKeptWhenShort, base::TimeDelta(), UnloadTrigger::kPressure);
  }
}

}  // namespace

void StartMemoryRelief() {
  InstallTabAwakeRules();
  static base::NoDestructor<base::RepeatingTimer> pressure;
  static base::NoDestructor<base::RepeatingTimer> idle;
  pressure->Start(FROM_HERE, base::Seconds(30), base::BindRepeating(&CheckPressure));
  idle->Start(FROM_HERE, base::Minutes(5),
              base::BindRepeating(&Unload, kKeptLoaded, kIdle, UnloadTrigger::kIdle));
}

}  // namespace melon
