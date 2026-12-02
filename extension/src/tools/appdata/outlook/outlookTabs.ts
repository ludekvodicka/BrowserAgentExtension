import type { PageScript, ToolFailure } from "../../browserTool.ts";
import { outlookMailPage } from "./outlookMailPage.ts";
import type { OutlookRequest } from "./outlookMailPage.ts";

export type OutlookResponse = { status: number; body: unknown };
type Tab = chrome.tabs.Tab & { id: number };

const hookFile = "hooks/outlookHook.js";
export const outlookHosts = ["https://outlook.cloud.microsoft/*"];
// Every Outlook tool lists the same hook; page script registration keeps one copy of it.
export const outlookPageScripts: PageScript[] = [{ id: "outlook-hook", file: hookFile, matches: outlookHosts }];
const idPattern = /^[A-Za-z0-9_=+-]{1,600}$/;
export const isOutlookId = (value: unknown): value is string => typeof value === "string" && idPattern.test(value);
export const isTabId = (value: unknown): value is number | undefined => value === undefined || typeof value === "number" && Number.isInteger(value) && value >= 0;
export const outlookAddress = /^[^\s@<>,;"]+@[^\s@<>,;"]+$/;

const describe = (tab: Tab) => `tab ${tab.id} ("${(tab.title ?? "").slice(0, 80)}")`;
const isMail = (tab: chrome.tabs.Tab) => /^https:\/\/outlook\.cloud\.microsoft\/mail(\/|$)/.test(tab.url ?? "");

// The message the tab shows, as a REST id. Outlook's address carries it in EWS form after /id/ (a conversation
// with conversation view on), or as ItemID= in an old deep link.
export function openMessageId(url: string | undefined): { id: string; conversation: boolean } | null
{
  try
  {
    const parsed = new URL(url ?? "");
    if (parsed.origin !== "https://outlook.cloud.microsoft")
      return null;
    const raw = /\/(?:id|read)\/([^/]+)/.exec(parsed.pathname)?.[1] ?? parsed.searchParams.get("ItemID");
    const id = raw && decodeURIComponent(raw).replaceAll("/", "-").replaceAll("+", "_");
    return isOutlookId(id) ? { id, conversation: /^A[AQ]Qk/.test(id) } : null;
  }
  catch
  {
    return null;
  }
}

// Outlook tabs in the order the tools try them: the tab tabId names alone, else mail tabs before calendar and
// other Outlook pages, each the most recently used first.
export async function outlookTabs(tabId: number | undefined): Promise<Tab[] | ToolFailure>
{
  const tabs = (await chrome.tabs.query({ url: outlookHosts, discarded: false })).filter((tab): tab is Tab => tab.id !== undefined);
  if (tabId !== undefined)
  {
    const tab = tabs.find(item => item.id === tabId);
    return tab ? [tab] : { ok: false, code: "tab_missing", message: `Tab ${tabId} is not an open Outlook tab; take an Outlook tab id from page.tabs, or omit tabId.` };
  }
  if (!tabs.length)
    return { ok: false, code: "tab_missing", message: "Open Outlook mail at outlook.cloud.microsoft in this browser profile, then request the tool again." };
  return tabs.sort((a, b) => Number(isMail(b)) - Number(isMail(a)) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
}

// Runs the request in one tab. A tab opened before the tool was enabled gets the hook now and sees the page's next request.
async function attempt(tab: Tab, request: OutlookRequest): Promise<OutlookResponse | "not_ready">
{
  const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: outlookMailPage, args: [request] });
  const result = injection?.result;
  if (!result)
    throw new Error("Missing Outlook result.");
  switch (result.kind)
  {
    case "response":
      return { status: result.status, body: result.body };
    case "hook_missing":
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: [hookFile] });
      return "not_ready";
    case "not_ready":
      return "not_ready";
    case "extension_error":
      throw new Error("Outlook request failed.");
    default: throw new Error("Unknown Outlook result.");
  }
}

const notReady = (tabs: Tab[]): ToolFailure => ({ ok: false, code: "tab_not_ready",
  message: `No fresh Outlook session in ${tabs.map(describe).join(", ")}. Open any message in Outlook ${describe(tabs[0])} (or reload it) so Outlook renews its session, then request the tool again.` });

// Tries the tabs in order and answers from the first one with a fresh session; later steps of the same call use that tab.
export async function outlookFirst(tabs: Tab[], request: OutlookRequest): Promise<{ tab: Tab; response: OutlookResponse } | ToolFailure>
{
  for (const tab of tabs)
  {
    const response = await attempt(tab, request);
    if (response !== "not_ready")
      return { tab, response };
  }
  return notReady(tabs);
}

export async function outlookIn(tab: Tab, request: OutlookRequest): Promise<OutlookResponse | ToolFailure>
{
  const response = await attempt(tab, request);
  return response === "not_ready" ? notReady([tab]) : response;
}

export const isFailure = (value: object): value is ToolFailure => "ok" in value;

// Outlook's own error code of a refused write; mail content never enters the message.
export function refusal(action: string, response: OutlookResponse): ToolFailure
{
  const error = response.body && typeof response.body === "object" && "error" in response.body ? (response.body as { error?: { code?: unknown } }).error : undefined;
  const code = typeof error?.code === "string" ? ` ${error.code.slice(0, 80)}` : "";
  return { ok: false, code: response.status === 400 || response.status === 404 ? "tool_args_invalid" : "extension_error",
    message: `Outlook refused to ${action} (HTTP ${response.status}${code}).` };
}

export const ok = (response: OutlookResponse) => response.status >= 200 && response.status < 300;

const messageFields = "Id,ConversationId,ReceivedDateTime,SentDateTime,From,ToRecipients,CcRecipients,ReplyTo,Subject,Body,IsRead,IsDraft,HasAttachments,Importance,ParentFolderId,WebLink";
const query = (entries: Record<string, string>) => Object.entries(entries).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&");
export const messagePath = (id: string) => `/api/v2.0/me/messages/${encodeURIComponent(id)}?${query({ $select: messageFields })}`;
// Outlook refuses $orderby beside a ConversationId filter, so the caller sorts.
export const conversationPath = (id: string) => `/api/v2.0/me/messages?${query({ $filter: `ConversationId eq '${id}'`, $top: "25", $select: messageFields })}`;

const received = (message: { ReceivedDateTime?: unknown }) => typeof message.ReceivedDateTime === "string" ? message.ReceivedDateTime : "";
const newestFirst = <T extends { ReceivedDateTime?: unknown }>(messages: T[]) => [...messages].sort((a, b) => received(b).localeCompare(received(a)));

// The tab with the message the user has open: the tab tabId names, else the most recently used tab whose address names a message.
export async function openMessageTab(tabId: number | undefined): Promise<{ tabs: Tab[]; open: { id: string; conversation: boolean } } | ToolFailure>
{
  const tabs = await outlookTabs(tabId);
  if (isFailure(tabs))
    return tabs;
  const shown = [...tabs].sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)).find(tab => openMessageId(tab.url));
  if (!shown)
    return { ok: false, code: "tab_not_ready", message: tabId === undefined
      ? "No Outlook tab shows an open message. Open the message in Outlook (or pass its id), then request the tool again."
      : `Outlook ${describe(tabs[0])} shows no open message. Open the message there (or pass its id), then request the tool again.` };
  return { tabs: [shown, ...tabs.filter(tab => tab !== shown)], open: openMessageId(shown.url)! };
}

// The messages of the open message or conversation, newest first; the user's unsent drafts in the conversation are left out.
export async function readOpen(tabId: number | undefined): Promise<{ tab: Tab; response: OutlookResponse; messages: Record<string, unknown>[] } | ToolFailure>
{
  const target = await openMessageTab(tabId);
  if (isFailure(target))
    return target;
  const read = await outlookFirst(target.tabs, { method: "GET", path: target.open.conversation ? conversationPath(target.open.id) : messagePath(target.open.id) });
  if (isFailure(read))
    return read;
  if (!ok(read.response))
    return { ...read, messages: [] };
  const body = read.response.body as { value?: unknown } | null;
  const listed = target.open.conversation ? (Array.isArray(body?.value) ? (body.value as Record<string, unknown>[]).filter(message => message.IsDraft !== true) : [])
    : [body as Record<string, unknown>];
  return { ...read, messages: newestFirst(listed) };
}
