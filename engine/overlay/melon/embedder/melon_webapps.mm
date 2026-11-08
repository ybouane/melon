// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.

#include "melon/embedder/melon_webapps.h"

#include <memory>
#include <utility>

#include "base/functional/bind.h"
#include "base/strings/sys_string_conversions.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/web_applications/model/web_app_icon_types.h"
#include "chrome/browser/web_applications/web_app_command_scheduler.h"
#include "chrome/browser/web_applications/web_app_install_info.h"
#include "chrome/browser/web_applications/web_app_install_params.h"
#include "chrome/browser/web_applications/web_app_provider.h"
#include "chrome/browser/web_applications/web_app_registrar.h"
#include "chrome/browser/web_applications/web_app_filter.h"
#include "components/webapps/browser/installable/installable_metrics.h"
#include "components/webapps/browser/install_result_code.h"
#include "components/webapps/browser/uninstall_result_code.h"
#include "content/public/browser/web_contents.h"
#include "third_party/skia/include/core/SkBitmap.h"
#include "ui/gfx/codec/png_codec.h"
#include "url/gurl.h"

namespace melon {

namespace {

NSData* LargestIconPNG(const web_app::IconBitmaps& icons) {
  const SkBitmap* best = nullptr;
  for (const auto& [size, bitmap] : icons.any) {
    if (!best || size > best->width()) {
      best = &bitmap;
    }
  }
  if (!best || best->drawsNothing()) {
    return nil;
  }
  std::optional<std::vector<uint8_t>> png = gfx::PNGCodec::EncodeBGRASkBitmap(*best, /*discard_transparency=*/false);
  return png ? [NSData dataWithBytes:png->data() length:png->size()] : nil;
}

}  // namespace

void InstallWebApp(content::WebContents* wc,
                   void (^prompt)(NSString*, NSString*, NSData*, void (^)(BOOL)),
                   void (^done)(NSString*, NSString*)) {
  Profile* profile = Profile::FromBrowserContext(wc->GetBrowserContext());
  web_app::WebAppProvider* provider = web_app::WebAppProvider::GetForWebApps(profile);
  if (!provider) {
    done(nil, @"Web apps are unavailable in this profile.");
    return;
  }
  auto prompt_block = [prompt copy];
  auto done_block = [done copy];
  // Chrome's dialog hook: instead of the Views install dialog, ask the shell and feed the answer back.
  web_app::WebAppInstallDialogCallback dialog = base::BindOnce(
      [](void (^prompt)(NSString*, NSString*, NSData*, void (^)(BOOL)),
         base::WeakPtr<web_app::WebAppScreenshotFetcher>, content::WebContents*,
         std::unique_ptr<web_app::WebAppInstallInfo> info,
         web_app::WebAppInstallationAcceptanceCallback acceptance) {
        NSString* name = base::SysUTF16ToNSString(info->title.value());
        NSString* url = base::SysUTF8ToNSString(info->start_url().spec());
        NSData* png = LargestIconPNG(info->icon_bitmaps);
        // Shared across the (single-shot) decision block.
        auto state = std::make_shared<std::pair<web_app::WebAppInstallationAcceptanceCallback,
                                                std::unique_ptr<web_app::WebAppInstallInfo>>>(
            std::move(acceptance), std::move(info));
        prompt(name, url, png, ^(BOOL accept) {
          if (!state->first) {
            return;
          }
          auto cb = std::move(state->first);
          std::move(cb).Run(accept, accept ? std::move(state->second) : nullptr,
                            base::BindOnce([](bool, base::OnceClosure) {}));  // no app window to reparent into
        });
      },
      prompt_block);
  provider->scheduler().FetchManifestAndInstall(
      webapps::WebappInstallSource::MENU_BROWSER_TAB, wc->GetWeakPtr(), std::move(dialog),
      base::BindOnce(
          [](void (^done)(NSString*, NSString*), const webapps::AppId& app_id, webapps::InstallResultCode code) {
            if (webapps::IsSuccess(code)) {
              done(base::SysUTF8ToNSString(app_id), nil);
            } else if (code == webapps::InstallResultCode::kUserInstallDeclined) {
              done(nil, @"cancelled");
            } else {
              done(nil, [NSString stringWithFormat:@"Install failed (%d).", static_cast<int>(code)]);
            }
          },
          done_block),
      web_app::FallbackBehavior::kUseFallbackInfoWhenNotInstallable);
}

NSArray<NSDictionary*>* ListWebApps(Profile* profile) {
  web_app::WebAppProvider* provider = web_app::WebAppProvider::GetForWebApps(profile);
  NSMutableArray* out = [NSMutableArray array];
  if (!provider) {
    return out;
  }
  const web_app::WebAppRegistrar& reg = provider->registrar_unsafe();
  for (const webapps::AppId& id : reg.GetAppIds()) {
    [out addObject:@{
      @"id" : base::SysUTF8ToNSString(id),
      @"name" : base::SysUTF8ToNSString(reg.GetAppShortName(id)),
      @"startURL" : base::SysUTF8ToNSString(reg.GetAppStartUrl(id).spec()),
      @"scope" : base::SysUTF8ToNSString(reg.GetAppScope(id).spec()),
    }];
  }
  return out;
}

NSString* WebAppIdForURL(Profile* profile, NSString* url) {
  web_app::WebAppProvider* provider = web_app::WebAppProvider::GetForWebApps(profile);
  if (!provider) {
    return nil;
  }
  std::optional<webapps::AppId> id = provider->registrar_unsafe().FindBestAppWithUrlInScope(
      GURL(base::SysNSStringToUTF8(url)), web_app::WebAppFilter::InstalledByUser());
  return id ? base::SysUTF8ToNSString(*id) : nil;
}

void UninstallWebApp(Profile* profile, NSString* appId, void (^done)(BOOL)) {
  web_app::WebAppProvider* provider = web_app::WebAppProvider::GetForWebApps(profile);
  if (!provider) {
    done(NO);
    return;
  }
  auto done_block = [done copy];
  provider->scheduler().RemoveUserUninstallableManagements(
      base::SysNSStringToUTF8(appId), webapps::WebappUninstallSource::kAppsPage,
      base::BindOnce([](void (^done)(BOOL), webapps::UninstallResultCode code) {
        done(webapps::UninstallSucceeded(code));
      }, done_block));
}

}  // namespace melon
