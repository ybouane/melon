import { test } from "node:test";
import assert from "node:assert/strict";
import { pickLanguage, setLanguage, t, tn } from "../src/index.js";

test("picks the first language Melon speaks", () => {
  assert.equal(pickLanguage(["nl-BE", "fr-BE", "en-US"]), "fr");
  assert.equal(pickLanguage(["zh-Hant-TW", "ja-JP"]), "ja");
  assert.equal(pickLanguage(["zh-CN"]), "zh-Hans");
  assert.equal(pickLanguage(["pt-PT"]), "pt-BR");
  assert.equal(pickLanguage(["sv"]), "en");
});

test("fills placeholders and falls back to English", () => {
  setLanguage("fr", { "Open {name}": "Ouvrir {name}" });
  assert.equal(t("Open {name}", { name: "A" }), "Ouvrir A");
  assert.equal(t("Close"), "Close");
});

test("uses the language's plural forms", () => {
  setLanguage("ru", { "{count} tabs": { one: "{count} вкладка", few: "{count} вкладки", many: "{count} вкладок" } });
  assert.deepEqual([1, 3, 5].map((n) => tn(n, "{count} tab", "{count} tabs")), ["1 вкладка", "3 вкладки", "5 вкладок"]);
  setLanguage("en");
  assert.equal(tn(1, "{count} tab", "{count} tabs"), "1 tab");
});
