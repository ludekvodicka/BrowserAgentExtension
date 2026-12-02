import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { fileURLToPath } from "node:url";

// oxlint walks only paths that no parent Git ignore covers. A worktree under `.worktrees/` of the
// maintainer's checkout is ignored there, so a directory walk finds no file; named files are linted,
// and .oxlintrc.json ignorePatterns still apply to them.
const root = fileURLToPath(new URL("../", import.meta.url));
const skipped = new Set(["node_modules", "dist", "release", "coverage", "target"]);
const files = globSync("**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}", { cwd: root,
  exclude: path => path.split(/[\\/]/).some(part => part.startsWith(".") || skipped.has(part)) });
if (!files.length)
  throw new Error("No source files found to lint.");
const oxlint = fileURLToPath(new URL("../node_modules/oxlint/bin/oxlint", import.meta.url));
const result = spawnSync(process.execPath, [oxlint, "--type-aware", ...process.argv.slice(2), ...files], { cwd: root, stdio: "inherit" });
process.exit(result.status ?? 1);
