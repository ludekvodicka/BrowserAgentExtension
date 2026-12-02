import { maxFileBytes } from "../../../../../shared/protocol.ts";
import type { BrowserTool } from "../../browserTool.ts";
import { normalizeMimeType } from "../../page/pageDownload.ts";
import { pageDownloadPage } from "../../page/pageDownloadPage.ts";
import { gmailArgs, invalidArgs, isFailure } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { conversationRules, conversationSelection, conversationTab, readThread, stepFailure } from "./gmailTabs.ts";

const idPattern = /^[0-9a-f]{8,24}:[0-9.]{1,20}$/;
const gmailOrigin = "https://mail.google.com";
// Gmail answers an attachment URL with a redirect to its attachment host, which allows the read from a Gmail page.
const attachmentOrigins = [gmailOrigin, "https://mail-attachment.googleusercontent.com"];
// The host answers the whole request within 30 seconds; the fetch gets what the tab and thread steps left of this.
const callMs = 27_000;
const usage = "Use no --args, or --args with account, tabId (a Gmail tab from page.tabs), threadId (from appdata.gmail.search, beside account or tabId) and id "
  + "(an attachment id from appdata.gmail.thread; without it the conversation must have exactly one attachment), and --out <file>.";
const rules: Record<string, ArgRule> = {
  ...conversationRules,
  id: { type: "string", expected: "an attachment id from appdata.gmail.thread, such as \"18f2a0c3d4e5f607:0.1\"", valid: value => typeof value === "string" && idPattern.test(value) },
};

// Fetches one attachment inside the Gmail tab and returns its bytes into the CLI's --out file. chrome.downloads is not used: Chromium
// opens the Save dialog for every download while "Ask where to save each file" is on (Brave's default), whatever saveAs says.
export const gmailAttachments: BrowserTool = {
  id: "appdata.gmail.attachments",
  section: "appdata",
  group: "gmail",
  title: "Gmail: save an attachment to a file",
  hosts: ["https://mail.google.com/*"],
  sensitive: true,
  async run(args = {})
  {
    const deadline = Date.now() + callMs;
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    const selection = conversationSelection(fields, usage);
    if ("ok" in selection)
      return selection;
    const id = fields.id as string | undefined;
    let step = "find the Gmail tab";
    try
    {
      const tab = await conversationTab(selection);
      if ("ok" in tab)
        return tab;
      step = `read conversation ${tab.info.threadId} through tab ${tab.tabId}`;
      const thread = await readThread(tab);
      if ("ok" in thread)
        return thread;
      const listed = thread.messages.flatMap(message => message.attachments).filter(attachment => attachment.id !== null);
      const attachment = id === undefined ? listed.length === 1 ? listed[0] : undefined : listed.find(item => item.id === id);
      if (!attachment)
        return id !== undefined
          ? invalidArgs(`The conversation has no attachment ${id}; read appdata.gmail.thread for its ids`, usage)
          : invalidArgs(listed.length ? `The conversation has ${listed.length} attachments (${listed.map(item => item.id).join(", ")}); name one as "id"` : "The conversation has no attachment", usage);
      const [th, attid] = attachment.id!.split(":");
      const url = `${gmailOrigin}/mail/u/${tab.info.user}/?ui=2&ik=${tab.info.ik}&view=att&th=${th}&attid=${attid}&disp=safe&zw`;
      step = `fetch attachment ${attachment.id} in tab ${tab.tabId}`;
      const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.tabId, frameIds: [0] }, world: "ISOLATED", func: pageDownloadPage,
        args: [url, gmailOrigin, attachmentOrigins, maxFileBytes, Math.max(1_000, deadline - Date.now())] });
      const result = injection?.result;
      switch (result?.kind)
      {
        case "ok":
          if (result.status < 200 || result.status >= 300)
            return { ok: false, code: "extension_error", message: `Gmail answered HTTP ${result.status} for attachment ${attachment.id}; nothing was written. Check the Gmail tab, then retry.` };
          return { ok: true, value: { account: thread.account, tabId: thread.tabId, threadId: thread.threadId, subject: thread.subject, id: attachment.id,
            name: attachment.name, mimeType: normalizeMimeType(result.contentType), bytes: result.bytes }, file: { data: result.data } };
        case "too_large":
          return { ok: false, code: "result_too_large", message: "The attachment exceeds the 25 MB limit and was not written; save it from Gmail by hand." };
        case "redirect_denied":
          return { ok: false, code: "extension_error", message: `Gmail sent attachment ${attachment.id} to ${result.finalOrigin ?? "another site"} instead of its attachment host (a sign-in page?); nothing was written. Check that the Gmail tab is signed in.` };
        case "timeout":
          return { ok: false, code: "extension_error", message: `Attachment ${attachment.id} did not arrive in time; nothing was written. Retry once.` };
        case "network_error":
          return { ok: false, code: "extension_error", message: `The request for attachment ${attachment.id} failed in tab ${tab.tabId}; nothing was written. Check the Gmail tab, then retry.` };
        case "origin_mismatch":
          return { ok: false, code: "tab_not_ready", message: `Tab ${tab.tabId} left Gmail before the attachment was fetched; nothing was written.` };
        case undefined:
          return { ok: false, code: "tab_not_ready", message: `Tab ${tab.tabId} navigated or reloaded during the fetch; nothing was written. Retry.` };
        default: throw new Error("Unknown attachment fetch result.");
      }
    }
    catch (error)
    {
      return stepFailure("save the Gmail attachment", step, error);
    }
  },
};
