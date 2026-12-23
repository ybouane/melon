// Embeds engine/overlay/melon/desktop_shell/shell/element_shot.js (Screenshot ▸ Element, in the page) in the macOS
// shell and the Windows/Linux shell. Run after editing it.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = "engine/overlay/melon/desktop_shell/shell";
const js = readFileSync(join(root, dir, "element_shot.js"), "utf8")
  .split("\n")
  .filter((line) => !/^\s*\/\//.test(line))
  .join("\n")
  .trim();
const note = "Generated from element_shot.js by tooling/gen-element-shot.mjs. Don't edit.";

writeFileSync(
  join(root, dir, "element_shot_script.h"),
  `// ${note}
#ifndef MELON_DESKTOP_SHELL_SHELL_ELEMENT_SHOT_SCRIPT_H_
#define MELON_DESKTOP_SHELL_SHELL_ELEMENT_SHOT_SCRIPT_H_

namespace melon {

inline constexpr char16_t kElementShotScript[] = uR"JS(${js})JS";

}  // namespace melon

#endif  // MELON_DESKTOP_SHELL_SHELL_ELEMENT_SHOT_SCRIPT_H_
`,
);
writeFileSync(join(root, "macos/Sources/Melon/Browser/ElementShotScript.swift"), `// ${note}\nlet elementShotScript = #"""\n${js}\n"""#\n`);
