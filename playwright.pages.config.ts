import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "test/pages",
  use: { baseURL: "http://127.0.0.1:4173" },
  webServer: {
    command:
      "bunx vite preview --config demo/vite.config.ts --host 127.0.0.1 --port 4173 --strictPort",
    url: `http://127.0.0.1:4173${process.env.DEMO_BASE_PATH || "/"}`,
    reuseExistingServer: false,
  },
})
