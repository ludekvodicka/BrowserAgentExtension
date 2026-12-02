import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { hostName } from "../shared/protocol.ts";

// scripts/bundleCli.mjs defines it, because the bundled CLI runs from the install directory, not from the checkout.
declare const BROWSER_AGENT_CHECKOUT: string | undefined;
const checkout = typeof BROWSER_AGENT_CHECKOUT === "string" ? BROWSER_AGENT_CHECKOUT : fileURLToPath(new URL("../", import.meta.url));

export const registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`;

export function hostBinary(platform: NodeJS.Platform = process.platform): string
{
  return join(checkout, "host", "target", "release", `browser-agent-host${platform === "win32" ? ".exe" : ""}`);
}

export const cliBundle = () => join(checkout, "dist", "cli", "browser-agent.mjs");

export function registrationTargets(platform: NodeJS.Platform = process.platform, home = homedir())
{
  if (platform === "win32")
    return { registryKey };
  else if (platform === "darwin")
    return { hostManifests: ["Google/Chrome", "BraveSoftware/Brave-Browser"].map(browser =>
      posix.join(home, "Library/Application Support", browser, "NativeMessagingHosts", `${hostName}.json`)) };
  else throw new Error("Browser Agent supports Windows and macOS.");
}

export function registrationPresent(platform: NodeJS.Platform = process.platform, home = homedir()): boolean
{
  const targets = registrationTargets(platform, home);
  if (platform === "darwin")
    return targets.hostManifests!.some(path => existsSync(path));
  else if (platform !== "win32")
    throw new Error("Browser Agent supports Windows and macOS.");
  try
  {
    execFileSync("reg.exe", ["query", registryKey, "/ve"], { stdio: "ignore", windowsHide: true });
    return true;
  }
  catch
  {
    return false;
  }
}

// Agents run this copy at any time, so one rename replaces it: a call reads the old or the new file, never a part.
function installCli(bundle: string, directory: string): string
{
  const installed = join(directory, "browser-agent.mjs");
  const staged = `${installed}.${process.pid}.tmp`;
  copyFileSync(bundle, staged);
  renameSync(staged, installed);
  return installed;
}

// The host binary owns installation, so a release download registers itself the same way.
export function registerHost(source = hostBinary(), bundle = cliBundle())
{
  if (!existsSync(source))
    throw new Error(`The native host is not built: ${source}. Run npm run build first.`);
  if (!existsSync(bundle))
    throw new Error(`The CLI is not built: ${bundle}. Run npm run build first.`);
  const extension = join(checkout, "dist", "extension");
  // A checkout loads the build output itself, so install records that folder instead of copying it.
  const args = existsSync(join(extension, "manifest.json")) ? ["install", "--extension", extension] : ["install"];
  const result = JSON.parse(execFileSync(source, args, { encoding: "utf8", windowsHide: true })) as { host: string };
  return { ...result, cli: installCli(bundle, dirname(result.host)), loadUnpacked: extension };
}
