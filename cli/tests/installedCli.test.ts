import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect, it } from "vitest";
import { hostBinary } from "../registration.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "browser-agent-cli-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

it("runs the bundled CLI under a package.json that an SVN conflict left invalid", { timeout: 60000 }, () =>
{
  const installed = join(work, "browser-agent", "browser-agent.mjs");
  execFileSync(join(root, "node_modules", "bun", "bin", "bun.exe"), [join(root, "scripts", "bundleCli.mjs"), installed], { cwd: root, stdio: "pipe" });
  writeFileSync(join(work, "package.json"), "<<<<<<< .mine\n{ \"version\": \"0.7.1\" }\n=======\n{ \"version\": \"0.9.0\" }\n>>>>>>> .r1654\n");
  // The arguments are refused before discovery, so the check reaches no browser profile.
  const result = spawnSync(process.execPath, [installed, "call", "work", "page.tabs", "--args", "[]"], { cwd: work, encoding: "utf8" });
  expect(result.stderr).not.toContain("ERR_INVALID_PACKAGE_CONFIG");
  expect(result.status).toBe(2);
  expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, code: "usage" });
  // register in the installed copy installs what this checkout built.
  expect(readFileSync(installed, "utf8")).toContain(JSON.stringify(root).slice(1, -1));
  expect(hostBinary("win32").startsWith(root)).toBe(true);
});
