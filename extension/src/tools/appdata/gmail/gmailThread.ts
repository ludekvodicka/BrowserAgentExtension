import type { BrowserTool } from "../../browserTool.ts";
import { gmailArgs, isFailure } from "./gmailArgs.ts";
import { conversationRules, conversationSelection, conversationTab, readThread, stepFailure } from "./gmailTabs.ts";

const usage = "Use no --args, or --args with account (the Gmail address whose open conversation to read), tabId (a Gmail tab from page.tabs) and threadId (from appdata.gmail.search, beside account or tabId).";

export const gmailThread: BrowserTool = {
  id: "appdata.gmail.thread",
  section: "appdata",
  group: "gmail",
  title: "Gmail: read the open conversation (read-only)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const fields = gmailArgs(args, conversationRules, usage);
    if (isFailure(fields))
      return fields;
    const selection = conversationSelection(fields, usage);
    if ("ok" in selection)
      return selection;
    let step = "find the Gmail tab";
    try
    {
      const tab = await conversationTab(selection);
      if ("ok" in tab)
        return tab;
      step = `read conversation ${tab.info.threadId} through tab ${tab.tabId}`;
      const thread = await readThread(tab);
      return "ok" in thread ? thread : { ok: true, value: thread };
    }
    catch (error)
    {
      return stepFailure("read Gmail", step, error);
    }
  },
};
