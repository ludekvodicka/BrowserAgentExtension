import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { hostName } from "../../shared/protocol.ts";
import { registerHost, registrationPresent, registrationTargets, registryKey } from "../registration.ts";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("node:fs", async () => ({ ...await vi.importActual("node:fs"), existsSync: vi.fn() }));
beforeEach(() => vi.clearAllMocks());
const work = mkdtempSync(join(tmpdir(), "browser-agent-register-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const home = "/Users/test";
const manifests = [
  `/Users/test/Library/Application Support/Google/Chrome/NativeMessagingHosts/${hostName}.json`,
  `/Users/test/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/${hostName}.json`,
];

it("lets the built host install itself, installs the CLI beside it and adds the extension folder to load", () =>
{
  const bundle = join(work, "bundle.mjs");
  writeFileSync(bundle, "// bundled CLI v2\n");
  writeFileSync(join(work, "browser-agent.mjs"), "// bundled CLI v1\n");
  vi.mocked(existsSync).mockReturnValue(true);
  vi.mocked(execFileSync).mockReturnValue(JSON.stringify({ ok: true, host: join(work, "browser-agent-host") }) + "\n");
  const result = registerHost("/build/browser-agent-host", bundle);
  expect(execFileSync).toHaveBeenCalledWith("/build/browser-agent-host", ["install", "--extension", result.loadUnpacked],
    { encoding: "utf8", windowsHide: true });
  expect(result).toMatchObject({ ok: true, host: join(work, "browser-agent-host"), cli: join(work, "browser-agent.mjs") });
  expect(result.loadUnpacked).toMatch(/dist[\\/]extension$/);
  expect(readFileSync(join(work, "browser-agent.mjs"), "utf8")).toBe("// bundled CLI v2\n");
  expect(readdirSync(work).sort()).toEqual(["browser-agent.mjs", "bundle.mjs"]);
});

it("refuses to register a host or a CLI that is not built", () =>
{
  vi.mocked(existsSync).mockReturnValue(false);
  expect(() => registerHost("/missing")).toThrow("npm run build");
  vi.mocked(existsSync).mockImplementation(path => path === "/build/browser-agent-host");
  expect(() => registerHost("/build/browser-agent-host", "/missing/browser-agent.mjs")).toThrow("The CLI is not built: /missing/browser-agent.mjs");
  expect(execFileSync).not.toHaveBeenCalled();
});

it("finds either macOS browser registration and the Windows registry key", () =>
{
  expect(registrationTargets("win32", "ignored")).toEqual({ registryKey });
  expect(registrationTargets("darwin", home)).toEqual({ hostManifests: manifests });
  vi.mocked(existsSync).mockReturnValue(false);
  expect(registrationPresent("darwin", home)).toBe(false);
  vi.mocked(existsSync).mockImplementation(path => path === manifests[1]);
  expect(registrationPresent("darwin", home)).toBe(true);
  expect(execFileSync).not.toHaveBeenCalled();
  expect(registrationPresent("win32", home)).toBe(true);
  expect(execFileSync).toHaveBeenCalledWith("reg.exe", ["query", registryKey, "/ve"], { stdio: "ignore", windowsHide: true });
  expect(() => registrationTargets("linux", home)).toThrow("Windows and macOS");
});
