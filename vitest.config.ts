import { configDefaults, defineConfig } from "vitest/config";

// CLI discovery sees every real named pipe, including those created by another test file.
// A worktree session's checkout under .worktrees/ runs its own tests.
export default defineConfig({ test: { include: ["**/tests/*.test.ts"], exclude: [...configDefaults.exclude, ".worktrees/**"], testTimeout: 10000, fileParallelism: false } });
