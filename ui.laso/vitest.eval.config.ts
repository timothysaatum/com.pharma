import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  resolve: {
    alias: { "@": path.resolve(__dirname, "./src") },
  },
  test: {
    environment: "node",
    globals: true,
    pool: "threads",
    maxWorkers: 1,
    testTimeout: 30_000,
    include: ["evals/**/*.eval.test.ts"],
  },
});
