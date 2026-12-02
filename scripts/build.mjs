import { execFileSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { bundleCli } from "./bundleCli.mjs";

const root = new URL("../", import.meta.url);
const output = new URL("dist/extension/", root);
await mkdir(output, { recursive: true });
/** @typedef {{ entrypoints: string[]; outdir: string; target?: string; format?: string; naming?: string; define?: Record<string, string> }} BunBuildOptions */
/** @typedef {{ success: boolean; logs: unknown[] }} BunBuildResult */
const bun = /** @type {{ Bun: { build(options: BunBuildOptions): Promise<BunBuildResult> } }} */ (
  /** @type {unknown} */ (globalThis)
).Bun;
const bundle = async (/** @type {BunBuildOptions} */ options) =>
{
  const result = await bun.build({ target: "browser", format: "iife", ...options });
  if (!result.success)
    throw new AggregateError(result.logs, "Bun.build failed");
};
// A release download registers its own host binary; a checkout registers through the CLI.
const define = {
  REGISTRATION_COMMAND: JSON.stringify(process.env.BROWSER_AGENT_REGISTRATION
    || `node "${fileURLToPath(new URL("cli/browserAgent.ts", root))}" register`)
};
for (const [name, source] of [["background", "background"], ["popup", "popupMain"], ["options", "optionsMain"]])
  await bundle({ entrypoints: [fileURLToPath(new URL(`extension/src/${source}.ts`, root))], outdir: fileURLToPath(output), naming: `${name}.js`, define });
const manifest = /** @type {{ version: string; action: { default_popup: string } }} */ (
  JSON.parse(await readFile(new URL("extension/manifest.json", root), "utf8"))
);
const pkg = /** @type {{ version: string }} */ (JSON.parse(await readFile(new URL("package.json", root), "utf8")));
manifest.version = pkg.version;
manifest.action.default_popup = "popup.html";
await writeFile(new URL("manifest.json", output), JSON.stringify(manifest, null, 2) + "\n");
await copyFile(new URL("extension/popup.html", root), new URL("popup.html", output));
await copyFile(new URL("extension/options.html", root), new URL("options.html", output));
for (const size of [16, 32, 48, 128])
  await sharp(fileURLToPath(new URL("extension/icon.svg", root))).resize(size, size).png().toFile(fileURLToPath(new URL(`icon${size}.png`, output)));
// Page scripts (`*Hook.ts` beside their tool) become standalone files that tools register by `hooks/<name>.js`.
const sources = fileURLToPath(new URL("extension/src/tools/", root));
const hooks = (await readdir(sources, { recursive: true })).filter(file => /Hook\.ts$/.test(file));
if (hooks.length)
  await bundle({ entrypoints: hooks.map(file => `${sources}/${file}`), outdir: fileURLToPath(new URL("hooks/", output)), naming: "[name].[ext]" });
await bundleCli(fileURLToPath(new URL("dist/cli/browser-agent.mjs", root)));
execFileSync("cargo", ["build", "--release", "--quiet"], { cwd: fileURLToPath(new URL("host/", root)), stdio: "inherit" });
console.log("Load unpacked: dist/extension");
console.log("Native host: host/target/release, CLI: dist/cli; run node cli/browserAgent.ts register to install both");
