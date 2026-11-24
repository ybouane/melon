import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { fileURLToPath } from "node:url";

// The agent pane against fixture threads and a mocked Core (src/panes/agents/fixture): for screenshots and UI work.
// `npx vite build -c vite.fixture.config.ts` then serve the output; never part of the shipped bundle.
const root = fileURLToPath(new URL("./src/panes/agents/fixture", import.meta.url));
export default defineConfig({
  root,
  publicDir: fileURLToPath(new URL("./public", import.meta.url)),
  plugins: [react()],
  build: {
    outDir: process.env.FIXTURE_OUT ?? "/tmp/melon-agent-fixture",
    emptyOutDir: true,
    target: "es2022",
    sourcemap: false,
  },
});
