// The app bundle's side of the translations (docs/I18N.md): copies the catalogs into Resources/i18n and writes each
// language's InfoPlist.strings, the text macOS shows in its own permission dialogs.
//   node tooling/l10n-plist.mjs <App>.app
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const app = process.argv[2];
const locales = join(dirname(fileURLToPath(import.meta.url)), "../packages/i18n/locales");
const resources = join(app, "Contents/Resources");
const info = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")]));
const usage = Object.entries(info).filter(([key]) => key.endsWith("UsageDescription"));

mkdirSync(join(resources, "i18n"), { recursive: true });
for (const language of info.CFBundleLocalizations) {
  const file = join(locales, `${language}.json`);
  const catalog = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  if (existsSync(file)) writeFileSync(join(resources, "i18n", `${language}.json`), JSON.stringify(catalog));
  mkdirSync(join(resources, `${language}.lproj`), { recursive: true });
  const lines = usage.filter(([, text]) => catalog[text]).map(([key, text]) => `${JSON.stringify(key)} = ${JSON.stringify(catalog[text])};\n`);
  writeFileSync(join(resources, `${language}.lproj`, "InfoPlist.strings"), lines.join(""));
}
