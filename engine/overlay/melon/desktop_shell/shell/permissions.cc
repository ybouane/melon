#include "melon/desktop_shell/shell/permissions.h"

#include <map>
#include <memory>
#include <variant>
#include <vector>

#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "components/permissions/permission_prompt.h"
#include "components/permissions/permission_request.h"
#include "components/permissions/permission_request_manager.h"
#include "components/permissions/permission_util.h"
#include "components/permissions/request_type.h"
#include "content/public/browser/web_contents.h"
#include "url/gurl.h"

namespace melon {
namespace {

PermissionObserver* g_observer = nullptr;
int g_counter = 0;

std::map<std::string, base::WeakPtr<permissions::PermissionPrompt::Delegate>>&
Pending() {
  static base::NoDestructor<
      std::map<std::string, base::WeakPtr<permissions::PermissionPrompt::Delegate>>>
      pending;
  return *pending;
}

// What every prompt must answer to the manager; none of it matters for a prompt drawn elsewhere.
class PromptBase : public permissions::PermissionPrompt {
 public:
  bool UpdateAnchor() override { return true; }
  TabSwitchingBehavior GetTabSwitchingBehavior() override {
    return TabSwitchingBehavior::kKeepPromptAlive;
  }
  permissions::PermissionPromptDisposition GetPromptDisposition()
      const override {
    return permissions::PermissionPromptDisposition::ANCHORED_BUBBLE;
  }
  bool IsAskPrompt() const override { return true; }
  std::optional<gfx::Rect> GetViewBoundsInScreen() const override {
    return std::nullopt;
  }
  std::vector<permissions::ElementAnchoredBubbleVariant> GetPromptVariants()
      const override {
    return {};
  }
  std::optional<permissions::feature_params::PermissionElementPromptPosition>
  GetPromptPosition() const override {
    return std::nullopt;
  }
};

std::string KindsOf(const permissions::PermissionPrompt::Delegate& delegate) {
  std::string kinds;
  for (const auto& request : const_cast<permissions::PermissionPrompt::Delegate&>(delegate).Requests()) {
    if (!kinds.empty()) {
      kinds += ",";
    }
    kinds += permissions::PermissionKeyForRequestType(request->request_type());
  }
  return kinds;
}

// Which page each pending request came from.
std::map<std::string, base::WeakPtr<content::WebContents>>& Askers() {
  static base::NoDestructor<std::map<std::string, base::WeakPtr<content::WebContents>>> askers;
  return *askers;
}

class ShellPrompt : public PromptBase {
 public:
  ShellPrompt(content::WebContents* contents, Delegate* delegate)
      : id_("perm-" + base::NumberToString(++g_counter)) {
    Pending()[id_] = delegate->GetWeakPtr();
    Askers()[id_] = contents->GetWeakPtr();
    if (g_observer) {
      g_observer->OnPermissionRequest(id_, contents, delegate->GetRequestingOrigin().spec(), KindsOf(*delegate));
    } else if (auto weak = delegate->GetWeakPtr()) {
      // Nobody to ask: answer, so the page's promise settles.
      Pending().erase(id_);
      weak->Deny(PromptOptions(std::monostate{}));
    }
  }

  ~ShellPrompt() override {
    // Still pending: the page left or the tab closed without an answer.
    Askers().erase(id_);
    if (Pending().erase(id_) && g_observer) {
      g_observer->OnPermissionCanceled(id_);
    }
  }

 private:
  std::string id_;
};

// Melon's own pages never ask themselves: a terminal pasting asks for the clipboard. Accepted on the next task, and
// only if this prompt still holds the request by then.
class TrustedPrompt : public PromptBase {
 public:
  explicit TrustedPrompt(Delegate* delegate)
      : delegate_(delegate->GetWeakPtr()) {
    base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
        FROM_HERE, base::BindOnce(&TrustedPrompt::AcceptIfPending,
                                  weak_factory_.GetWeakPtr()));
  }

 private:
  void AcceptIfPending() {
    if (delegate_ && !delegate_->Requests().empty()) {
      delegate_->Accept(PromptOptions(std::monostate{}));
    }
  }
  base::WeakPtr<Delegate> delegate_;
  base::WeakPtrFactory<TrustedPrompt> weak_factory_{this};
};

std::unique_ptr<permissions::PermissionPrompt> Create(
    content::WebContents* contents,
    permissions::PermissionPrompt::Delegate* delegate) {
  if (delegate->GetRequestingOrigin().SchemeIs("melon")) {
    return std::make_unique<TrustedPrompt>(delegate);
  }
  return std::make_unique<ShellPrompt>(contents, delegate);
}

}  // namespace

void SetPermissionObserver(PermissionObserver* observer) {
  g_observer = observer;
}

void InstallPermissionPrompts(content::WebContents* contents) {
  if (auto* manager =
          permissions::PermissionRequestManager::FromWebContents(contents)) {
    manager->set_view_factory_for_testing(base::BindRepeating(&Create));
  }
}

void AskPendingPermissions(content::WebContents* contents) {
  for (const auto& [id, asker] : Askers()) {
    auto it = Pending().find(id);
    if (g_observer && asker.get() == contents && it != Pending().end() && it->second) {
      g_observer->OnPermissionRequest(id, contents, it->second->GetRequestingOrigin().spec(), KindsOf(*it->second));
    }
  }
}

bool PermissionCanAllowOnce(const std::string& id) {
  auto it = Pending().find(id);
  if (it == Pending().end() || !it->second || it->second->Requests().empty()) {
    return false;
  }
  for (const auto& request : it->second->Requests()) {
    auto type = permissions::RequestTypeToContentSettingsType(
        request->request_type());
    if (!type ||
        !permissions::PermissionUtil::DoesSupportTemporaryGrants(*type)) {
      return false;
    }
  }
  return true;
}

bool RespondToPermission(const std::string& id, bool allow, bool once) {
  auto& pending = Pending();
  auto it = pending.find(id);
  if (it == pending.end()) {
    return false;
  }
  base::WeakPtr<permissions::PermissionPrompt::Delegate> weak = it->second;
  once = once && allow && PermissionCanAllowOnce(id);
  // First: answering destroys the prompt, whose destructor would otherwise report it canceled.
  pending.erase(it);
  if (!weak) {
    return false;
  }
  if (once) {
    weak->AcceptThisTime(::PromptOptions(std::monostate{}));
  } else if (allow) {
    weak->Accept(::PromptOptions(std::monostate{}));
  } else {
    weak->Deny(::PromptOptions(std::monostate{}));
  }
  return true;
}

}  // namespace melon
