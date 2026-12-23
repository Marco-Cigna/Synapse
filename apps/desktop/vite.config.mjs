import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/** Lists the packages in the built interface. The installer includes their licences. */
const packages = {
  name: "packages",
  generateBundle(_, bundle) {
    const names = Object.values(bundle)
      .flatMap((chunk) => Object.keys(chunk.modules || {}))
      .map((id) =>
        id.match(/.*[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/),
      )
      .flatMap((match) => match?.[1].replace("\\", "/") ?? []);
    const list = JSON.stringify([...new Set(names)].sort());
    this.emitFile({ type: "asset", fileName: "packages.json", source: list });
  },
};

export default defineConfig({
  build: {
    outDir: "dist/client",
  },
  optimizeDeps: {
    include: ["react", "react-dom/client"],
  },
  server: {
    watch: { ignored: ["**/src-tauri/**"] },
    host: "127.0.0.1",
    allowedHosts: ["terminal.local"],
    warmup: {
      clientFiles: ["./src/main.jsx"],
    },
  },
  plugins: [react(), packages],
});
