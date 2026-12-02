import type { BrowserTool } from "../../browserTool.ts";
import { accountRule, gmailArgs, isFailure, tabIdRule } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { namedTab, GmailStepError, stepFailure } from "./gmailTabs.ts";
import { gmailSearchPage } from "./gmailSearchPage.ts";

const hasControlChar = (text: string) => [...text].some(ch => ch.charCodeAt(0) <= 0x1f);
const usage = "Use --args with tabId (a Gmail tab from page.tabs; the search replaces what it shows), query (Gmail search syntax, one line, up to 500 characters), and optional account and limit (1 to 100, default 50).";
const rules: Record<string, ArgRule> = {
  account: accountRule,
  tabId: { ...tabIdRule, expected: "a Gmail tab the agent opened or the user named, from page.tabs or browser.tabs.open" },
  query: { type: "string", expected: "Gmail search syntax, one line of up to 500 characters", valid: value => typeof value === "string" && !!value.trim() && value.length <= 500 && !hasControlChar(value) },
  limit: { type: "number", expected: "a whole number from 1 to 100", valid: value => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 100 },
};

// Shows a Gmail search in the tab the caller names and returns the conversations of its first result page, so a caller can read them
// with appdata.gmail.thread or save their files one by one with appdata.gmail.attachments by threadId, without opening each one.
export const gmailSearch: BrowserTool = {
  id: "appdata.gmail.search",
  section: "appdata",
  group: "gmail",
  title: "Gmail: search conversations in a named tab (read-only)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    const missing = ["tabId", "query"].filter(key => fields[key] === undefined);
    if (missing.length)
      return { ok: false, code: "tool_args_invalid", message: `"${missing.join("\" and \"")}" ${missing.length > 1 ? "are" : "is"} required. ${usage}` };
    const query = (fields.query as string).trim();
    const tabId = fields.tabId as number;
    let step = `check Gmail tab ${tabId}`;
    try
    {
      const tab = await namedTab(tabId, fields.account as string | undefined);
      if ("ok" in tab)
        return tab;
      step = `show the search in tab ${tab.tabId}`;
      const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.tabId }, func: gmailSearchPage, args: [query, (fields.limit as number | undefined) ?? 50] });
      const result = injection?.result;
      switch (result?.kind)
      {
        case "results":
          return { ok: true, value: { account: tab.info.account, tabId: tab.tabId, query, range: result.range, truncated: result.truncated, threads: result.threads } };
        case "timeout":
          return { ok: false, code: "tab_not_ready", message: `Gmail in tab ${tab.tabId} did not show the search results within 10 seconds. Check that tab, then retry.` };
        case undefined:
          throw new GmailStepError(`the script in tab ${tab.tabId} returned no result; the tab navigated or reloaded`);
        default: throw new GmailStepError("the search script returned an unknown result");
      }
    }
    catch (error)
    {
      return stepFailure("search Gmail", step, error);
    }
  },
};
