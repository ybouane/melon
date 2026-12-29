// The shell's translations (docs/I18N.md) for the engine's own native menus and dialogs: the same catalogs in the app's
// Resources/i18n, in the language the shell resolved (MELON_LANGUAGE). The English text is the key.
#ifndef MELON_EMBEDDER_MELON_L10N_H_
#define MELON_EMBEDDER_MELON_L10N_H_

#import <Foundation/Foundation.h>

#include <stdlib.h>

inline NSDictionary* MelonCatalog() {
  static NSDictionary* catalog = [] {
    const char* language = getenv("MELON_LANGUAGE");
    NSString* dir = NSProcessInfo.processInfo.environment[@"MELON_I18N_DIR"]
                        ?: [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"i18n"];
    NSString* file = [dir stringByAppendingPathComponent:[NSString stringWithFormat:@"%s.json", language ?: "en"]];
    NSData* data = [NSData dataWithContentsOfFile:file];
    id json = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
    return [json isKindOfClass:NSDictionary.class] ? (NSDictionary*)json : @{};
  }();
  return catalog;
}

inline NSString* MelonL(NSString* english) {
  id found = MelonCatalog()[english];
  return [found isKindOfClass:NSString.class] ? (NSString*)found : english;
}

// MelonL with `{name}` placeholders.
inline NSString* MelonL(NSString* english, NSDictionary<NSString*, NSString*>* vars) {
  NSMutableString* out = [NSMutableString stringWithString:MelonL(english)];
  // Values are marked first, so one holding another name's braces is left as it is.
  for (NSString* name in vars) {
    [out replaceOccurrencesOfString:[NSString stringWithFormat:@"{%@}", name]
                         withString:[NSString stringWithFormat:@"\x01%@\x01", name]
                            options:NSLiteralSearch
                              range:NSMakeRange(0, out.length)];
  }
  for (NSString* name in vars) {
    [out replaceOccurrencesOfString:[NSString stringWithFormat:@"\x01%@\x01", name]
                         withString:vars[name]
                            options:NSLiteralSearch
                              range:NSMakeRange(0, out.length)];
  }
  return out;
}

#endif  // MELON_EMBEDDER_MELON_L10N_H_
