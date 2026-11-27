import { defineConfig } from "vite"

export default defineConfig({
  build: {
    emptyOutDir: false,
    target: "es2022",
    minify: false,
    sourcemap: true,
    lib: {
      entry: {
        index: "src/index.ts",
        lsp: "src/lsp.ts",
        semantic: "src/semantic.ts",
        "metals-bridge": "src/metals-bridge.ts",
      },
      formats: ["es"],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rolldownOptions: {
      external: (id) => !id.startsWith(".") && !id.startsWith("/") && !/^\w:/.test(id),
    },
  },
})
