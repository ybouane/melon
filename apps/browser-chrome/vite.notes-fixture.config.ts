import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// The Notes pane against a mocked Core (src/notes/fixture): for screenshots and UI work.
// `npx vite -c vite.notes-fixture.config.ts` (dev) or `npx vite build -c vite.notes-fixture.config.ts`; never shipped.
const root = fileURLToPath(new URL("./src/notes/fixture", import.meta.url));
export default defineConfig({
  root,
  publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  plugins: [react()],
  server: { port: 5199, strictPort: false },
  build: {
    outDir: process.env.FIXTURE_OUT ?? "/tmp/melon-notes-fixture",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
});
