import { readFile } from "node:fs/promises"
import { defineConfig } from "vite"
import { type PlaygroundSession, sessionPlugin } from "./session.js"

export default defineConfig({
  root: import.meta.dirname,
  base: process.env.DEMO_BASE_PATH || "/",
  plugins: [
    sessionPlugin(
      async () =>
        JSON.parse(
          await readFile(`${import.meta.dirname}/.lsp-session.json`, "utf8"),
        ) as PlaygroundSession,
      true,
    ),
  ],
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // Block direct downloads of the credentials served by session.ts.
    fs: { deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.lsp-session.json"] },
  },
})
