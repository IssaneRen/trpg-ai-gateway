import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    setupFiles: ["./tests/story-fixture.ts"],
    environment: "node",
    include: ["src/**/*.test.ts"]
  }
});
