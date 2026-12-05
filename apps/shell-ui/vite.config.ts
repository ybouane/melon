import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The shell's own UI, served to it from chrome://melon-shell: fixed file names, no inline scripts (WebUI CSP).
export default defineConfig({
  plugins: [react()],
  base: "./",
  build: {
    outDir: "dist",
    target: "es2022",
    modulePreload: { polyfill: false },
    rollupOptions: {
      output: { entryFileNames: "shell.js", chunkFileNames: "[name].js", assetFileNames: "shell.[ext]" },
    },
  },
});
