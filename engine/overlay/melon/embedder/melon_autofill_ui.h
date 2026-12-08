// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// Native presentation of Chrome's autofill "save" prompts (new address, update address, save card). Chrome's
// own bubbles are Views anchored to a Browser toolbar, which Mode B doesn't have; everything behind them —
// the AddressBubblesController / SaveCardBubbleController, the personal-data manager, the profile/card
// import logic, OSCrypt-encrypted card storage, chrome://settings/addresses|payments — is Chrome's and is
// reused unchanged. Only the bubble *view* (an AutofillBubbleBase) is ours: it forwards the controller's
// text to the Swift shell and relays the user's decision straight back to the controller.

#ifndef MELON_EMBEDDER_MELON_AUTOFILL_UI_H_
#define MELON_EMBEDDER_MELON_AUTOFILL_UI_H_

#ifdef __OBJC__
#import <Foundation/Foundation.h>
#endif

#include <memory>
#include <optional>
#include <string>

#ifndef __OBJC__
#include "base/functional/callback.h"
#include "base/values.h"
#endif

#include "chrome/browser/ui/autofill/autofill_bubble_handler.h"
#include "components/signin/public/base/signin_buildflags.h"
#include "ui/base/unowned_user_data/scoped_unowned_user_data.h"
#include "ui/base/unowned_user_data/unowned_user_data_host.h"


namespace melon {

#ifdef __OBJC__
// Shell hooks. `dispatch(promptId, kind, details)` shows a prompt; kind is "address-save", "address-update"
// or "card-save". `canceled(promptId)` withdraws one the engine closed itself (navigation, tab closed).
extern void (^g_autofillPromptDispatch)(NSString* promptId, NSString* kind, NSDictionary* details);
extern void (^g_autofillPromptCanceled)(NSString* promptId);

// Answer a prompt: action is "accept" or "decline"; `values` carries user-provided card details
// (name / month / year) when the prompt asked for them.
void RespondToAutofillPrompt(const std::string& prompt_id, NSString* action, NSDictionary* values);
#else  // !__OBJC__ (Windows and Linux: the shell UI is a web page, so the prompt travels as a JSON-like dictionary)
// `dispatch(contents, promptId, kind, details)` shows a prompt for the page in `contents`; `canceled(promptId)` withdraws
// one the engine closed itself. Set once by the desktop shell.
using AutofillPromptDispatch =
    base::RepeatingCallback<void(content::WebContents*, const std::string&, const std::string&, base::DictValue)>;
void SetAutofillPromptObserver(AutofillPromptDispatch dispatch, base::RepeatingCallback<void(const std::string&)> canceled);
// Answer a prompt: action is "accept", "decline" or "closed"; `values` carries name / month / year / nickname.
void RespondToAutofillPrompt(const std::string& prompt_id, const std::string& action, const base::DictValue& values);
#endif  // __OBJC__

class MelonAutofillBubbleHandler : public autofill::AutofillBubbleHandler {
 public:
  MelonAutofillBubbleHandler() = default;

  // Chrome's SaveCardBubbleController (and the offer/IBAN controllers) find their handler through the window's
  // UnownedUserDataHost — BrowserView registers itself there — not through BrowserWindow::GetAutofillBubbleHandler().
  // Without this registration a card save is dropped silently ("no handler"), so the stub window registers its
  // handler with the host Browser exactly like BrowserView does.
  void RegisterWith(ui::UnownedUserDataHost& host) { scoped_.emplace(host, *this); }

  autofill::AutofillBubbleBase* ShowSaveCreditCardBubble(content::WebContents* wc,
                                                         autofill::SaveCardBubbleController* controller,
                                                         bool is_user_gesture) override;
  autofill::AutofillBubbleBase* ShowIbanBubble(content::WebContents*, autofill::IbanBubbleController* controller,
                                               bool, autofill::IbanBubbleType type) override;
  autofill::AutofillBubbleBase* ShowOfferNotificationBubble(content::WebContents*,
                                                            autofill::OfferNotificationBubbleController*,
                                                            bool) override { return nullptr; }
  autofill::AutofillBubbleBase* ShowSaveAutofillAiDataBubble(content::WebContents*,
                                                             autofill::AutofillAiImportDataController*) override {
    return nullptr;
  }
  autofill::AutofillBubbleBase* ShowAutofillAiLocalSaveNotification(
      content::WebContents*, autofill::AutofillAiImportDataController*) override { return nullptr; }
  autofill::AutofillBubbleBase* ShowSaveAddressProfileBubble(
      content::WebContents* wc,
      std::unique_ptr<autofill::SaveAddressBubbleController> controller,
      bool is_user_gesture) override;
#if BUILDFLAG(ENABLE_DICE_SUPPORT)
  autofill::AutofillBubbleBase* ShowAddressSignInPromo(content::WebContents*,
                                                       const autofill::AutofillProfile&) override {
    return nullptr;  // No Google sign-in in Melon.
  }
#endif
  autofill::AutofillBubbleBase* ShowUpdateAddressProfileBubble(
      content::WebContents* wc,
      std::unique_ptr<autofill::UpdateAddressBubbleController> controller,
      bool is_user_gesture) override;
  autofill::AutofillBubbleBase* ShowFilledCardInformationBubble(
      content::WebContents*, autofill::FilledCardInformationBubbleController*, bool) override { return nullptr; }
  autofill::AutofillBubbleBase* ShowVirtualCardEnrollBubble(
      content::WebContents*, autofill::VirtualCardEnrollBubbleController*, bool) override { return nullptr; }
  autofill::AutofillBubbleBase* ShowVirtualCardEnrollConfirmationBubble(
      content::WebContents*, autofill::VirtualCardEnrollBubbleController*) override { return nullptr; }
  autofill::AutofillBubbleBase* ShowMandatoryReauthBubble(content::WebContents*,
                                                          autofill::MandatoryReauthBubbleController*, bool,
                                                          autofill::MandatoryReauthBubbleType) override;
  autofill::AutofillBubbleBase* ShowSaveCardConfirmationBubble(content::WebContents*,
                                                               autofill::SaveCardBubbleController*) override;
  autofill::AutofillBubbleBase* ShowSaveIbanConfirmationBubble(content::WebContents*,
                                                               autofill::IbanBubbleController*) override;
  autofill::AutofillBubbleBase* ShowOmniboxAutofillBubble(content::WebContents*,
                                                          autofill::OmniboxAutofillBubbleController*) override {
    return nullptr;
  }
  autofill::AutofillBubbleBase* ShowPaymentsChurnedUsersBubble(
      content::WebContents*, autofill::PaymentsChurnedUsersBubbleController*, bool) override { return nullptr; }
  autofill::AutofillBubbleBase* ShowPaymentsChurnedUsersConfirmationBubble(
      content::WebContents*, autofill::PaymentsChurnedUsersBubbleController*) override { return nullptr; }
  autofill::AutofillBubbleBase* ShowWalletReminderNoticeBubble(
      content::WebContents*, autofill::WalletReminderNoticeBubbleController*, bool) override { return nullptr; }

 private:
  std::optional<ui::ScopedUnownedUserData<autofill::AutofillBubbleHandler>> scoped_;
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_AUTOFILL_UI_H_
