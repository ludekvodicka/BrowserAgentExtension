import { isRecord } from "../../../../../shared/protocol.ts";
import type { BrowserTool } from "../../browserTool.ts";
import { addresses, attachAll, draftOf, filesProblem, isBody, setBody, textHtml, withReplyText } from "./outlookCompose.ts";
import { isFailure, isOutlookId, isTabId, ok, outlookFirst, outlookHosts, outlookIn, outlookPageScripts, outlookTabs, readOpen, refusal } from "./outlookTabs.ts";

const allowedKeys = new Set(["id", "tabId", "body", "replyAll"]);

// The message to answer and the tabs to try: the message id given, else the newest message of the message or conversation open in
// Outlook that the user received. A conversation also holds the user's own sent replies, which are no reply target.
async function target(id: string | undefined, tabId: number | undefined)
{
  if (id !== undefined)
  {
    const tabs = await outlookTabs(tabId);
    return isFailure(tabs) ? tabs : { tabs, id };
  }
  const open = await readOpen(tabId);
  if (isFailure(open))
    return open;
  if (!ok(open.response))
    return refusal("read the open message", open.response);
  const sent = await outlookIn(open.tab, { method: "GET", path: "/api/v2.0/me/mailfolders/sentitems?$select=Id" });
  if (isFailure(sent))
    return sent;
  const sentId = ok(sent) ? (sent.body as { Id?: unknown } | null)?.Id : undefined;
  if (typeof sentId !== "string")
    return refusal("read the Sent Items folder", sent);
  const newest = open.messages.find(message => message.IsDraft !== true && message.ParentFolderId !== sentId)?.Id;
  if (!isOutlookId(newest))
    return { ok: false as const, code: "tab_not_ready" as const, message: `The message open in tab ${open.tab.id} holds no received message to reply to; pass the message id.` };
  const others = await outlookTabs(tabId);
  return { tabs: [open.tab, ...isFailure(others) ? [] : others.filter(tab => tab.id !== open.tab.id)], id: newest };
}

// Creates Outlook's own reply draft (with the quoted message), writes the text above the quote and attaches the files. The user sends it.
export const outlookReply: BrowserTool = {
  id: "appdata.outlook.reply",
  section: "appdata",
  group: "outlook",
  title: "Outlook: draft a reply (never sends)",
  hosts: outlookHosts,
  sensitive: false,
  acceptsFiles: true,
  pageScripts: outlookPageScripts,
  async run(args = {}, files = [])
  {
    if (!isRecord(args) || Object.keys(args).some(key => !allowedKeys.has(key)) || !(args.id === undefined || isOutlookId(args.id)) || !isTabId(args.tabId)
      || !isBody(args.body) || !(args.replyAll === undefined || typeof args.replyAll === "boolean"))
      return { ok: false, code: "tool_args_invalid", message: "Use --args with optional id (a message Id from appdata.outlook.mail; without it the message open in Outlook), tabId (an Outlook tab from page.tabs), body (plain text) and replyAll (true for reply to all); attach files with --file." };
    const tooLarge = filesProblem(files);
    if (tooLarge)
      return { ok: false, code: "tool_args_invalid", message: tooLarge };
    try
    {
      const message = await target(args.id, args.tabId);
      if ("ok" in message)
        return message;
      const created = await outlookFirst(message.tabs, { method: "POST", html: true, body: {},
        path: `/api/v2.0/me/messages/${encodeURIComponent(message.id)}/${args.replyAll ? "createreplyall" : "createreply"}` });
      if (isFailure(created))
        return created;
      const draft = draftOf(created.response);
      if (!draft)
        return refusal("create the reply draft", created.response);
      if (args.body)
      {
        const content = draft.Body?.Content ?? "";
        const failed = await setBody(created.tab, draft, withReplyText(draft.Body?.ContentType?.toLowerCase() === "html" ? content : textHtml(content), args.body as string));
        if (failed)
          return failed;
      }
      const attached = await attachAll(created.tab, draft, files);
      if (!Array.isArray(attached))
        return attached;
      return { ok: true, value: { tabId: created.tab.id, id: draft.Id, inReplyTo: message.id, replyAll: args.replyAll === true, webLink: draft.WebLink ?? null,
        subject: draft.Subject ?? "", to: addresses(draft.ToRecipients), cc: addresses(draft.CcRecipients), bodyLength: (args.body as string | undefined)?.length ?? 0, attached } };
    }
    catch
    {
      return { ok: false, code: "extension_error", message: "Could not prepare the Outlook reply. Look in Outlook's Drafts folder before retrying, or reload the extension." };
    }
  },
};
