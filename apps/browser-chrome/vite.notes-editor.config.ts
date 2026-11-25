import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import { fileURLToPath } from "node:url";

/**
 * The standalone note editor for Melon Mobile (docs/NOTES.md §7.2): `npm run build:notes-editor` writes ONE
 * self-contained `dist-notes-editor/index.html` (scripts and styles inlined, no network, works from file://).
 */
function inlineIntoHtml(): Plugin {
  return {
    name: "melon-inline-into-html",
    enforce: "post",
    generateBundle(_opts, bundle) {
      const html = Object.values(bundle).find((f) => f.type === "asset" && f.fileName.endsWith(".html"));
      if (!html || html.type !== "asset") return;
      let src = String(html.source);
      for (const [name, file] of Object.entries(bundle)) {
        if (file.type === "chunk" && file.isEntry) {
          const code = file.code.replace(/<\/script/gi, "<\\/script");
          src = src.replace(
            new RegExp(`<script type="module"[^>]*src="[^"]*${escape(name)}"[^>]*></script>`),
            () => `<script type="module">${code}</script>`,
          );
          delete bundle[name];
        } else if (file.type === "asset" && name.endsWith(".css")) {
          src = src.replace(
            new RegExp(`<link rel="stylesheet"[^>]*href="[^"]*${escape(name)}"[^>]*>`),
            () => `<style>${String(file.source)}</style>`,
          );
          delete bundle[name];
        }
      }
      html.source = src;
    },
  };
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export default defineConfig({
  root: fileURLToPath(new URL("./src/notes/mobile", import.meta.url)),
  base: "./",
  publicDir: false,
  plugins: [react(), inlineIntoHtml()],
  build: {
    outDir: fileURLToPath(new URL("./dist-notes-editor", import.meta.url)),
    emptyOutDir: true,
    target: ["es2020", "safari15"],
    sourcemap: false,
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    modulePreload: false,
    chunkSizeWarningLimit: 5000,
    rollupOptions: { output: { inlineDynamicImports: true } },
  },
});
