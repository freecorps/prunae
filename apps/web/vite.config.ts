import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, lazyPlugins } from "vite-plus";

const API = (process.env.PRUNAE_API_URL ?? "http://127.0.0.1:8787").replace(/\/+$/, "");

const proxyTo = (ws = false) => ({
  target: API,
  changeOrigin: true,
  ws,
  configure: (proxy: { on(event: "proxyReq", cb: (req: { setHeader(k: string, v: string): void }) => void): void }) => {
    proxy.on("proxyReq", (req) => req.setHeader("origin", new URL(API).origin));
  },
});

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: Number(process.env.PORT ?? 5185),
    strictPort: false,
    proxy: { "/api": proxyTo(), "/ws": proxyTo(true), "/webhooks": proxyTo(), "/health": proxyTo() },
  },
  preview: { proxy: { "/api": proxyTo(), "/ws": proxyTo(true) } },
  build: { target: "es2023", sourcemap: true },
  test: {
    environment: "happy-dom",
    include: ["src/**/*.test.{ts,tsx}", "test/**/*.test.{ts,tsx}"],
    server: { deps: { inline: [/@freecorps\//] } },
  },
  fmt: {
    printWidth: 120,
    ignorePatterns: ["dist/**", "src/components/ui/**", "src/components/ai-elements/**"],
  },
  lint: {
    ignorePatterns: ["dist/**", "public/**", "src/components/ui/**", "src/components/ai-elements/**"],
    plugins: ["react", "typescript", "oxc", "jsx-a11y"],
    rules: {
      "react/rules-of-hooks": "error",
      "react/only-export-components": ["warn", { allowConstantExport: true }],
      "vite-plus/prefer-vite-plus-imports": "error",
    },
    options: { typeAware: true, typeCheck: true },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
  },
  plugins: lazyPlugins(() => [react(), tailwindcss()]),
});
