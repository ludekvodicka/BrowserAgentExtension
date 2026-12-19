import { isRecord } from "../../../../shared/protocol.ts";
import type { BrowserTool, ToolFailure, ToolResult } from "../browserTool.ts";
import { pageDocument } from "./pageDocument.ts";
import type { PageAction, PageCommand, PageLocator } from "./pageDocument.ts";
import { openApproval, siteAccess, SiteCapacityError, webOrigin } from "./siteAccess.ts";
import { agentTabs } from "../browser/tabs/agentTabs.ts";

export const invalid = (message: string): ToolFailure => ({ ok: false, code: "tool_args_invalid", message });
export const missing = (message: string): ToolFailure => ({ ok: false, code: "tab_not_ready", message });
export const tabBusy: ToolFailure = { ok: false, code: "tab_busy", message: "Another page operation is running in this tab. Wait for its result before retrying." };
export const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function unknownArgument(args: Record<string, unknown>, allowed: string[], usage: string): ToolFailure | undefined
{
  const key = Object.keys(args).find(item => !allowed.includes(item));
  if (key === undefined)
    return undefined;
  return invalid(key === "locator" ? `Unknown argument "locator": put ref, selector, role with name, or query at the top level of the arguments, not inside locator. ${usage}`
    : `Unknown argument "${key}". ${usage}`);
}

export function frameIdInvalid(args: Record<string, unknown>): ToolFailure | undefined
{
  return args.frameId !== undefined && !integer(args.frameId) ? invalid("frameId must be a frame number from page.snapshot (0 is the top frame).") : undefined;
}
type SnapshotRecord = { generation: string; url: string; frames: { frameId: number; documentId: string; origin: string }[] };
const maxSnapshotHistory = 4;
const snapshots = new Map<number, SnapshotRecord[]>();
export const busy = new Set<number>();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export function forgetPageTab(tabId: number): void
{
  snapshots.delete(tabId);
}

export async function tabFor(args: unknown): Promise<{ tab: chrome.tabs.Tab; origin: string } | ToolFailure>
{
  if (!isRecord(args) || !integer(args.tabId))
    return invalid("Use --args with a tabId from page.tabs.");
  const tab = await chrome.tabs.get(args.tabId as number).catch(() => null);
  if (!tab)
    return { ok: false, code: "tab_missing", message: "The requested tab is closed. Use page.tabs again." };
  const origin = webOrigin(tab.url || await agentTabs.url(args.tabId as number));
  if (!origin)
    return { ok: false, code: "permission_missing", message: "This tab has no accessible web URL. Use page.requestAccess with its http(s) URL." };
  const refused = await siteAccess.check(origin);
  if (refused)
    return refused;
  if (tab.discarded || tab.status !== "complete")
    return missing("The tab is still loading or discarded. Let the user open it, then retry.");
  return { tab, origin };
}

export async function checkTab(args: unknown): Promise<ToolFailure | void>
{
  const result = await tabFor(args);
  if ("ok" in result)
    return result;
}

export function locatorFrom(args: Record<string, unknown>): PageLocator | ToolFailure | undefined
{
  for (const key of ["ref", "selector", "role", "query"])
    if (args[key] !== undefined && (typeof args[key] !== "string" || !args[key] || args[key].length > (key === "query" ? 300 : 1000)))
      return invalid(`${key} must be a non-empty string, at most ${key === "query" ? 300 : 1000} characters.`);
  if (args.name !== undefined && (typeof args.name !== "string" || args.name.length > 300))
    return invalid("name must be a string, at most 300 characters.");
  if (args.name !== undefined && args.role === undefined)
    return invalid("name requires role. Use role with the exact name, or query alone for a unique part of the name.");
  if (args.role !== undefined && (args.name === undefined) === (args.query === undefined))
    return invalid("role takes either name (the exact accessible name) or query (a unique part of it), not both and not neither.");
  const given = ["ref", "selector", args.role === undefined ? "query" : "role"].filter(key => args[key] !== undefined);
  if (given.length > 1)
    return invalid(`Use one locator, not ${given.join(" and ")}: ref, selector, role with name or query, or query alone.`);
  if (args.ref !== undefined)
    return { ref: args.ref as string };
  if (args.selector !== undefined)
    return { selector: args.selector as string };
  if (args.role !== undefined)
    return args.name !== undefined ? { role: args.role as string, name: args.name } : { role: args.role as string, query: args.query as string };
  if (args.query !== undefined)
    return { query: args.query as string };
  return undefined;
}

function snapshotCommandFrom(args: Record<string, unknown>): PageCommand | ToolFailure
{
  const refused = unknownArgument(args, ["tabId", "limit", "frameId", "role", "query", "selector", "includeRect"],
    "page.snapshot takes tabId and optional limit (1 to 1000), frameId, role, query, selector and includeRect.") ?? frameIdInvalid(args);
  if (refused)
    return refused;
  const limit = args.limit ?? 100;
  if (!integer(limit) || (limit as number) < 1 || (limit as number) > 1000)
    return invalid("limit must be an integer between 1 and 1000.");
  if (args.role !== undefined && (typeof args.role !== "string" || !args.role || args.role.length > 100))
    return invalid("role must be a non-empty string, at most 100 characters.");
  if (args.query !== undefined && (typeof args.query !== "string" || !args.query || args.query.length > 300))
    return invalid("query must be a non-empty string, at most 300 characters.");
  if (args.selector !== undefined && (typeof args.selector !== "string" || !args.selector || args.selector.length > 1000))
    return invalid("selector must be a non-empty CSS selector, at most 1000 characters.");
  if (args.includeRect !== undefined && typeof args.includeRect !== "boolean")
    return invalid("includeRect must be a boolean.");
  return { operation: "snapshot", origins: [], generation: "", limit: limit as number,
    ...(args.role !== undefined ? { filterRole: args.role } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.selector !== undefined ? { filterSelector: args.selector } : {}),
    ...(args.includeRect === true ? { includeRect: true } : {}) };
}

function actCommandFrom(command: PageCommand, args: Record<string, unknown>): PageCommand | ToolFailure
{
  if (!command.locator && args.action !== "scroll")
    return invalid("This action needs a locator: ref, selector, role with name or query, or query.");
  command.action = args.action as PageAction;
  if (args.newTab !== undefined && (args.action !== "click" || typeof args.newTab !== "boolean"))
    return invalid("newTab is a boolean option of the click action.");
  command.newTab = args.newTab;
  if (args.label !== undefined && (args.action !== "highlight" || typeof args.label !== "string" || args.label.length > 200))
    return invalid("label is an optional string of the highlight action, at most 200 characters.");
  command.label = args.label;
  switch (command.action)
  {
    case "fill": case "type":
      if (typeof args.text !== "string" || args.text.length > 100_000)
        return invalid("fill/type requires text, at most 100,000 characters.");
      command.text = args.text;
      break;
    case "select":
      if (!Array.isArray(args.values) || args.values.length > 100 || args.values.some(value => typeof value !== "string" || value.length > 1000))
        return invalid("select requires values: an array of option values.");
      command.values = args.values;
      break;
    case "check":
      if (typeof args.checked !== "boolean")
        return invalid("check requires checked:true or checked:false.");
      command.checked = args.checked;
      break;
    case "press":
      if (typeof args.key !== "string" || !/^(?:(?:Control|Meta|Alt|Shift)\+)*(?:Enter|Tab|Escape|Backspace|Delete|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|[^+])$/.test(args.key))
        return invalid("press requires a key such as Enter, Escape, Tab or Control+a.");
      command.key = args.key;
      break;
    case "scroll":
      if (args.x === undefined && args.y === undefined || [args.x ?? 0, args.y ?? 0].some(value => typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 100_000))
        return invalid("scroll requires finite x/y offsets, at most 100,000 pixels.");
      command.x = args.x as number | undefined;
      command.y = args.y as number | undefined;
      break;
    case "click": case "hover": case "highlight": break;
    default: return invalid("Unknown action. Use click, fill, type, select, check, press, scroll, hover or highlight.");
  }
  return command;
}

function commandFrom(operation: "snapshot" | "read" | "act", args: Record<string, unknown>): PageCommand | ToolFailure
{
  if (operation === "snapshot")
    return snapshotCommandFrom(args);
  const refused = unknownArgument(args, ["tabId", "frameId", "ref", "selector", "role", "name", "query",
    ...(operation === "read" ? ["limit", "format", "all", "nth", "includeHidden"] : ["action", "text", "values", "checked", "key", "x", "y", "newTab", "label"])],
  operation === "read" ? "page.read takes tabId and optional frameId, one locator (ref, selector, role with name or query, or query), format, limit, all, nth and includeHidden."
    : "page.act takes tabId, action, one locator (ref, selector, role with name or query, or query), optional frameId and the fields of its action.") ?? frameIdInvalid(args);
  if (refused)
    return refused;
  const locator = locatorFrom(args);
  if (locator && "ok" in locator)
    return locator;
  const limit = args.limit ?? 20_000;
  if (!integer(limit) || (limit as number) < 1 || (limit as number) > 100_000)
    return invalid("limit must be an integer between 1 and 100000.");
  const command: PageCommand = { operation, origins: [], generation: "", limit: limit as number, locator };
  if (operation === "read")
  {
    if (args.format !== undefined && args.format !== "text" && args.format !== "html")
      return invalid("format must be text or html.");
    if (args.all !== undefined && typeof args.all !== "boolean" || args.includeHidden !== undefined && typeof args.includeHidden !== "boolean")
      return invalid(`${typeof args.all === "boolean" || args.all === undefined ? "includeHidden" : "all"} must be a boolean.`);
    if (args.nth !== undefined && (!integer(args.nth) || (args.nth as number) > 10_000))
      return invalid("nth must be an integer from 0 (the first match) to 10000.");
    if ((args.all === true || args.nth !== undefined) && (!locator || locator.ref !== undefined || args.all === true && args.nth !== undefined))
      return invalid("all and nth take a selector, role or query locator, and only one of them.");
    command.format = args.format;
    command.all = args.all === true;
    command.nth = args.nth as number | undefined;
    command.includeHidden = args.includeHidden === true;
    return command;
  }
  else if (operation === "act")
    return actCommandFrom(command, args);
  else throw new Error("Unknown page operation.");
}

export type FrameTarget = { frameId: number; documentId?: string; target: chrome.scripting.InjectionTarget };

// Binds a ref to the frame and document of its snapshot; a fallback locator uses frameId or the top frame.
// Sets the command's generation, page-local ref and the one origin the injected code may run in.
export async function frameTarget(tab: chrome.tabs.Tab, origin: string, args: Record<string, unknown>, command: PageCommand): Promise<FrameTarget | ToolFailure>
{
  const tabId = tab.id!;
  const history = snapshots.get(tabId) ?? [];
  let frameId = (args.frameId as number | undefined) ?? 0;
  let snapshot: SnapshotRecord | undefined;
  if (command.locator?.ref)
  {
    const parts = /^([a-f0-9-]{36})\.(\d+)\.(e\d+)$/.exec(command.locator.ref);
    snapshot = parts ? history.find(item => item.generation === parts[1] && item.url === tab.url) : undefined;
    if (!parts || !snapshot)
      return { ok: false, code: "stale_ref", message: "Stale element ref. Take a new page.snapshot." };
    if (args.frameId !== undefined && frameId !== Number(parts[2]))
      return invalid("frameId disagrees with the ref's frame.");
    frameId = Number(parts[2]);
    command.generation = parts[1];
    command.locator = { ref: parts[3] };
  }
  else snapshot = [...history].reverse().find(item => item.url === tab.url);
  const frame = snapshot?.frames.find(frame => frame.frameId === frameId);
  if (frameId !== 0 && !frame)
    return { ok: false, code: "stale_ref", message: "Take a snapshot to select a granted frame first." };
  const frameOrigin = frameId === 0 ? origin : frame!.origin;
  const denied = await siteAccess.check(frameOrigin);
  if (denied)
    return denied;
  command.origins = [frameOrigin];
  return frame && (command.locator?.ref || frameId !== 0) ? { frameId, documentId: frame.documentId, target: { tabId, documentIds: [frame.documentId] } }
    : { frameId, target: { tabId, frameIds: [0] } };
}

async function runSnapshot(tab: chrome.tabs.Tab, command: PageCommand, filterFrameId: number | undefined): Promise<ToolResult>
{
  const tabId = tab.id!;
  command.generation = crypto.randomUUID();
  command.origins = await siteAccess.allowed();
  const target: chrome.scripting.InjectionTarget = filterFrameId === 0 ? { tabId, frameIds: [0] } : { tabId, allFrames: true };
  const results = await chrome.scripting.executeScript({ target, func: pageDocument, args: [command] });
  const badSelector = results.find(item => item.result && !item.result.ok && item.result.code === "tool_args_invalid");
  if (badSelector?.result && !badSelector.result.ok)
    return badSelector.result;
  if (!results.some(result => result.frameId === 0 && result.result?.ok))
    return missing("The main page changed or could not be read. Take another snapshot.");
  const frames: { frameId: number; documentId: string; origin: string }[] = [];
  const blockedFrames: { origin: string; frameId?: number }[] = [];
  const block = (origin: string, frameId?: number) =>
  {
    const known = blockedFrames.find(frame => frame.origin === origin);
    if (!known)
      blockedFrames.push({ origin, ...(frameId === undefined ? {} : { frameId }) });
    else if (frameId !== undefined)
      known.frameId ??= frameId;
  };
  const elements = [];
  let truncated = false;
  for (const injection of results.sort((a, b) => a.frameId - b.frameId))
  {
    const result = injection.result;
    if (result && !result.ok && result.origin)
      block(result.origin, injection.frameId);
    if (!result?.ok)
      continue;
    frames.push({ frameId: injection.frameId, documentId: injection.documentId, origin: result.origin! });
    for (const origin of result.blockedFrames ?? [])
      block(origin);
    if (filterFrameId !== undefined && injection.frameId !== filterFrameId)
      continue;
    for (const element of result.elements ?? [])
      if (elements.length < command.limit)
        elements.push({ ...element, ref: `${command.generation}.${injection.frameId}.${element.ref}`, frameId: injection.frameId });
      else truncated = true;
    truncated ||= result.truncated === true;
  }
  if (filterFrameId !== undefined && !frames.some(frame => frame.frameId === filterFrameId))
    return missing(`Frame ${filterFrameId} is not present or its origin is not approved. Take a full page.snapshot to list frames.`);
  const previous = snapshots.get(tabId) ?? [];
  const kept = previous.filter(item => item.url === tab.url!).slice(-(maxSnapshotHistory - 1));
  kept.push({ generation: command.generation, url: tab.url!, frames });
  snapshots.set(tabId, kept);
  return { ok: true, value: { status: "snapshot", tabId, url: tab.url!.slice(0, 2000), title: (tab.title ?? "").slice(0, 300),
    generation: command.generation, frames: frames.map(({ frameId, origin }) => ({ frameId, origin })),
    ...(blockedFrames.length ? { blockedFrames } : {}), elements, truncated } };
}

async function runDocument(operation: "snapshot" | "read" | "act", args: unknown): Promise<ToolResult>
{
  if (!isRecord(args))
    return invalid("Use an argument object.");
  const command = commandFrom(operation, args);
  if ("ok" in command)
    return command;
  const selected = await tabFor(args);
  if ("ok" in selected)
    return selected;
  const { tab, origin } = selected;
  const tabId = tab.id!;
  if (busy.has(tabId))
    return tabBusy;
  busy.add(tabId);
  try
  {
    if (operation === "snapshot")
      return await runSnapshot(tab, command, args.frameId as number | undefined);
    const located = await frameTarget(tab, origin, args, command);
    if ("ok" in located)
      return located;
    const { frameId, target } = located;
    const [result] = await chrome.scripting.executeScript({ target, func: pageDocument, args: [command] });
    if (!result?.result)
      return missing("The document changed during the operation. Inspect it before trying again.");
    if (!result.result.ok)
      return { ok: false, code: result.result.code, message: result.result.message };
    if (result.result.status === "link")
    {
      const url = result.result.url!;
      const opened = await chrome.tabs.create({ url, active: false, openerTabId: tabId, windowId: tab.windowId });
      await agentTabs.record(opened.id);
      return { ok: true, value: { status: "openedInNewTab", tabId, frameId, newTabId: opened.id, url: url.slice(0, 2000) } };
    }
    return { ok: true, value: { ...result.result, tabId, frameId } };
  }
  catch
  {
    return missing("The page or its permission changed, or scripting is unavailable. Inspect the page before retrying an action.");
  }
  finally
  {
    busy.delete(tabId);
  }
}

type WaitForSpec = { state: "visible" | "hidden"; timeoutMs: number; filterFrameId?: number;
  waitText?: string; filterRole?: string; query?: string; filterSelector?: string };

const nonEmptyString = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

function waitForSpecFrom(args: unknown): WaitForSpec | ToolFailure
{
  if (!isRecord(args))
    return invalid("Use an argument object.");
  const refused = unknownArgument(args, ["tabId", "frameId", "text", "role", "query", "selector", "state", "timeoutMs"],
    "page.waitFor takes tabId, at least one of text, role, query or selector, and optional frameId, state (visible or hidden) and timeoutMs (100 to 12000).") ?? frameIdInvalid(args);
  if (refused)
    return refused;
  if (args.text !== undefined && !nonEmptyString(args.text, 300))
    return invalid("text must be a non-empty string, at most 300 characters.");
  if (args.role !== undefined && !nonEmptyString(args.role, 100))
    return invalid("role must be a non-empty string, at most 100 characters.");
  if (args.query !== undefined && !nonEmptyString(args.query, 300))
    return invalid("query must be a non-empty string, at most 300 characters.");
  if (args.selector !== undefined && !nonEmptyString(args.selector, 1000))
    return invalid("selector must be a non-empty CSS selector, at most 1000 characters.");
  if (args.text === undefined && args.role === undefined && args.query === undefined && args.selector === undefined)
    return invalid("page.waitFor requires at least one of text, role, query or selector.");
  const state = (args.state ?? "visible") as string;
  if (state !== "visible" && state !== "hidden")
    return invalid("state must be visible or hidden.");
  const timeoutMs = (args.timeoutMs ?? 5000) as number;
  if (!integer(timeoutMs) || timeoutMs < 100 || timeoutMs > 12_000)
    return invalid("timeoutMs must be an integer between 100 and 12000.");
  return { state, timeoutMs, filterFrameId: args.frameId as number | undefined,
    ...(args.text !== undefined ? { waitText: args.text } : {}),
    ...(args.role !== undefined ? { filterRole: args.role } : {}),
    ...(args.query !== undefined ? { query: args.query } : {}),
    ...(args.selector !== undefined ? { filterSelector: args.selector } : {}) };
}

async function runWaitFor(args: unknown): Promise<ToolResult>
{
  const spec = waitForSpecFrom(args);
  if ("ok" in spec)
    return spec;
  const selected = await tabFor(args);
  if ("ok" in selected)
    return selected;
  const tabId = selected.tab.id!;
  if (busy.has(tabId))
    return tabBusy;
  busy.add(tabId);
  const started = Date.now();
  const { state, timeoutMs, filterFrameId } = spec;
  const target: chrome.scripting.InjectionTarget = filterFrameId === 0 ? { tabId, frameIds: [0] } : { tabId, allFrames: true };
  try
  {
    while (true)
    {
      const current = await tabFor(args);
      if ("ok" in current)
        return current;
      const command: PageCommand = { operation: "check", origins: await siteAccess.allowed(), generation: "", limit: 1,
        ...(spec.waitText !== undefined ? { waitText: spec.waitText } : {}),
        ...(spec.filterRole !== undefined ? { filterRole: spec.filterRole } : {}),
        ...(spec.query !== undefined ? { query: spec.query } : {}),
        ...(spec.filterSelector !== undefined ? { filterSelector: spec.filterSelector } : {}) };
      const results = await chrome.scripting.executeScript({ target, func: pageDocument, args: [command] });
      const badSelector = results.find(item => item.result && !item.result.ok && item.result.code === "tool_args_invalid");
      if (badSelector?.result && !badSelector.result.ok)
        return badSelector.result;
      const relevant = results.filter(item => item.result?.ok && (filterFrameId === undefined || item.frameId === filterFrameId));
      const hit = relevant.find(item => item.result?.ok && item.result.matched);
      if (state === "visible" && hit && hit.result?.ok)
        return { ok: true, value: { status: "matched", tabId, state, elapsedMs: Date.now() - started, frameId: hit.frameId,
          ...(hit.result.match ? { match: hit.result.match } : {}) } };
      if (state === "hidden" && relevant.length > 0 && !hit)
        return { ok: true, value: { status: "matched", tabId, state, elapsedMs: Date.now() - started,
          ...(filterFrameId !== undefined ? { frameId: filterFrameId } : {}) } };
      const remaining = timeoutMs - (Date.now() - started);
      if (remaining <= 0)
        return { ok: false, code: "wait_timeout", message: `Timed out after ${timeoutMs} ms waiting for the condition to become ${state}.` };
      await sleep(Math.min(250, remaining));
    }
  }
  catch
  {
    return missing("The page or its permission changed, or scripting is unavailable. Inspect the page before retrying.");
  }
  finally
  {
    busy.delete(tabId);
  }
}

const metadata = { section: "page", group: "control", hosts: [], sensitive: false };
const maxRequestUrls = 10;

async function accessOrigins(operation: "requestAccess" | "accessStatus", args: unknown): Promise<string[] | ToolFailure>
{
  const usage = `Supply exactly one of url (http(s)), tabId or urls (1 to ${maxRequestUrls} http(s) URLs for one approval)`
    + `${operation === "requestAccess" ? "; requestAccess also accepts retry:true after a denial or expiry" : ""}.`;
  if (!isRecord(args))
    return invalid(usage);
  const refused = unknownArgument(args, ["url", "tabId", "urls", ...(operation === "requestAccess" ? ["retry"] : [])], usage);
  if (refused)
    return refused;
  if ([args.url, args.tabId, args.urls].filter(value => value !== undefined).length !== 1)
    return invalid(usage);
  if (args.tabId !== undefined && !integer(args.tabId))
    return invalid("tabId must be a tab number from page.tabs.");
  if (args.retry !== undefined && typeof args.retry !== "boolean")
    return invalid("retry must be a boolean.");
  if (args.urls !== undefined && (!Array.isArray(args.urls) || !args.urls.length || args.urls.length > maxRequestUrls))
    return invalid(`urls must be an array of 1 to ${maxRequestUrls} http(s) URLs.`);
  const tab = args.tabId === undefined ? null : await chrome.tabs.get(args.tabId as number).catch(() => null);
  const urls: unknown[] = Array.isArray(args.urls) ? args.urls
    : [args.tabId === undefined ? args.url : tab?.url || tab && await agentTabs.url(args.tabId as number)];
  const origins: string[] = [];
  for (const [index, url] of urls.entries())
  {
    const origin = webOrigin(url);
    if (!origin)
      return invalid(args.urls !== undefined ? `urls[${index}] is not an http(s) URL without credentials.`
        : args.tabId !== undefined ? `${tab ? "The tab URL is unavailable: the browser shows URLs only of approved sites and of tabs an agent opened."
          : "The tab is closed."} Supply its explicit http(s) URL without credentials.` : "url must be an http(s) URL without credentials.");
    if (!origins.includes(origin))
      origins.push(origin);
  }
  return origins;
}

export const pageTools: BrowserTool[] = [
  { ...metadata, id: "page.tabs", title: "List tabs on approved sites", async run(args)
  {
    if (args !== undefined && !isRecord(args))
      return invalid("page.tabs takes no arguments.");
    const refused = args === undefined ? undefined : unknownArgument(args, [], "page.tabs takes no arguments.");
    if (refused)
      return refused;
    const origins = await siteAccess.allowed();
    const tabs = (await chrome.tabs.query({})).filter(tab => tab.id !== undefined && origins.includes(webOrigin(tab.url) ?? ""));
    return { ok: true, value: { tabs: tabs.map(tab => ({ tabId: tab.id, windowId: tab.windowId, url: tab.url!.slice(0, 2000), title: (tab.title ?? "").slice(0, 300), active: tab.active })) } };
  } },
  ...(["requestAccess", "accessStatus"] as const).map((operation): BrowserTool => ({ ...metadata, id: `page.${operation}`,
    title: operation === "requestAccess" ? "Request access to a site" : "Check site approval status", async run(args, _files, context)
    {
      const origins = await accessOrigins(operation, args);
      if (!Array.isArray(origins))
        return origins;
      const many = isRecord(args) && args.urls !== undefined;
      let sites: unknown[];
      if (operation === "accessStatus")
      {
        const stored = await siteAccess.read();
        await siteAccess.badge();
        sites = [];
        for (const origin of origins)
        {
          const site = stored.find(item => item.origin === origin);
          sites.push(site?.status === "approved" && await siteAccess.check(origin) ? { origin, status: "permission_missing" } : site ?? { origin, status: "not_requested" });
        }
      }
      else if (operation === "requestAccess")
      {
        const requested = await siteAccess.requestMany(origins, context?.caller ?? "agent", isRecord(args) && args.retry === true).catch(error =>
        {
          if (error instanceof SiteCapacityError)
            return { ok: false, code: "tool_denied", message: error.message } as const;
          throw error;
        });
        if ("ok" in requested)
          return requested;
        if (requested.some(site => site.status === "pending_approval"))
          void openApproval("page-control").catch(() => {});
        sites = requested;
      }
      else throw new Error("Unknown access operation.");
      return { ok: true, value: many ? { sites } : sites[0] };
    } })),
  ...(["snapshot", "read", "act"] as const).map((operation): BrowserTool => ({ ...metadata, id: `page.${operation}`,
    title: { snapshot: "Inspect page elements", read: "Read page text or HTML", act: "Prepare work on the page" }[operation],
    checkAccess: checkTab, run: args => runDocument(operation, args) })),
  { ...metadata, id: "page.waitFor", title: "Wait for text or an element", checkAccess: checkTab, run: runWaitFor },
  { ...metadata, id: "page.screenshot", title: "Capture the visible page (file only)", sensitive: true, checkAccess: checkTab, async run(args)
  {
    const usage = "page.screenshot takes tabId and optional JPEG quality from 1 to 100. Use CLI --out <file>.";
    if (!isRecord(args))
      return invalid(usage);
    const refused = unknownArgument(args, ["tabId", "quality"], usage);
    if (refused)
      return refused;
    if (args.quality !== undefined && (!integer(args.quality) || (args.quality as number) < 1 || (args.quality as number) > 100))
      return invalid("quality must be an integer from 1 to 100.");
    const selected = await tabFor(args);
    if ("ok" in selected)
      return selected;
    const { tab } = selected;
    const current = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0];
    if (!tab.active || current?.id !== tab.id)
      return missing("The requested tab must be active in its window. Ask the user to select it.");
    let dataUrl: string;
    try
    {
      dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "jpeg", quality: (args.quality as number | undefined) ?? 60 });
    }
    catch
    {
      return { ok: false, code: "permission_missing", message: "Chrome needs an activeTab grant to capture this page. Click the extension icon on this tab, then retry." };
    }
    const after = (await chrome.tabs.query({ active: true, windowId: tab.windowId }))[0];
    if (after?.id !== tab.id || after.url !== tab.url || await siteAccess.check(selected.origin))
      return missing("The active page or its grant changed during capture. The image was discarded.");
    if (dataUrl.length > 800_000)
      return { ok: false, code: "result_too_large", message: "The screenshot exceeds the response cap. Retry with a lower quality." };
    return { ok: true, value: { status: "captured", tabId: tab.id, mimeType: "image/jpeg", dataUrl } };
  } },
];
