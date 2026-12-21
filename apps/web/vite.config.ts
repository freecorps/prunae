import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, lazyPlugins } from "vite-plus";

/**
 * Matches modules of the named packages, in a flat or a Bun-isolated (`node_modules/.bun/<id>/node_modules`) layout.
 * `*` in a name matches within one path segment, e.g. `@radix-ui/*` or `micromark*`.
 */
const SEP = String.raw`[\\/]`;
const pkg = (...names: string[]) => {
  const alternatives = names.map((name) => name.replaceAll("/", SEP).replaceAll("*", String.raw`[^\\/]*`)).join("|");
  return new RegExp(`node_modules${SEP}(?:\\.bun${SEP}[^\\\\/]+${SEP}node_modules${SEP})?(?:${alternatives})${SEP}`);
};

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
    // `bun run dev` sets PORT to this checkout's reserved port: drifting off it would preview another worktree.
    strictPort: process.env.PORT !== undefined,
    proxy: { "/api": proxyTo(), "/ws": proxyTo(true), "/webhooks": proxyTo(), "/health": proxyTo() },
  },
  preview: { proxy: { "/api": proxyTo(), "/ws": proxyTo(true) } },
  build: {
    target: "es2023",
    sourcemap: true,
    rolldownOptions: {
      output: {
        // Stable vendor chunks: they change far less often than the app, so they stay cached across deploys, and they
        // keep the entry and chat chunks under the 500 kB warning. The markdown stack is only reached from the lazy
        // chat view, so its chunk loads with it.
        codeSplitting: {
          // Only modules a group names: pulling their dependencies in too dragged shared code into the lazy markdown chunk
          // and made the entry import it eagerly.
          includeDependenciesRecursively: false,
          groups: [
            { name: "vendor-react", test: pkg("react", "react-dom", "scheduler"), priority: 50 },
            { name: "vendor-ember", test: pkg("@freecorps/ember-*"), priority: 40 },
            {
              name: "vendor-ui",
              test: pkg(
                "@radix-ui/*",
                "radix-ui",
                "@floating-ui/*",
                "react-resizable-panels",
                "vaul",
                "sonner",
                "cmdk",
                "motion",
                "motion-dom",
                "motion-utils",
                "framer-motion",
                "lucide-react",
              ),
              priority: 30,
            },
            // Raw-HTML parsing for chat answers: the biggest piece of the markdown stack, so it gets its own chunk.
            {
              name: "vendor-html",
              test: pkg(
                "parse5",
                "entities",
                "hast-util-raw",
                "hast-util-from-parse5",
                "hast-util-to-parse5",
                "rehype-raw",
              ),
              priority: 20,
            },
            {
              name: "vendor-markdown",
              test: pkg(
                "streamdown",
                "marked",
                "unified",
                "bail",
                "trough",
                "vfile*",
                "micromark*",
                "mdast-*",
                "hast-*",
                "hastscript",
                "rehype-*",
                "remark-*",
                "unist-*",
                "property-information",
                "space-separated-tokens",
                "comma-separated-tokens",
                "html-url-attributes",
                "decode-named-character-reference",
                "character-entities*",
              ),
              priority: 10,
            },
          ],
        },
      },
    },
  },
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
