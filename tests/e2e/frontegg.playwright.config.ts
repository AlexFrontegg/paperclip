import { defineConfig } from "@playwright/test";
import upstreamConfig from "./playwright.config";

export default defineConfig({
  ...upstreamConfig,
  // Asynchronous dispatch and provider startup can exceed the default 5s on cold CI hosts.
  expect: { ...upstreamConfig.expect, timeout: 15_000 },
});
