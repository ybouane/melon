import react from "@vitejs/plugin-react";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

/** The catalogs as files beside the UI (shell_ui/locales/), for the shell's native text. */
function localeFiles(): Plugin {
  const dir = fileURLToPath(new URL("../../packages/i18n/locales", import.meta.url));
  return {
    name: "melon-locale-files",
    generateBundle() {
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        if (name.endsWith(".json")) this.emitFile({ type: "asset", fileName: `locales/${name}`, source: readFileSync(`${dir}/${name}`, "utf8") });
      }
    },
  };
}

// The shell's own UI, served to it from chrome://melon-shell: fixed file names, no inline scripts (WebUI CSP).
export default defineConfig({
  plugins: [react(), localeFiles()],
  base: "./",
  build: {
    outDir: "dist",
    target: "es2022",
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: { entryFileNames: "shell.js", chunkFileNames: "chunk-[name].js", assetFileNames: "shell.[ext]" },
    },
  },
});
