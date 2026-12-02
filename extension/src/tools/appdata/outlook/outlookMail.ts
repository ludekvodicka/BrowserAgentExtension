import { isRecord } from "../../../../../shared/protocol.ts";
import type { BrowserTool } from "../../browserTool.ts";
import { isFailure, isOutlookId, isTabId, messagePath, outlookFirst, outlookHosts, outlookPageScripts, outlookTabs, readOpen } from "./outlookTabs.ts";

const listFields = "Id,ConversationId,ReceivedDateTime,From,ToRecipients,Subject,BodyPreview,IsRead,HasAttachments,Importance";
const folderFields = "Id,DisplayName,ParentFolderId,ChildFolderCount,UnreadItemCount,TotalItemCount";
const attachmentFields = "Id,Name,ContentType,Size,IsInline";
const methods = "method folders.list (params: optional parent), messages.list (params: folder, optional since, top up to 100, skip, unreadOnly), "
  + "messages.get (params: id), messages.open (no params: the message open in Outlook, newest first when Outlook shows a conversation) "
  + "or attachments.list (params: id), and optional tabId beside method";
const example = "{\"method\":\"messages.list\",\"params\":{\"folder\":\"inbox\",\"top\":20}}";

type Params = Record<string, unknown>;
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const isCount = (max: number) => (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

function query(entries: Record<string, string | undefined>): string
{
  return Object.entries(entries).filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${encodeURIComponent(value!)}`).join("&");
}

// Builds the only Outlook REST paths the tool reads; anything else is refused before a tab is touched.
export function outlookMailPath(method: unknown, params: Params): string | null
{
  if (method === "folders.list")
  {
    if (!optional(params.parent, isOutlookId))
      return null;
    const base = params.parent ? `/api/v2.0/me/mailfolders/${encodeURIComponent(params.parent as string)}/childfolders` : "/api/v2.0/me/mailfolders";
    return `${base}?${query({ $top: "100", $select: folderFields })}`;
  }
  else if (method === "messages.list")
  {
    const since = params.since === undefined ? undefined : typeof params.since === "string" ? new Date(params.since) : null;
    if (!isOutlookId(params.folder) || since === null || (since && Number.isNaN(since.getTime())) || !optional(params.top, isCount(100))
      || !optional(params.skip, isCount(100_000)) || !optional(params.unreadOnly, value => typeof value === "boolean"))
      return null;
    const filter = [since && `ReceivedDateTime ge ${since.toISOString()}`, params.unreadOnly && "IsRead eq false"].filter(Boolean).join(" and ");
    const top = typeof params.top === "number" && params.top ? params.top : 25;
    const skip = typeof params.skip === "number" && params.skip ? params.skip : undefined;
    return `/api/v2.0/me/mailfolders/${encodeURIComponent(params.folder)}/messages?${query({
      $top: String(top), $skip: skip !== undefined ? String(skip) : undefined,
      $orderby: "ReceivedDateTime desc", $select: listFields, $filter: filter || undefined })}`;
  }
  else if (method === "messages.get")
    return isOutlookId(params.id) ? messagePath(params.id) : null;
  else if (method === "attachments.list")
    return isOutlookId(params.id) ? `/api/v2.0/me/messages/${encodeURIComponent(params.id)}/attachments?${query({ $select: attachmentFields })}` : null;
  else return null;
}

// Names what is wrong with the argument shape, so an agent that put params at the top level sees where they belong.
export function outlookMailArgsMessage(args: unknown): string
{
  const stray = isRecord(args) ? Object.keys(args).filter(key => !["method", "params", "tabId"].includes(key)) : [];
  const hint = stray.length ? `Put ${stray.join(", ")} inside "params". ` : "";
  return `${hint}Use --args like ${example}: ${methods}.`;
}

export const outlookMail: BrowserTool = {
  id: "appdata.outlook.mail",
  section: "appdata",
  group: "outlook",
  title: "Outlook: read mail (read-only)",
  hosts: outlookHosts,
  sensitive: false,
  pageScripts: outlookPageScripts,
  async run(args)
  {
    const params = isRecord(args) && Object.keys(args).every(key => ["method", "params", "tabId"].includes(key)) && isTabId(args.tabId)
      && isRecord(args.params ?? {}) ? (args.params ?? {}) as Params : null;
    const { method, tabId } = (args ?? {}) as { method?: unknown; tabId?: number };
    const open = params !== null && method === "messages.open" && !Object.keys(params).length;
    const path = params && !open ? outlookMailPath(method, params) : null;
    if (!open && !path)
      return { ok: false, code: "tool_args_invalid", message: outlookMailArgsMessage(args) };
    try
    {
      if (open)
      {
        const read = await readOpen(tabId);
        if (isFailure(read))
          return read;
        return { ok: true, value: { tabId: read.tab.id, status: read.response.status, body: read.messages.length ? { value: read.messages } : read.response.body } };
      }
      const tabs = await outlookTabs(tabId);
      if (isFailure(tabs))
        return tabs;
      const read = await outlookFirst(tabs, { method: "GET", path: path! });
      if (isFailure(read))
        return read;
      return { ok: true, value: { tabId: read.tab.id, status: read.response.status, body: read.response.body } };
    }
    catch
    {
      return { ok: false, code: "extension_error", message: "Could not read Outlook. Check the open Outlook tab and retry, or reload the extension." };
    }
  },
};
