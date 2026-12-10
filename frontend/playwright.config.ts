import { defineConfig } from "@playwright/test";
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 60000,
  use: {
    baseURL: "http://127.0.0.1:18765",
    channel: "chrome",
    viewport: { width: 1440, height: 900 },
  },
  webServer: {
    command: "../.venv/bin/python e2e/serve.py",
    url: "http://127.0.0.1:18765/api/v1/health",
    reuseExistingServer: false,
    timeout: 20000,
  },
  outputDir: "../.test-results/browser",
});
