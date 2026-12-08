import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

// The backend lives in ../core and is imported by relative path (never through
// core/src/index.ts, which pulls in Tauri-only modules).
export default defineConfig({
  plugins: [react()],
  base: "./",
  resolve: {
    alias: { "@core": fileURLToPath(new URL("../core/src", import.meta.url)) },
  },
  server: { port: 5173, fs: { allow: [".."] } },
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
});
