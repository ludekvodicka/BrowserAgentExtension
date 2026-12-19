import type { BrowserTool } from "../../browserTool.ts";
import { accountRule, gmailArgs, invalidArgs, isFailure, tabIdRule } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { GmailStepError, stepFailure } from "./gmailTabs.ts";
import { filterDeleteBody, filterIdPattern, readFilters, writeFilter } from "./gmailFilterFormat.ts";
import { runSync, syncTab } from "./gmailSync.ts";
import type { SyncCall } from "./gmailSyncPage.ts";

const callMs = 27_000;
const usage = "Use --args with account (the signed-in Gmail address) or tabId, and id (a filter id from appdata.gmail.filters).";
const rules: Record<string, ArgRule> = {
  account: accountRule,
  tabId: tabIdRule,
  id: { type: "string", expected: "a filter id from appdata.gmail.filters, such as \"z0000001796382444520*2976971903312409846\"",
    valid: value => typeof value === "string" && filterIdPattern.test(value) },
};

// Deletes one Gmail filter by id through Gmail's own settings request and returns its definition, so the caller can recreate it.
// It changes no mail: a filter only acts on mail that arrives later.
export const gmailDeleteFilter: BrowserTool = {
  id: "appdata.gmail.deleteFilter",
  section: "appdata",
  group: "gmail",
  title: "Gmail: delete a filter (no mail is changed)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const deadline = Date.now() + callMs;
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    if (fields.id === undefined)
      return invalidArgs("\"id\" is required", usage);
    if (fields.tabId === undefined && fields.account === undefined)
      return invalidArgs("\"account\" or \"tabId\" is required to name the Gmail account", usage);
    let step = "find the Gmail tab";
    try
    {
      const tab = await syncTab(fields.account as string | undefined, fields.tabId as number | undefined);
      if ("ok" in tab)
        return tab;
      const sync = (calls: SyncCall[]) => runSync(tab.tabId, tab.user, calls, Math.max(1_000, deadline - Date.now()));
      step = `read the filters through tab ${tab.tabId}`;
      const found = (await readFilters(sync)).filters.find(({ filter }) => filter.id === fields.id);
      if (!found)
        return invalidArgs(`Gmail of ${tab.account} has no filter "${fields.id as string}"; take the id from appdata.gmail.filters of that account`, usage);
      step = `delete the filter through tab ${tab.tabId}`;
      const listed = async () => (await readFilters(sync)).filters.some(({ filter }) => filter.id === found.filter.id);
      await writeFilter(sync, filterDeleteBody(found.filter.id), "the deletion", async () => !await listed());
      step = `check the filter list through tab ${tab.tabId}`;
      if (await listed())
        throw new GmailStepError("Gmail accepted the deletion but still lists the filter");
      return { ok: true, value: { account: tab.account, tabId: tab.tabId, deleted: found.filter } };
    }
    catch (error)
    {
      return stepFailure("delete the Gmail filter", step, error);
    }
  },
};
