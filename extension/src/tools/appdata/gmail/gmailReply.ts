import type { BrowserTool } from "../../browserTool.ts";
import { booleanRule, gmailArgs, invalidArgs, isAddress, isFailure } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { closeAgentTab, conversationRules, conversationSelection, conversationTab, fillCompose, openConversation, stepFailure } from "./gmailTabs.ts";

const usage = "Use --args with optional account, tabId (a Gmail tab from page.tabs) or threadId (from appdata.gmail.search, beside account), body (plain text), "
  + "and either replyAll (true for reply to all) or from (the sender address of the message to reply to), with replaceDraft (true to discard the open drafts "
  + "to that sender first) only beside from; attach files with --file.";
const rules: Record<string, ArgRule> = {
  ...conversationRules,
  body: { type: "string", expected: "plain text with \\n line breaks, up to 100,000 characters", valid: value => typeof value === "string" && value.length <= 100_000 },
  replyAll: booleanRule("true for reply to all"),
  from: { type: "string", expected: "the bare address of the sender to reply to, such as \"jana@example.com\"", valid: isAddress },
  replaceDraft: booleanRule("true to discard the open drafts to the sender named by from first"),
};

// Opens Gmail's own reply below the open conversation, or below conversation threadId in a new tab of the agent, types the body and
// attaches the files; Gmail saves the draft. The user sends it.
export const gmailReply: BrowserTool = {
  id: "appdata.gmail.reply",
  section: "appdata",
  group: "gmail",
  title: "Gmail: draft a reply to the open conversation (never sends)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  acceptsFiles: true,
  async run(args = {}, files = [])
  {
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    if (fields.from !== undefined && fields.replyAll === true)
      return invalidArgs("\"from\" replies to one sender and cannot go with \"replyAll\": true", usage);
    if (fields.replaceDraft === true && fields.from === undefined)
      return invalidArgs("\"replaceDraft\" needs \"from\" beside it: it discards the drafts to that sender", usage);
    const selection = conversationSelection(fields, usage);
    if ("ok" in selection)
      return selection;
    const body = (fields.body as string | undefined) || null;
    const from = (fields.from as string | undefined) ?? null;
    let step = "find the Gmail tab";
    try
    {
      let tab = await conversationTab(selection);
      if ("ok" in tab)
        return tab;
      const openedTab = selection.threadId !== undefined;
      if (openedTab)
      {
        step = `open conversation ${selection.threadId} in a new tab`;
        tab = await openConversation(tab);
        if ("ok" in tab)
          return tab;
      }
      step = `open the reply in tab ${tab.tabId}`;
      const filled = await fillCompose(tab.tabId, { reply: fields.replyAll ? "replyAll" : "reply", body, typeBody: true, files, from, replaceDraft: fields.replaceDraft === true });
      if ("failure" in filled)
      {
        // A tab the tool opened for a reply that did not happen holds nothing of the user's.
        if (openedTab && !filled.leftOpen)
          await closeAgentTab(tab.tabId);
        return filled.failure;
      }
      return { ok: true, value: { account: tab.info.account, tabId: tab.tabId, threadId: tab.info.threadId, ...openedTab && { openedTab }, replyAll: fields.replyAll === true,
        ...from && { from }, ...fields.replaceDraft === true && { discarded: filled.discarded }, bodyLength: body?.length ?? 0, bodyVerified: filled.bodyVerified,
        attached: filled.attached } };
    }
    catch (error)
    {
      return stepFailure("prepare the Gmail reply", step, error);
    }
  },
};
