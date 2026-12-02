// Agents run this bundle from the install directory beside the host, so an SVN conflict in this
// checkout's package.json or a half-edited source file cannot stop their calls. Node reads no
// package.json for a .mjs entry.
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
/** @typedef {{ entrypoints: string[]; outdir: string; target: string; format: string; naming: string; define: Record<string, string> }} BunBuildOptions */
/** @typedef {{ success: boolean; logs: unknown[] }} BunBuildResult */
const bun = /** @type {{ Bun: { build(options: BunBuildOptions): Promise<BunBuildResult> } }} */ (
  /** @type {unknown} */ (globalThis)
).Bun;

/** @param {string} outfile */
export async function bundleCli(outfile)
{
  const result = await bun.build({
    entrypoints: [resolve(root, "cli/browserAgent.ts")], outdir: dirname(outfile), naming: basename(outfile),
    target: "node", format: "esm",
    // register in the installed copy installs what this checkout built.
    define: { BROWSER_AGENT_CHECKOUT: JSON.stringify(root) }
  });
  if (!result.success)
    throw new AggregateError(result.logs, "Bun.build failed");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
{
  if (process.argv.length !== 3)
    throw new Error("Usage: bun scripts/bundleCli.mjs <outfile>");
  await bundleCli(resolve(process.argv[2]));
}
