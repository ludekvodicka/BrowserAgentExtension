import { base64ByteLength, isRecord, maxFileBytes } from "../../../../../shared/protocol.ts";
import type { BrowserTool } from "../../browserTool.ts";
import { isFailure, isOutlookId, isTabId, ok, outlookFirst, outlookHosts, outlookIn, outlookPageScripts, outlookTabs, refusal } from "./outlookTabs.ts";

type Attachment = { "@odata.type"?: unknown; Name?: unknown; ContentType?: unknown; Size?: unknown; ContentBytes?: unknown };
const fileType = "#Microsoft.OutlookServices.FileAttachment";
const tooLarge = { ok: false as const, code: "result_too_large" as const, message: "The attachment exceeds the 25 MB limit and was not written; save it from Outlook by hand." };

// Returns one attachment's bytes into the CLI's --out file through Outlook's API: no browser download and no Save dialog.
export const outlookAttachment: BrowserTool = {
  id: "appdata.outlook.attachment",
  section: "appdata",
  group: "outlook",
  title: "Outlook: save an attachment to a file",
  hosts: outlookHosts,
  sensitive: true,
  pageScripts: outlookPageScripts,
  async run(args)
  {
    if (!isRecord(args) || Object.keys(args).some(key => !["messageId", "id", "tabId"].includes(key)) || !isOutlookId(args.messageId) || !isOutlookId(args.id) || !isTabId(args.tabId))
      return { ok: false, code: "tool_args_invalid", message: "Use --args {\"messageId\":\"<message Id>\",\"id\":\"<attachment Id>\"} with ids from appdata.outlook.mail attachments.list, optional tabId, and --out <file>." };
    try
    {
      const tabs = await outlookTabs(args.tabId);
      if (isFailure(tabs))
        return tabs;
      const path = `/api/v2.0/me/messages/${encodeURIComponent(args.messageId)}/attachments/${encodeURIComponent(args.id)}`;
      // The size check comes before the content, so a large file never enters the page's memory.
      const head = await outlookFirst(tabs, { method: "GET", path: `${path}?$select=Name,ContentType,Size` });
      if (isFailure(head))
        return head;
      if (!ok(head.response))
        return refusal("read the attachment", head.response);
      const meta = head.response.body as Attachment;
      if (meta["@odata.type"] !== fileType)
        return { ok: false, code: "tool_args_invalid", message: "The attachment is an attached message or a cloud link, not a file; open it in Outlook." };
      if (typeof meta.Size === "number" && meta.Size > maxFileBytes)
        return tooLarge;
      const full = await outlookIn(head.tab, { method: "GET", path });
      if (isFailure(full))
        return full;
      if (!ok(full))
        return refusal("read the attachment", full);
      const data = (full.body as Attachment).ContentBytes;
      if (typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
        throw new Error("Missing attachment content.");
      if (base64ByteLength(data) > maxFileBytes)
        return tooLarge;
      return { ok: true, value: { tabId: head.tab.id, messageId: args.messageId, id: args.id, name: typeof meta.Name === "string" ? meta.Name : null,
        contentType: typeof meta.ContentType === "string" ? meta.ContentType : null, bytes: base64ByteLength(data) }, file: { data } };
    }
    catch
    {
      return { ok: false, code: "extension_error", message: "Could not save the Outlook attachment. Check the open Outlook tab and retry, or reload the extension." };
    }
  },
};
