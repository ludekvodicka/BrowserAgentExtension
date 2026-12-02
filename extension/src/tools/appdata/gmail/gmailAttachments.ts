import type { BrowserTool } from "../../browserTool.ts";
import { gmailArgs, isFailure } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { conversationRules, conversationSelection, conversationTab, readThread, stepFailure } from "./gmailTabs.ts";

const idPattern = /^[0-9a-f]{8,24}:[0-9.]{1,20}$/;
// The native host fails a request 15 seconds after it arrives; a download still running then is reported as such.
const waitMs = 12_000;
const usage = "Use no --args, or --args with account, tabId (a Gmail tab from page.tabs), threadId (from appdata.gmail.search, beside account or tabId) and ids (attachment ids from appdata.gmail.thread).";
const rules: Record<string, ArgRule> = {
  ...conversationRules,
  ids: { type: "array", expected: "1 to 50 attachment ids from appdata.gmail.thread, such as [\"18f2a0c3d4e5f607:0.1\"]",
    valid: value => Array.isArray(value) && value.length > 0 && value.length <= 50 && value.every(id => typeof id === "string" && idPattern.test(id)) },
};

type Saved = { id: string; name: string; state: "complete" | "in_progress" | "interrupted"; path: string | null; bytes: number | null; error?: string };

// Gmail names come from the sender; keep them a plain file name inside the download folder.
export const safeFileName = (name: string) => [...name]
  .map(ch => ch.charCodeAt(0) <= 0x1f || "<>:\"/\\|?*".includes(ch) ? "_" : ch)
  .join("").replace(/^[\s.]+|[\s.]+$/g, "").slice(0, 150) || "attachment";

async function settle(id: number, deadline: number): Promise<Omit<Saved, "id" | "name">>
{
  for (;;)
  {
    const [item] = await chrome.downloads.search({ id });
    if (!item)
      return { state: "interrupted", path: null, bytes: null, error: "removed" };
    else if (item.state === "complete" || item.state === "interrupted" || Date.now() >= deadline)
      return { state: item.state, path: item.filename || null, bytes: item.state === "complete" ? item.fileSize : null, ...(item.error ? { error: item.error } : {}) };
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

export const gmailAttachments: BrowserTool = {
  id: "appdata.gmail.attachments",
  section: "appdata",
  group: "gmail",
  title: "Gmail: save attachments of the open conversation",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const deadline = Date.now() + waitMs;
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    const selection = conversationSelection(fields, usage);
    if ("ok" in selection)
      return selection;
    const ids = fields.ids as string[] | undefined;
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
      const wanted = ids === undefined ? listed : listed.filter(attachment => ids.includes(attachment.id!));
      const missing = ids === undefined ? [] : ids.filter(id => !listed.some(attachment => attachment.id === id));
      if (missing.length)
        return { ok: false, code: "tool_args_invalid", message: `The conversation has no attachment ${missing.join(", ")}; read appdata.gmail.thread for its ids.` };
      const folder = `browser-agent/gmail/${thread.threadId.replace(/^thread-[af]:/, "")}`;
      step = `download ${wanted.length} attachment(s)`;
      // All downloads start at once: one by one, a conversation with dozens of files outlasts the host's limit.
      const downloads = await Promise.all(wanted.map(attachment =>
      {
        const [th, attid] = attachment.id!.split(":");
        const url = `https://mail.google.com/mail/u/${tab.info.user}/?ui=2&ik=${tab.info.ik}&view=att&th=${th}&attid=${attid}&disp=safe&zw`;
        return chrome.downloads.download({ url, filename: `${folder}/${safeFileName(attachment.name)}`, conflictAction: "uniquify", saveAs: false });
      }));
      const saved: Saved[] = await Promise.all(wanted.map(async (attachment, index) => ({ id: attachment.id!, name: attachment.name, ...await settle(downloads[index], deadline) })));
      return { ok: true, value: { account: thread.account, tabId: thread.tabId, threadId: thread.threadId, subject: thread.subject, saved } };
    }
    catch (error)
    {
      return stepFailure("save the Gmail attachments", step, error);
    }
  },
};
