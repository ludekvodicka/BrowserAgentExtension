import { isRecord } from "../../../../../shared/protocol.ts";
import type { BrowserTool } from "../../browserTool.ts";
import { attachAll, draftOf, filesProblem, isBody, isRecipients, recipients } from "./outlookCompose.ts";
import { isFailure, isTabId, outlookFirst, outlookHosts, outlookPageScripts, outlookTabs, refusal } from "./outlookTabs.ts";

const recipientFields = ["to", "cc", "bcc"] as const;
const allowedKeys = new Set<string>(["tabId", ...recipientFields, "subject", "body"]);

// Creates one message in Outlook's Drafts folder through Outlook's own API; nothing here can send it.
export const outlookDraft: BrowserTool = {
  id: "appdata.outlook.draft",
  section: "appdata",
  group: "outlook",
  title: "Outlook: create a new draft (never sends)",
  hosts: outlookHosts,
  sensitive: false,
  acceptsFiles: true,
  pageScripts: outlookPageScripts,
  async run(args = {}, files = [])
  {
    if (!isRecord(args) || Object.keys(args).some(key => !allowedKeys.has(key)) || !isTabId(args.tabId) || !recipientFields.every(field => isRecipients(args[field]))
      || !(args.subject === undefined || typeof args.subject === "string" && args.subject.length <= 500 && !/[\r\n]/.test(args.subject)) || !isBody(args.body))
      return { ok: false, code: "tool_args_invalid", message: "Use --args with optional to, cc, bcc (arrays of addresses), subject (one line), body (plain text) and tabId (an Outlook tab from page.tabs); attach files with --file." };
    const tooLarge = filesProblem(files);
    if (tooLarge)
      return { ok: false, code: "tool_args_invalid", message: tooLarge };
    try
    {
      const tabs = await outlookTabs(args.tabId);
      if (isFailure(tabs))
        return tabs;
      const created = await outlookFirst(tabs, { method: "POST", path: "/api/v2.0/me/messages", body: {
        Subject: args.subject ?? "", Body: { ContentType: "Text", Content: args.body ?? "" },
        ToRecipients: recipients(args.to), CcRecipients: recipients(args.cc), BccRecipients: recipients(args.bcc) } });
      if (isFailure(created))
        return created;
      const draft = draftOf(created.response);
      if (!draft)
        return refusal("create the draft", created.response);
      const attached = await attachAll(created.tab, draft, files);
      if (!Array.isArray(attached))
        return attached;
      return { ok: true, value: { tabId: created.tab.id, id: draft.Id, webLink: draft.WebLink ?? null, to: args.to ?? [], cc: args.cc ?? [], bcc: args.bcc ?? [],
        subject: args.subject ?? "", bodyLength: (args.body as string | undefined)?.length ?? 0, attached } };
    }
    catch
    {
      return { ok: false, code: "extension_error", message: "Could not create the Outlook draft. Look in Outlook's Drafts folder before retrying, or reload the extension." };
    }
  },
};
