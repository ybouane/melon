// Copyright 2026 The Melon Authors. GPL-3.0 (engine layer). See melon_autofill_ui.h.

#include "melon/embedder/melon_autofill_ui.h"

#import <Foundation/Foundation.h>

#include <map>
#include <memory>
#include <string>

#include "base/functional/bind.h"
#include "base/memory/weak_ptr.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/sys_string_conversions.h"
#include "chrome/browser/ui/autofill/autofill_bubble_base.h"
#include "chrome/browser/ui/autofill/payments/iban_bubble_controller.h"
#include "chrome/browser/ui/autofill/payments/mandatory_reauth_bubble_controller.h"
#include "chrome/browser/ui/autofill/payments/save_iban_ui.h"
#include "chrome/browser/ui/autofill/payments/save_card_bubble_controller.h"
#include "chrome/browser/ui/autofill/payments/save_card_ui.h"
#include "chrome/browser/ui/autofill/save_address_bubble_controller.h"
#include "chrome/browser/ui/autofill/update_address_bubble_controller.h"
#include "components/autofill/core/browser/data_model/addresses/autofill_profile.h"
#include "components/autofill/core/browser/data_model/payments/credit_card.h"
#include "components/autofill/core/browser/data_model/payments/iban.h"
#include "components/autofill/core/browser/field_types.h"
#include "components/autofill/core/browser/ui/payments/payments_ui_closed_reasons.h"
#include "components/autofill/core/browser/payments/payments_autofill_client.h"

namespace melon {

void (^g_autofillPromptDispatch)(NSString*, NSString*, NSDictionary*) = nil;
void (^g_autofillPromptCanceled)(NSString*) = nil;

namespace {

using autofill::AutofillClient;

int g_counter = 0;

// A prompt the shell is showing. Owns whatever Chrome's view would own (the address controllers; the card
// controller is owned by the WebContents user data) and answers it exactly once.
class MelonAutofillBubble : public autofill::AutofillBubbleBase {
 public:
  // `answer(action, values)` runs once with "accept" / "decline" / "closed" (withdrawn by the engine).
  using Answer = base::RepeatingCallback<void(NSString* action, NSDictionary* values)>;

  // `silent` bubbles (states that have no Melon UI) never reach the shell; the controller still gets a live
  // AutofillBubbleBase to hold (Chrome dereferences the handler's result) and can Hide() it normally.
  MelonAutofillBubble(NSString* kind, NSDictionary* details, Answer answer, bool silent = false)
      : id_("af-" + base::NumberToString(++g_counter)), answer_(std::move(answer)) {
    Registry()[id_] = this;
    if (silent) {
      // nothing to show
    } else if (g_autofillPromptDispatch) {
      g_autofillPromptDispatch(base::SysUTF8ToNSString(id_), kind, details);
    } else {
      // No shell to ask: behave like an ignored bubble.
      answer_.Run(@"closed", nil);
    }
  }
  ~MelonAutofillBubble() override { Registry().erase(id_); }

  // Controller → bubble: shut down, no further action.
  void Hide() override {
    if (answered_) {
      return;
    }
    answered_ = true;
    if (g_autofillPromptCanceled) {
      g_autofillPromptCanceled(base::SysUTF8ToNSString(id_));
    }
    answer_.Run(@"closed", nil);  // runs OnBubbleClosed on the controller, which drops its pointer to us
    delete this;
  }
  bool IsMouseHovered() const override { return false; }

  // Shell → bubble.
  void Respond(NSString* action, NSDictionary* values) {
    if (answered_) {
      return;
    }
    answered_ = true;
    answer_.Run(action, values);
    delete this;
  }

  static std::map<std::string, MelonAutofillBubble*>& Registry() {
    static std::map<std::string, MelonAutofillBubble*> r;
    return r;
  }

 private:
  const std::string id_;
  Answer answer_;
  bool answered_ = false;
};

NSString* S(const std::u16string& s) { return base::SysUTF16ToNSString(s); }

// One-paragraph address summary in the order Chrome's own bubble prints it.
std::u16string AddressSummary(const autofill::AutofillProfile& p) {
  const std::string locale = "en-US";
  std::u16string out;
  auto add = [&](autofill::FieldType t, const char16_t* sep) {
    std::u16string v = p.GetInfo(t, locale);
    if (v.empty()) return;
    if (!out.empty()) out += sep;
    out += v;
  };
  add(autofill::NAME_FULL, u"");
  add(autofill::COMPANY_NAME, u"\n");
  add(autofill::ADDRESS_HOME_STREET_ADDRESS, u"\n");
  add(autofill::ADDRESS_HOME_CITY, u"\n");
  add(autofill::ADDRESS_HOME_STATE, u", ");
  add(autofill::ADDRESS_HOME_ZIP, u" ");
  add(autofill::ADDRESS_HOME_COUNTRY, u"\n");
  add(autofill::EMAIL_ADDRESS, u"\n");
  add(autofill::PHONE_HOME_WHOLE_NUMBER, u"\n");
  return out;
}

}  // namespace

void RespondToAutofillPrompt(const std::string& prompt_id, NSString* action, NSDictionary* values) {
  auto& reg = MelonAutofillBubble::Registry();
  auto it = reg.find(prompt_id);
  if (it != reg.end()) {
    it->second->Respond(action, values);
  }
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveAddressProfileBubble(
    content::WebContents*, std::unique_ptr<autofill::SaveAddressBubbleController> controller, bool) {
  NSDictionary* d = @{
    @"title" : S(controller->GetWindowTitle()),
    @"body" : S(controller->GetBodyText()),
    @"summary" : S(AddressSummary(controller->GetAutofillProfile())),
    @"ok" : S(controller->GetOkButtonLabel()),
    @"cancel" : S(controller->GetNegativeButtonLabel()),
    @"footer" : S(controller->GetFooterMessage()),
  };
  auto* c = controller.get();
  // The bubble owns the controller (like SaveAddressProfileView); keep it alive in the callback.
  auto holder = std::make_shared<std::unique_ptr<autofill::SaveAddressBubbleController>>(std::move(controller));
  return new MelonAutofillBubble(@"address-save", d, base::BindRepeating(
      [](std::shared_ptr<std::unique_ptr<autofill::SaveAddressBubbleController>> h,
         autofill::SaveAddressBubbleController* c, NSString* action, NSDictionary*) {
        if ([action isEqualToString:@"accept"]) {
          c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kAccepted, c->GetAutofillProfile());
        } else if ([action isEqualToString:@"decline"]) {
          c->OnUserDecision(c->GetCancelCallbackValue(), std::nullopt);
        } else {
          c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kIgnored, std::nullopt);
        }
        c->OnBubbleClosed();
      },
      holder, c));
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowUpdateAddressProfileBubble(
    content::WebContents*, std::unique_ptr<autofill::UpdateAddressBubbleController> controller, bool) {
  // The original profile is shown beside the proposed one so the user sees what changes.
  const bool empty_original = AddressSummary(controller->GetOriginalProfile()).empty();
  NSDictionary* d = @{
    @"title" : S(controller->GetWindowTitle(empty_original)),
    @"summary" : S(AddressSummary(controller->GetProfileToSave())),
    @"original" : S(AddressSummary(controller->GetOriginalProfile())),
    @"ok" : S(controller->GetPositiveButtonText(empty_original)),
    @"cancel" : S(controller->GetNegativeButtonText(empty_original)),
    @"footer" : S(controller->GetFooterMessage()),
  };
  auto* c = controller.get();
  auto holder = std::make_shared<std::unique_ptr<autofill::UpdateAddressBubbleController>>(std::move(controller));
  return new MelonAutofillBubble(@"address-update", d, base::BindRepeating(
      [](std::shared_ptr<std::unique_ptr<autofill::UpdateAddressBubbleController>> h,
         autofill::UpdateAddressBubbleController* c, NSString* action, NSDictionary*) {
        if ([action isEqualToString:@"accept"]) {
          c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kAccepted, c->GetProfileToSave());
        } else if ([action isEqualToString:@"decline"]) {
          c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kDeclined, std::nullopt);
        } else {
          c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kIgnored, std::nullopt);
        }
        c->OnBubbleClosed();
      },
      holder, c));
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveCreditCardBubble(
    content::WebContents*, autofill::SaveCardBubbleController* controller, bool) {
  // Only the local save offer is a prompt; "manage cards" / upload states have no Melon UI (no Google Pay).
  const auto type = controller->GetPaymentsBubbleType();
  if (type != autofill::PaymentsBubbleType::kLocalSave && type != autofill::PaymentsBubbleType::kLocalCvcSave) {
    return nullptr;
  }
  const autofill::CreditCard& card = controller->GetCard();
  NSDictionary* d = @{
    @"title" : S(controller->GetWindowTitle()),
    @"body" : S(controller->GetExplanatoryMessage()),
    @"summary" : S(card.NetworkAndLastFourDigits()),
    @"holder" : S(card.GetInfo(autofill::CREDIT_CARD_NAME_FULL, "en-US")),
    @"expiry" : S(card.AbbreviatedExpirationDateForDisplay(/*with_prefix=*/false)),
    @"ok" : S(controller->GetAcceptButtonText()),
    @"cancel" : S(controller->GetDeclineButtonText()),
    @"requestName" : @(controller->ShouldRequestNameFromUser()),
    @"requestExpiry" : @(controller->ShouldRequestExpirationDateFromUser()),
  };
  return new MelonAutofillBubble(@"card-save", d, base::BindRepeating(
      [](autofill::SaveCardBubbleController* c, NSString* action, NSDictionary* values) {
        if ([action isEqualToString:@"accept"]) {
          autofill::payments::PaymentsAutofillClient::UserProvidedCardDetails details;
          if (NSString* n = values[@"name"]) details.cardholder_name = base::SysNSStringToUTF16(n);
          if (NSString* m = values[@"month"]) details.expiration_date_month = base::SysNSStringToUTF16(m);
          if (NSString* y = values[@"year"]) details.expiration_date_year = base::SysNSStringToUTF16(y);
          c->OnSaveButton(details);
          c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kAccepted);
        } else if ([action isEqualToString:@"decline"]) {
          c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kCancelled);
        } else {
          c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kClosed);
        }
      },
      base::Unretained(controller)));
}

namespace {
// A bubble with no Melon UI: Chrome's controllers CHECK/dereference the handler's result, so these states get a
// live no-op bubble (closed through Hide()) rather than nullptr.
template <typename Controller>
autofill::AutofillBubbleBase* SilentBubble(Controller* controller, void (Controller::*on_closed)(autofill::PaymentsUiClosedReason)) {
  return new MelonAutofillBubble(@"silent", @{}, base::BindRepeating(
      [](Controller* c, void (Controller::*fn)(autofill::PaymentsUiClosedReason), NSString*, NSDictionary*) {
        (c->*fn)(autofill::PaymentsUiClosedReason::kClosed);
      },
      base::Unretained(controller), on_closed), /*silent=*/true);
}
}  // namespace

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveCardConfirmationBubble(
    content::WebContents*, autofill::SaveCardBubbleController* controller) {
  // The shell's save card prompt already confirmed the action; no separate toast.
  return SilentBubble<autofill::SaveCardBubbleController>(controller, &autofill::SaveCardBubbleController::OnBubbleClosed);
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveIbanConfirmationBubble(
    content::WebContents*, autofill::IbanBubbleController* controller) {
  return SilentBubble<autofill::IbanBubbleController>(controller, &autofill::IbanBubbleController::OnBubbleClosed);
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowMandatoryReauthBubble(
    content::WebContents*, autofill::MandatoryReauthBubbleController* controller, bool,
    autofill::MandatoryReauthBubbleType) {
  return SilentBubble<autofill::MandatoryReauthBubbleController>(
      controller, &autofill::MandatoryReauthBubbleController::OnBubbleClosed);
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowIbanBubble(
    content::WebContents*, autofill::IbanBubbleController* controller, bool, autofill::IbanBubbleType type) {
  // Only the local save offer has a prompt (upload / manage states need Google Pay).
  if (type != autofill::IbanBubbleType::kLocalSave) {
    return SilentBubble<autofill::IbanBubbleController>(controller, &autofill::IbanBubbleController::OnBubbleClosed);
  }
  NSDictionary* d = @{
    @"title" : S(controller->GetWindowTitle()),
    @"body" : S(controller->GetExplanatoryMessage()),
    @"summary" : S(controller->GetIban().GetIdentifierStringForAutofillDisplay()),
    @"ok" : S(controller->GetAcceptButtonText()),
    @"cancel" : S(controller->GetDeclineButtonText()),
  };
  return new MelonAutofillBubble(@"iban-save", d, base::BindRepeating(
      [](autofill::IbanBubbleController* c, NSString* action, NSDictionary* values) {
        if ([action isEqualToString:@"accept"]) {
          c->OnAcceptButton(base::SysNSStringToUTF16(values[@"nickname"] ?: @""));
          c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kAccepted);
        } else if ([action isEqualToString:@"decline"]) {
          c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kCancelled);
        } else {
          c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kClosed);
        }
      },
      base::Unretained(controller)));
}

}  // namespace melon
