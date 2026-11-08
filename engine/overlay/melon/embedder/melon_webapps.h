// Copyright 2026 The Melon Authors. Licensed under the Apache License, Version 2.0.
//
// "Install as app" (PWAs) on top of Chrome's own web-app system: manifest fetch + installability, the
// WebApp registry/DB, icon storage, scope matching and uninstall are all Chrome's (WebAppProvider). Mode B has
// no omnibox install icon or Views install dialog, so the shell presents the confirmation and lists/launches
// the installed apps; this file is the thin glue between the two.

#ifndef MELON_EMBEDDER_MELON_WEBAPPS_H_
#define MELON_EMBEDDER_MELON_WEBAPPS_H_

#import <Foundation/Foundation.h>

class Profile;
namespace content {
class WebContents;
}

namespace melon {

// Starts Chrome's install flow for the page in `wc`. `prompt(name, startURL, iconPNG, decide)` is the
// confirmation (call decide(YES/NO) once). `done(appId, error)` fires at the end (error nil on success).
void InstallWebApp(content::WebContents* wc,
                   void (^prompt)(NSString* name, NSString* startURL, NSData* iconPNG, void (^decide)(BOOL)),
                   void (^done)(NSString* appId, NSString* error));

// [{id, name, startURL, scope}] for every installed app in `profile`.
NSArray<NSDictionary*>* ListWebApps(Profile* profile);

// The installed app whose scope contains `url`, or nil.
NSString* WebAppIdForURL(Profile* profile, NSString* url);

void UninstallWebApp(Profile* profile, NSString* appId, void (^done)(BOOL ok));

}  // namespace melon

#endif  // MELON_EMBEDDER_MELON_WEBAPPS_H_
