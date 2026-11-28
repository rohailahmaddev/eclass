import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
    setupFiles: ["src/tests/setup.ts"],
    fileParallelism: false, // test files share one database, so run them one at a time
  },
});
