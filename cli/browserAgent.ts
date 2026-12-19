import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord, maxCallTimeoutMs, maxFileBytes, protocolVersion } from "../shared/protocol.ts";
import type { ProfileInfo, ToolFile } from "../shared/protocol.ts";
import { discoverProfiles, requestPipe } from "./pipeClient.ts";
import type { ConnectedProfile } from "./pipeClient.ts";
import { resolveProfile } from "./profileResolver.ts";
import { registerHost, registrationPresent, registrationTargets } from "./registration.ts";

const usage = "browser-agent register | list | tabs [--url <text>] [--caller <name>]"
  + " | wait-access <profile> (--url <url> | --debug <reason>) [--timeout <seconds>] [--caller <name>]"
  + " | call <profile> <tool> [--args <json-object> | --args - | --args-file <path>] [--file <path>]... [--out <file>] [--timeout <seconds>] [--caller <name>]";
const summarizeProfile = (profile: ProfileInfo) => ({ instanceId: profile.instanceId, label: profile.label, extensionVersion: profile.extensionVersion });
const imageExtensions: Record<string, "image/jpeg" | "image/png"> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png" };
// Each poll is one request log entry in the profile, which keeps the last 200.
const accessPollMs = 5000;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type CallOptions = { out?: string; args?: Record<string, unknown>; caller: string; filePaths: string[]; timeoutSeconds?: number };
type CliResult = { exitCode: number; output: unknown };
type Flags = Map<string, string[]>;
type Command = { kind: "register" } | { kind: "list" } | { kind: "tabs"; url?: string; caller: string }
  | { kind: "wait-access"; selector: string; tool: string; args: Record<string, unknown>; seconds: number; caller: string }
  | ({ kind: "call"; selector: string; toolId: string } & CallOptions);

const usageError = (message = usage): CliResult => ({ exitCode: 2, output: { ok: false, code: "usage", message } });

function readFlags(options: string[], allowed: readonly string[]): Flags | undefined
{
  if (options.length % 2)
    return undefined;
  const flags: Flags = new Map();
  for (let i = 0; i < options.length; i += 2)
  {
    const flag = options[i];
    const value = options[i + 1];
    if (!allowed.includes(flag) || !value || value.startsWith("--") || flags.has(flag) && flag !== "--file")
      return undefined;
    flags.set(flag, [...flags.get(flag) ?? [], value]);
  }
  return flags;
}

const flagValue = (flags: Flags, name: string) => flags.get(name)?.[0];

function callerFrom(flags: Flags): string | undefined
{
  const caller = flagValue(flags, "--caller") ?? "cli";
  return caller.length <= 128 ? caller : undefined;
}

// --args -, --args-file and --args carry the same JSON object; the first two keep line breaks and diacritics away from the shell.
function argsFrom(flags: Flags): { args?: Record<string, unknown> } | CliResult
{
  const inline = flagValue(flags, "--args");
  const file = flagValue(flags, "--args-file");
  let text: string;
  if (inline !== undefined && file !== undefined)
    return usageError(`Pass the tool arguments once, with --args or --args-file. ${usage}`);
  else if (file !== undefined || inline === "-")
  {
    try
    {
      text = readFileSync(file === undefined ? 0 : resolve(file), "utf8");
    }
    catch
    {
      return usageError(file === undefined ? "Cannot read --args - from stdin." : `Cannot read --args-file ${file}.`);
    }
  }
  else if (inline !== undefined)
    text = inline;
  else return {};
  let parsed: unknown;
  try
  {
    // PowerShell and Notepad write a byte order mark that JSON.parse refuses.
    parsed = JSON.parse(text.replace(/^﻿/, ""));
  }
  catch
  {
    parsed = undefined;
  }
  return isRecord(parsed) ? { args: parsed } : usageError(`The tool arguments must be one JSON object. ${usage}`);
}

function parseCall(selector: string | undefined, toolId: string | undefined, options: string[]): Command | CliResult
{
  const flags = readFlags(options, ["--args", "--args-file", "--file", "--out", "--timeout", "--caller"]);
  const caller = flags && callerFrom(flags);
  if (!selector || !toolId || !flags || !caller || toolId.length > 128)
    return usageError();
  const timeoutRaw = flagValue(flags, "--timeout");
  let timeoutSeconds: number | undefined;
  if (timeoutRaw !== undefined)
  {
    if (!/^\d{1,3}$/.test(timeoutRaw) || Number(timeoutRaw) < 1 || Number(timeoutRaw) > 600)
      return usageError("--timeout takes whole seconds from 1 to 600.");
    timeoutSeconds = Number(timeoutRaw);
  }
  const parsedArgs = argsFrom(flags);
  if ("exitCode" in parsedArgs)
    return parsedArgs;
  const filePaths = (flags.get("--file") ?? []).map(path => resolve(path));
  if (filePaths.length > 20)
    return usageError();
  const sizes = filePaths.map(path =>
  {
    try
    {
      const stat = statSync(path);
      return stat.isFile() ? stat.size : null;
    }
    catch
    {
      return null;
    }
  });
  const unreadable = filePaths.filter((_, i) => sizes[i] === null);
  if (unreadable.length)
    return usageError(`Cannot read --file ${unreadable.join(", ")}.`);
  if (sizes.reduce((sum: number, size) => sum + size!, 0) > maxFileBytes)
    return usageError("The files of one call may have at most 25 MB together.");
  return { kind: "call", selector, toolId, out: flagValue(flags, "--out"), args: parsedArgs.args, caller, filePaths, timeoutSeconds };
}

function parseWaitAccess(selector: string | undefined, options: string[]): Command | CliResult
{
  const flags = readFlags(options, ["--url", "--debug", "--timeout", "--caller"]);
  const caller = flags && callerFrom(flags);
  if (!selector || selector.startsWith("--") || !flags || !caller)
    return usageError();
  const url = flagValue(flags, "--url");
  const reason = flagValue(flags, "--debug");
  const timeout = flagValue(flags, "--timeout") ?? "300";
  if ((url === undefined) === (reason === undefined))
    return usageError(`wait-access takes exactly one of --url and --debug. ${usage}`);
  if (!/^\d{1,4}$/.test(timeout) || Number(timeout) < 1 || Number(timeout) > 1800)
    return usageError("--timeout takes whole seconds from 1 to 1800.");
  // page.accessStatus only reads; page.requestAccess would open the approval page again on every poll.
  return url !== undefined
    ? { kind: "wait-access", selector, tool: "page.accessStatus", args: { url }, seconds: Number(timeout), caller }
    : { kind: "wait-access", selector, tool: "debug.requestAccess", args: { reason: reason! }, seconds: Number(timeout), caller };
}

function parseCommand(argv: string[]): Command | CliResult
{
  const [command, ...rest] = argv;
  if (command === "register" || command === "list")
    return rest.length ? usageError() : { kind: command };
  else if (command === "tabs")
  {
    const flags = readFlags(rest, ["--url", "--caller"]);
    const caller = flags && callerFrom(flags);
    return flags && caller ? { kind: "tabs", url: flagValue(flags, "--url"), caller } : usageError();
  }
  else if (command === "wait-access")
    return parseWaitAccess(rest[0], rest.slice(1));
  else if (command === "call")
    return parseCall(rest[0], rest[1], rest.slice(2));
  else return usageError();
}

function writeCallOutput(out: string, summary: ReturnType<typeof summarizeProfile>,
  response: { value?: unknown; file?: { data: string } }): CliResult
  {
  const path = resolve(out);
  if (response.file !== undefined)
  {
    writeFileSync(path, Buffer.from(response.file.data, "base64"), { mode: 0o600 });
    return { exitCode: 0, output: { ok: true, profile: summary, wrote: path, value: response.value } };
  }
  const expectedMime = imageExtensions[extname(path).toLowerCase()];
  if (expectedMime && isRecord(response.value) && typeof response.value.dataUrl === "string")
  {
    const match = /^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(response.value.dataUrl);
    if (!match)
      return { exitCode: 3, output: { ok: false, code: "extension_error", message: "The tool returned an unreadable image data URL." } };
    if (match[1] !== expectedMime)
      return { exitCode: 3, output: { ok: false, code: "tool_args_invalid",
        message: `The capture returned ${match[1]}, but --out ends with ${extname(path).toLowerCase()}. Pass format:${match[1] === "image/png" ? "\"jpeg\"" : "\"png\""} or use a matching file extension.` } };
    writeFileSync(path, Buffer.from(match[2], "base64"), { mode: 0o600 });
    const metadata = Object.fromEntries(Object.entries(response.value).filter(([key]) => key !== "dataUrl"));
    return { exitCode: 0, output: { ok: true, profile: summary, wrote: path, value: metadata } };
  }
  writeFileSync(path, JSON.stringify(response.value, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return { exitCode: 0, output: { ok: true, profile: summary, wrote: path } };
}

const accessHints: Record<string, string> = {
  not_requested: "Nothing was requested for it yet; call page.requestAccess first.",
  denied: "The user denied the request. Stop, and ask the user before a new request with retry:true.",
  expired: "The request expired unanswered. Ask the user before a new request with retry:true.",
  permission_missing: "The site is approved, but the browser permission is missing; ask the user to approve the site again in Page control.",
};

async function waitForAccess(selected: ConnectedProfile, command: Extract<Command, { kind: "wait-access" }>): Promise<CliResult>
{
  const name = selected.profile.label || selected.profile.instanceId;
  const deadline = Date.now() + command.seconds * 1000;
  while (true)
  {
    const response = await requestPipe(selected.pipe, { op: "call", protocolVersion, tool: command.tool, caller: command.caller, args: command.args });
    if (!response.ok)
      return { exitCode: 3, output: { ...response, ...(response.profile ? { profile: summarizeProfile(response.profile) } : {}) } };
    const status = isRecord(response.value) ? response.value.status : undefined;
    if (status === "approved")
      return { exitCode: 0, output: { ok: true, profile: summarizeProfile(response.profile), value: response.value } };
    else if (status !== "pending_approval")
      return { exitCode: 3, output: { ok: false, code: "access_not_granted", status,
        message: `${name}: ${command.tool} answers ${String(status)}. ${accessHints[String(status)] ?? ""}`.trim() } };
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      return { exitCode: 3, output: { ok: false, code: "wait_timeout", status,
        message: `${name}: still pending_approval after ${command.seconds} s. Remind the user to approve it in the Browser Agent popup, then wait again.` } };
    await sleep(Math.min(accessPollMs, remaining));
  }
}

// One entry per profile; a profile whose Agent access or page.tabs switch is off is reported without a call,
// so a sweep sets no refusal badge there.
export function collectTabs(profiles: readonly ConnectedProfile[], url: string | undefined, caller: string): Promise<unknown[]>
{
  const filter = url?.toLowerCase();
  return Promise.all(profiles.map(async ({ pipe, profile }) =>
  {
    const summary = summarizeProfile(profile);
    const tool = profile.tools.find(item => item.id === "page.tabs");
    if (!tool)
      return { profile: summary, code: "tool_unknown", message: "This extension build has no page.tabs." };
    else if (!profile.agentAccess)
      return { profile: summary, code: "access_off", message: "Agent access is off in this profile." };
    else if (!tool.enabled)
      return { profile: summary, code: "tool_denied", message: `${tool.title} is off in this profile.` };
    const response = await requestPipe(pipe, { op: "call", protocolVersion, tool: "page.tabs", caller });
    if (!response.ok)
      return { profile: summary, code: response.code, message: response.message };
    const tabs = isRecord(response.value) && Array.isArray(response.value.tabs) ? response.value.tabs : [];
    return { profile: summary, tabs: filter === undefined ? tabs
      : tabs.filter(tab => isRecord(tab) && typeof tab.url === "string" && tab.url.toLowerCase().includes(filter)) };
  }));
}

async function callTool(selected: ConnectedProfile, command: Extract<Command, { kind: "call" }>): Promise<CliResult>
{
  const { out, args, caller, filePaths, toolId, timeoutSeconds } = command;
  const { profile, pipe } = selected;
  const tool = profile.tools.find(item => item.id === toolId);
  if (!tool)
    return { exitCode: 3, output: { ok: false, code: "tool_unknown", message: `${profile.label || profile.instanceId}: Select a tool shown by browser-agent list, or update the extension.` } };
  if (tool.sensitive && !out)
    return { exitCode: 3, output: { ok: false, code: "output_required", message: `${profile.label || profile.instanceId}: ${tool.title} requires --out <file>. Its value cannot be printed.` } };
  const files: ToolFile[] = filePaths.map(path => ({ name: basename(path), data: readFileSync(path).toString("base64") }));
  const timeoutMs = timeoutSeconds !== undefined
    ? Math.min(maxCallTimeoutMs, timeoutSeconds * 1000 + 20_000)
    : tool.maxTimeoutSeconds !== undefined
      ? Math.min(maxCallTimeoutMs, tool.maxTimeoutSeconds * 1000)
      : undefined;
  const response = await requestPipe(pipe, { op: "call", protocolVersion, tool: toolId, caller, ...(args ? { args } : {}),
    ...(files.length ? { files } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  if (!response.ok)
    return { exitCode: 3, output: { ...response, ...(response.profile ? { profile: summarizeProfile(response.profile) } : {}) } };
  if (!out && (response.file !== undefined || response.profile.tools.find(item => item.id === toolId)?.sensitive !== false))
    return { exitCode: 3, output: { ok: false, code: "output_required", message: "This tool now requires --out <file>. Its value was not printed." } };
  const summary = summarizeProfile(response.profile);
  return out ? writeCallOutput(out, summary, response) : { exitCode: 0, output: { ...response, profile: summary } };
}

export async function runCli(argv: string[]): Promise<CliResult>
{
  const command = parseCommand(argv);
  if ("exitCode" in command)
    return command;
  try
  {
    if (command.kind === "register")
      return { exitCode: 0, output: { ok: true, ...registerHost() } };
    const { profiles, refused } = await discoverProfiles();
    if (!profiles.length)
    {
      const mismatch = refused.find(response => !response.ok && response.code === "protocol_mismatch");
      if (mismatch)
        return { exitCode: 3, output: mismatch };
      const registered = registrationPresent();
      const targets = registrationTargets();
      const location = targets.registryKey ?? targets.hostManifests.join(" or ");
      return { exitCode: 3, output: { ok: false, code: "no_profiles", registered, ...targets,
        message: `No connected profiles. ${location} is ${registered ? "present" : "missing; run browser-agent register"}. Open Brave or Chrome with the extension loaded.` } };
    }
    if (command.kind === "list")
      return { exitCode: 0, output: profiles.map(({ profile }) => profile) };
    else if (command.kind === "tabs")
      return { exitCode: 0, output: { ok: true, value: await collectTabs(profiles, command.url, command.caller) } };
    const selected = resolveProfile(profiles, command.selector);
    if (!selected.ok)
      return { exitCode: 3, output: selected };
    if (command.kind === "wait-access")
      return await waitForAccess(selected.selected, command);
    else if (command.kind === "call")
      return await callTool(selected.selected, command);
    else throw new Error("Unknown command.");
  }
  catch
  {
    return { exitCode: 3, output: { ok: false, code: "extension_error", message: "Operation failed. Check registration, the browser profile and any output directory, then try again." } };
  }
}

// A script that sends stdout to a file or /dev/null still gets the reason of a refusal or usage error.
function failureLine(result: CliResult): string | undefined
{
  if (!result.exitCode || !isRecord(result.output))
    return undefined;
  const { code, message } = result.output;
  return `${String(code)}: ${String(message).replace(/\s*\n\s*/g, " ")}`;
}

// Node resolves symlinks in import.meta.url (macOS /var is /private/var), but not in argv[1].
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
{
  const result = await runCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result.output) + "\n");
  const line = failureLine(result);
  if (line)
    process.stderr.write(line + "\n");
  process.exitCode = result.exitCode;
}
