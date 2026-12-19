import type { BrowserTool } from "../../browserTool.ts";
import { accountRule, booleanRule, gmailArgs, isFailure, tabIdRule } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { stepFailure } from "./gmailTabs.ts";
import { readFilters } from "./gmailFilterFormat.ts";
import { readFreshFilters } from "./gmailFilterDialog.ts";
import { runSync, syncTab } from "./gmailSync.ts";

const callMs = 26_000;
const usage = "Use no --args for the Gmail tab the user viewed last, or --args with account (the signed-in Gmail address) or tabId (a Gmail tab from page.tabs), optionally fresh:true to open a fresh Gmail tab for the read and close it afterwards.";
const rules: Record<string, ArgRule> = {
  account: accountRule,
  tabId: tabIdRule,
  fresh: booleanRule("true to open a fresh Gmail tab for this read and close it afterwards"),
};

// Lists every filter of the account from Gmail's server (cache: "no-store"), or through a freshly opened background tab when
// fresh:true is passed. Reports criteria and actions, the label by its full name, fetchedAt, server historyId when present,
// and filters whose label reference no longer resolves or that archive mail without any label.
export const gmailFilters: BrowserTool = {
  id: "appdata.gmail.filters",
  section: "appdata",
  group: "gmail",
  title: "Gmail: list filters (read-only)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const deadline = Date.now() + callMs;
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    const fresh = fields.fresh === true;
    let step = "find the Gmail tab";
    try
    {
      const tab = await syncTab(fields.account as string | undefined, fields.tabId as number | undefined);
      if ("ok" in tab)
        return tab;
      let tabId = tab.tabId;
      let filters;
      let historyId: number | null;
      if (fresh)
      {
        step = `open a fresh Gmail tab and read the filters for ${tab.account}`;
        const read = await readFreshFilters(tab, deadline);
        tabId = read.tabId;
        ({ filters, historyId } = read);
      }
      else
      {
        step = `read the filters through tab ${tab.tabId}`;
        ({ filters, historyId } = await readFilters(calls => runSync(tab.tabId, tab.user, calls, Math.max(1_000, deadline - Date.now()))));
      }
      const fetchedAt = new Date().toISOString();
      const list = filters.map(entry => entry.filter);
      return { ok: true, value: { account: tab.account, tabId, fresh, fetchedAt, ...(historyId === null ? {} : { historyId }),
        count: list.length, labelMissing: list.filter(filter => filter.labelMissing).length,
        archivesWithoutLabel: list.filter(filter => filter.archivesWithoutLabel).length, filters: list } };
    }
    catch (error)
    {
      return stepFailure("read the Gmail filters", step, error);
    }
  },
};
