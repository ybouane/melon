// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// The Windows / Linux half of melon_autofill_ui.mm: Chrome's autofill controllers decide, store and merge; the shell UI
// shows the save prompts as cards (Browser/AutofillPrompts.swift on macOS) and relays the answer to the controller.

#include "melon/embedder/melon_autofill_ui.h"

#include <map>
#include <memory>
#include <string>

#include "base/functional/bind.h"
#include "base/functional/callback.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/values.h"
#include "chrome/browser/ui/autofill/autofill_bubble_base.h"
#include "chrome/browser/ui/autofill/payments/iban_bubble_controller.h"
#include "chrome/browser/ui/autofill/payments/mandatory_reauth_bubble_controller.h"
#include "chrome/browser/ui/autofill/payments/save_card_bubble_controller.h"
#include "chrome/browser/ui/autofill/payments/save_card_ui.h"
#include "chrome/browser/ui/autofill/payments/save_iban_ui.h"
#include "chrome/browser/ui/autofill/save_address_bubble_controller.h"
#include "chrome/browser/ui/autofill/update_address_bubble_controller.h"
#include "components/autofill/core/browser/data_model/addresses/autofill_profile.h"
#include "components/autofill/core/browser/data_model/payments/credit_card.h"
#include "components/autofill/core/browser/data_model/payments/iban.h"
#include "components/autofill/core/browser/field_types.h"
#include "components/autofill/core/browser/payments/payments_autofill_client.h"
#include "components/autofill/core/browser/ui/payments/payments_ui_closed_reasons.h"

namespace melon {

namespace {

using autofill::AutofillClient;

int g_counter = 0;

AutofillPromptDispatch& Dispatch() {
  static AutofillPromptDispatch d;
  return d;
}
base::RepeatingCallback<void(const std::string&)>& Canceled() {
  static base::RepeatingCallback<void(const std::string&)> c;
  return c;
}

// A prompt the shell is showing; answers the controller exactly once.
class MelonAutofillBubble : public autofill::AutofillBubbleBase {
 public:
  using Answer = base::RepeatingCallback<void(const std::string& action, const base::DictValue& values)>;

  MelonAutofillBubble(content::WebContents* contents,
                      const std::string& kind,
                      base::DictValue details,
                      Answer answer,
                      bool silent = false)
      : id_("af-" + base::NumberToString(++g_counter)), answer_(std::move(answer)) {
    Registry()[id_] = this;
    if (silent) {
      // nothing to show
    } else if (Dispatch()) {
      Dispatch().Run(contents, id_, kind, std::move(details));
    } else {
      answer_.Run("closed", base::DictValue());
    }
  }
  ~MelonAutofillBubble() override { Registry().erase(id_); }

  void Hide() override {
    if (answered_) {
      return;
    }
    answered_ = true;
    if (Canceled()) {
      Canceled().Run(id_);
    }
    answer_.Run("closed", base::DictValue());
    delete this;
  }
  bool IsMouseHovered() const override { return false; }

  void Respond(const std::string& action, const base::DictValue& values) {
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

std::string S(const std::u16string& s) {
  return base::UTF16ToUTF8(s);
}

std::u16string Value(const base::DictValue& values, const char* key) {
  const std::string* v = values.FindString(key);
  return v ? base::UTF8ToUTF16(*v) : std::u16string();
}

// One-paragraph address summary in the order Chrome's own bubble prints it.
std::u16string AddressSummary(const autofill::AutofillProfile& p) {
  const std::string locale = "en-US";
  std::u16string out;
  auto add = [&](autofill::FieldType t, const char16_t* sep) {
    std::u16string v = p.GetInfo(t, locale);
    if (v.empty()) {
      return;
    }
    if (!out.empty()) {
      out += sep;
    }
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

// A bubble with no Melon UI: Chrome's controllers dereference the handler's result, so these states get a live no-op
// bubble (closed through Hide()) rather than nullptr.
template <typename Controller>
autofill::AutofillBubbleBase* SilentBubble(Controller* controller,
                                           void (Controller::*on_closed)(autofill::PaymentsUiClosedReason)) {
  return new MelonAutofillBubble(
      nullptr, "silent", base::DictValue(),
      base::BindRepeating(
          [](Controller* c, void (Controller::*fn)(autofill::PaymentsUiClosedReason), const std::string&,
             const base::DictValue&) { (c->*fn)(autofill::PaymentsUiClosedReason::kClosed); },
          base::Unretained(controller), on_closed),
      /*silent=*/true);
}

}  // namespace

void SetAutofillPromptObserver(AutofillPromptDispatch dispatch,
                               base::RepeatingCallback<void(const std::string&)> canceled) {
  Dispatch() = std::move(dispatch);
  Canceled() = std::move(canceled);
}

void RespondToAutofillPrompt(const std::string& prompt_id, const std::string& action, const base::DictValue& values) {
  auto& reg = MelonAutofillBubble::Registry();
  auto it = reg.find(prompt_id);
  if (it != reg.end()) {
    it->second->Respond(action, values);
  }
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveAddressProfileBubble(
    content::WebContents* wc,
    std::unique_ptr<autofill::SaveAddressBubbleController> controller,
    bool) {
  base::DictValue d;
  d.Set("title", S(controller->GetWindowTitle()));
  d.Set("body", S(controller->GetBodyText()));
  d.Set("summary", S(AddressSummary(controller->GetAutofillProfile())));
  d.Set("ok", S(controller->GetOkButtonLabel()));
  d.Set("cancel", S(controller->GetNegativeButtonLabel()));
  d.Set("footer", S(controller->GetFooterMessage()));
  auto* c = controller.get();
  auto holder = std::make_shared<std::unique_ptr<autofill::SaveAddressBubbleController>>(std::move(controller));
  return new MelonAutofillBubble(
      wc, "address-save", std::move(d),
      base::BindRepeating(
          [](std::shared_ptr<std::unique_ptr<autofill::SaveAddressBubbleController>> h,
             autofill::SaveAddressBubbleController* c, const std::string& action, const base::DictValue&) {
            if (action == "accept") {
              c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kAccepted, c->GetAutofillProfile());
            } else if (action == "decline") {
              c->OnUserDecision(c->GetCancelCallbackValue(), std::nullopt);
            } else {
              c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kIgnored, std::nullopt);
            }
            c->OnBubbleClosed();
          },
          holder, c));
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowUpdateAddressProfileBubble(
    content::WebContents* wc,
    std::unique_ptr<autofill::UpdateAddressBubbleController> controller,
    bool) {
  const bool empty_original = AddressSummary(controller->GetOriginalProfile()).empty();
  base::DictValue d;
  d.Set("title", S(controller->GetWindowTitle(empty_original)));
  d.Set("summary", S(AddressSummary(controller->GetProfileToSave())));
  d.Set("original", S(AddressSummary(controller->GetOriginalProfile())));
  d.Set("ok", S(controller->GetPositiveButtonText(empty_original)));
  d.Set("cancel", S(controller->GetNegativeButtonText(empty_original)));
  d.Set("footer", S(controller->GetFooterMessage()));
  auto* c = controller.get();
  auto holder = std::make_shared<std::unique_ptr<autofill::UpdateAddressBubbleController>>(std::move(controller));
  return new MelonAutofillBubble(
      wc, "address-update", std::move(d),
      base::BindRepeating(
          [](std::shared_ptr<std::unique_ptr<autofill::UpdateAddressBubbleController>> h,
             autofill::UpdateAddressBubbleController* c, const std::string& action, const base::DictValue&) {
            if (action == "accept") {
              c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kAccepted, c->GetProfileToSave());
            } else if (action == "decline") {
              c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kDeclined, std::nullopt);
            } else {
              c->OnUserDecision(AutofillClient::AddressPromptUserDecision::kIgnored, std::nullopt);
            }
            c->OnBubbleClosed();
          },
          holder, c));
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveCreditCardBubble(
    content::WebContents* wc,
    autofill::SaveCardBubbleController* controller,
    bool) {
  // Only the local save offer is a prompt; "manage cards" / upload states have no Melon UI (no Google Pay).
  const auto type = controller->GetPaymentsBubbleType();
  if (type != autofill::PaymentsBubbleType::kLocalSave && type != autofill::PaymentsBubbleType::kLocalCvcSave) {
    return nullptr;
  }
  const autofill::CreditCard& card = controller->GetCard();
  base::DictValue d;
  d.Set("title", S(controller->GetWindowTitle()));
  d.Set("body", S(controller->GetExplanatoryMessage()));
  d.Set("summary", S(card.NetworkAndLastFourDigits()));
  d.Set("holder", S(card.GetInfo(autofill::CREDIT_CARD_NAME_FULL, "en-US")));
  d.Set("expiry", S(card.AbbreviatedExpirationDateForDisplay(/*with_prefix=*/false)));
  d.Set("ok", S(controller->GetAcceptButtonText()));
  d.Set("cancel", S(controller->GetDeclineButtonText()));
  d.Set("requestName", controller->ShouldRequestNameFromUser());
  d.Set("requestExpiry", controller->ShouldRequestExpirationDateFromUser());
  return new MelonAutofillBubble(
      wc, "card-save", std::move(d),
      base::BindRepeating(
          [](autofill::SaveCardBubbleController* c, const std::string& action, const base::DictValue& values) {
            if (action == "accept") {
              autofill::payments::PaymentsAutofillClient::UserProvidedCardDetails details;
              if (values.FindString("name")) {
                details.cardholder_name = Value(values, "name");
              }
              if (values.FindString("month")) {
                details.expiration_date_month = Value(values, "month");
              }
              if (values.FindString("year")) {
                details.expiration_date_year = Value(values, "year");
              }
              c->OnSaveButton(details);
              c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kAccepted);
            } else if (action == "decline") {
              c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kCancelled);
            } else {
              c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kClosed);
            }
          },
          base::Unretained(controller)));
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveCardConfirmationBubble(
    content::WebContents*,
    autofill::SaveCardBubbleController* controller) {
  return SilentBubble<autofill::SaveCardBubbleController>(controller,
                                                          &autofill::SaveCardBubbleController::OnBubbleClosed);
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowSaveIbanConfirmationBubble(
    content::WebContents*,
    autofill::IbanBubbleController* controller) {
  return SilentBubble<autofill::IbanBubbleController>(controller, &autofill::IbanBubbleController::OnBubbleClosed);
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowMandatoryReauthBubble(
    content::WebContents*,
    autofill::MandatoryReauthBubbleController* controller,
    bool,
    autofill::MandatoryReauthBubbleType) {
  return SilentBubble<autofill::MandatoryReauthBubbleController>(
      controller, &autofill::MandatoryReauthBubbleController::OnBubbleClosed);
}

autofill::AutofillBubbleBase* MelonAutofillBubbleHandler::ShowIbanBubble(content::WebContents* wc,
                                                                         autofill::IbanBubbleController* controller,
                                                                         bool,
                                                                         autofill::IbanBubbleType type) {
  if (type != autofill::IbanBubbleType::kLocalSave) {
    return SilentBubble<autofill::IbanBubbleController>(controller, &autofill::IbanBubbleController::OnBubbleClosed);
  }
  base::DictValue d;
  d.Set("title", S(controller->GetWindowTitle()));
  d.Set("body", S(controller->GetExplanatoryMessage()));
  d.Set("summary", S(controller->GetIban().GetIdentifierStringForAutofillDisplay()));
  d.Set("ok", S(controller->GetAcceptButtonText()));
  d.Set("cancel", S(controller->GetDeclineButtonText()));
  return new MelonAutofillBubble(
      wc, "iban-save", std::move(d),
      base::BindRepeating(
          [](autofill::IbanBubbleController* c, const std::string& action, const base::DictValue& values) {
            if (action == "accept") {
              c->OnAcceptButton(Value(values, "nickname"));
              c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kAccepted);
            } else if (action == "decline") {
              c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kCancelled);
            } else {
              c->OnBubbleClosed(autofill::PaymentsUiClosedReason::kClosed);
            }
          },
          base::Unretained(controller)));
}

}  // namespace melon
