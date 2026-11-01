// Copyright 2026 The Melon Authors. GPL-3.0 (engine layer).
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

#include <string>

#include "chrome/browser/ui/autofill/autofill_bubble_handler.h"
#include "components/signin/public/base/signin_buildflags.h"


namespace melon {

#ifdef __OBJC__
// Shell hooks. `dispatch(promptId, kind, details)` shows a prompt; kind is "address-save", "address-update"
// or "card-save". `canceled(promptId)` withdraws one the engine closed itself (navigation, tab closed).
extern void (^g_autofillPromptDispatch)(NSString* promptId, NSString* kind, NSDictionary* details);
extern void (^g_autofillPromptCanceled)(NSString* promptId);

// Answer a prompt: action is "accept" or "decline"; `values` carries user-provided card details
// (name / month / year) when the prompt asked for them.
void RespondToAutofillPrompt(const std::string& prompt_id, NSString* action, NSDictionary* values);
#endif  // __OBJC__

class MelonAutofillBubbleHandler : public autofill::AutofillBubbleHandler {
 public:
  MelonAutofillBubbleHandler() = default;

  autofill::AutofillBubbleBase* ShowSaveCreditCardBubble(content::WebContents* wc,
                                                         autofill::SaveCardBubbleController* controller,
                                                         bool is_user_gesture) override;
  autofill::AutofillBubbleBase* ShowIbanBubble(content::WebContents*, autofill::IbanBubbleController*, bool,
                                               autofill::IbanBubbleType) override { return nullptr; }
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
                                                          autofill::MandatoryReauthBubbleType) override {
    return nullptr;
  }
  autofill::AutofillBubbleBase* ShowSaveCardConfirmationBubble(content::WebContents*,
                                                               autofill::SaveCardBubbleController*) override;
  autofill::AutofillBubbleBase* ShowSaveIbanConfirmationBubble(content::WebContents*,
                                                               autofill::IbanBubbleController*) override {
    return nullptr;
  }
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
};

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_AUTOFILL_UI_H_
