import { defineConfig } from "vitest/config";

// Only this checkout's tests: agent worktrees under .claude/ hold their own copies of the suite.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", "dist/**", ".claude/**"],
  },
});
