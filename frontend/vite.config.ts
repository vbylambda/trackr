import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { serviceWorker } from "./sw-plugin";
import { fileURLToPath } from "node:url";

// The backend lives in ../core and is imported by relative path (never through
// core/src/index.ts, which pulls in Tauri-only modules).
export default defineConfig({
  plugins: [react(), serviceWorker()],
  base: "./",
  resolve: {
    alias: { "@core": fileURLToPath(new URL("../core/src", import.meta.url)) },
  },
  server: { port: 5173, fs: { allow: [".."] } },
  // SQLite's wasm build loads its own .wasm file; pre-bundling breaks that.
  optimizeDeps: { exclude: ["@sqlite.org/sqlite-wasm"] },
  worker: { format: "es" },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1500,
    // index.html is the web app; demo.html is the synthetic-data demo.
    rollupOptions: { input: { index: "index.html", demo: "demo.html" } },
  },
});
