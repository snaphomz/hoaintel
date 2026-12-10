import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/** The React app is built to dist/web and served by the Node server. */
export default defineConfig({
  root: "web",
  plugins: [react()],
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8099",
    },
  },
});
