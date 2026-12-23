import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The browser-chrome web UI. In production it's served as a privileged page by
// the embedded engine (ungoogled-chromium fork); in dev it runs here and connects to the Core over WebSocket.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: false },
  build: { outDir: "dist", target: "es2022", sourcemap: process.env.MELON_SOURCEMAPS === "1" },
  // Monaco ships big worker chunks; let Vite handle them.
  worker: { format: "es" },
});
