import { defineConfig } from "vite";
// Dev-only: serves the pane driver (bench/paneTest.html) and the OCR and speech benches.
export default defineConfig({
  root: ".",
  server: {
    port: 5199,
    strictPort: true,
    proxy: { "/models": { target: "http://127.0.0.1:8768", rewrite: (p) => p.replace(/^\/models\/([^/]+)\//, "/$1/1/") }, "/clip": { target: "http://127.0.0.1:8767", rewrite: (p) => p.replace("/clip/", "/") + ".mp4" } },
  },
  optimizeDeps: { entries: ["bench/paneTest.html", "bench/ocrTest.html", "bench/whisperTest.html"] },
});
