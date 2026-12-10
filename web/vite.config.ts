import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));

/**
 * The web app is built into dist/ui, which `klyro inbox serve` serves. The
 * server's Content-Security-Policy allows only files from its own origin, so
 * nothing is inlined: no data: URLs and no inline scripts.
 */
export default defineConfig({
  root: here("."),
  plugins: [react()],
  build: {
    outDir: here("../dist/ui"),
    emptyOutDir: true,
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    sourcemap: false,
  },
});
