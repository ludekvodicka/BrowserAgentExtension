import type { BrowserTool } from "../../browserTool.ts";
import { accountRule, gmailArgs, isFailure, tabIdRule } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { stepFailure } from "./gmailTabs.ts";
import { changeableSystemLabels, labelDefinitions, parseReply, runSync, stateBody, syncTab, systemLabels } from "./gmailSync.ts";

const callMs = 20_000;
const usage = "Use no --args for the Gmail tab the user viewed last, or --args with account (the signed-in Gmail address) or tabId (a Gmail tab from page.tabs).";
const rules: Record<string, ArgRule> = { account: accountRule, tabId: tabIdRule };

// Lists the account's labels as Gmail's own client loads them: user labels by full nested name and id, then the system labels.
export const gmailLabels: BrowserTool = {
  id: "appdata.gmail.labels",
  section: "appdata",
  group: "gmail",
  title: "Gmail: list labels (read-only)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    let step = "find the Gmail tab";
    try
    {
      const tab = await syncTab(fields.account as string | undefined, fields.tabId as number | undefined);
      if ("ok" in tab)
        return tab;
      step = `read the labels through tab ${tab.tabId}`;
      const [state] = await runSync(tab.tabId, tab.user, [{ endpoint: "s", body: stateBody(), keep: "text" }], callMs);
      const labels = labelDefinitions(parseReply(state, "the label request"));
      return { ok: true, value: { account: tab.account, tabId: tab.tabId, labels: labels.map(label => ({ ...label, type: "user" })),
        system: systemLabels.map(label => ({ ...label, type: "system", changeable: changeableSystemLabels.includes(label.name) })) } };
    }
    catch (error)
    {
      return stepFailure("read the Gmail labels", step, error);
    }
  },
};
