import type { BrowserTool, ToolFailure } from "../../browserTool.ts";
import { gmailArgs, invalidArgs, isFailure } from "./gmailArgs.ts";
import { conversationRules, conversationTab, GmailStepError, stepFailure } from "./gmailTabs.ts";
import type { GmailTab } from "./gmailTabs.ts";
import { gmailRawPage } from "./gmailRawPage.ts";
import { conversationMessages, messageCache, runSync } from "./gmailSync.ts";
import { unsubscribeInfo } from "./gmailUnsubscribeFormat.ts";
import type { UnsubscribeInfo } from "./gmailUnsubscribeFormat.ts";

// The host answers the whole request within 30 seconds.
const callMs = 25_000;
// Enough for a newsletter with its images inline; a longer message keeps its headers and the start of its body.
const maxRawChars = 3_000_000;
const usage = "Use --args with account (the signed-in Gmail address) or tabId (a Gmail tab from page.tabs), and threadId (one conversation from appdata.gmail.search "
  + "that the user named).";

export type UnsubscribeRead = { tab: GmailTab; messageId: string; truncated: boolean; info: UnsubscribeInfo };
export type UnsubscribeArgs = { account: string | undefined; tabId: number | undefined; threadId: string };

// The --args of both unsubscribe tools: one conversation and its account or tab.
export function unsubscribeArgs(args: unknown, usageText: string): UnsubscribeArgs | ToolFailure
{
  const fields = gmailArgs(args, conversationRules, usageText);
  if (isFailure(fields))
    return fields;
  if (fields.threadId === undefined)
    return invalidArgs("\"threadId\" is required", usageText);
  if (fields.account === undefined && fields.tabId === undefined)
    return invalidArgs("\"account\" or \"tabId\" is required to name the Gmail account the conversation belongs to", usageText);
  return { account: fields.account as string | undefined, tabId: fields.tabId as number | undefined, threadId: fields.threadId as string };
}

// The newest received message: msg-f ids grow with the arrival time; a conversation of only other ids takes its last one.
export function newestMessage(ids: string[]): string
{
  const received = ids.filter(id => id.startsWith("msg-f:"));
  return received.length ? received.reduce((newest, id) => BigInt(id.slice(6)) > BigInt(newest.slice(6)) ? id : newest) : ids[ids.length - 1];
}

// Reads the unsubscribe information of the conversation's newest message from its raw text. The message ids come from the session's
// search memory, else from one conversation read. step names the step a thrown error belongs to.
export async function readUnsubscribe(selection: UnsubscribeArgs, step: (name: string) => void): Promise<UnsubscribeRead | ToolFailure>
{
  const deadline = Date.now() + callMs;
  const tab = await conversationTab(selection);
  if ("ok" in tab)
    return tab;
  const { account, user, ik } = tab.info;
  step(`find the messages of ${selection.threadId} through tab ${tab.tabId}`);
  let ids = (await messageCache.read(account, [selection.threadId])).get(selection.threadId);
  if (!ids)
  {
    const found = (await conversationMessages(account, [selection.threadId], calls => runSync(tab.tabId, user, calls, Math.max(1_000, deadline - Date.now()))))
      .get(selection.threadId)!;
    if (found.error)
      throw new GmailStepError(found.error);
    if (!found.messages.length)
      return invalidArgs(`Gmail of ${account} shows no conversation ${selection.threadId}; a threadId belongs to one account`, usage);
    ids = found.messages.map(entry => entry.id);
  }
  const messageId = newestMessage(ids);
  step(`read the original of ${messageId} through tab ${tab.tabId}`);
  const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.tabId, frameIds: [0] }, func: gmailRawPage,
    args: [user, ik, messageId, maxRawChars, Math.max(1_000, deadline - Date.now())] });
  const result = injection?.result;
  switch (result?.kind)
  {
    case "raw":
      return { tab, messageId, truncated: result.truncated, info: unsubscribeInfo(result.text) };
    case "http":
      throw new GmailStepError(result.status === 429 || result.status === 403
        ? `Gmail answered HTTP ${result.status} to the "Show original" page: it limits this account's requests; stop and tell the user, do not retry`
        : `Gmail answered HTTP ${result.status} to the "Show original" page`);
    case "no_raw":
      throw new GmailStepError(`Gmail's "Show original" page held no raw message (${result.shape.pre} pre elements, first "${result.shape.firstPre}")`);
    case "timeout":
      throw new GmailStepError("Gmail did not send the original in time");
    case "extension_error":
      throw new GmailStepError("the script could not read the original");
    case undefined:
      throw new GmailStepError(`the script in tab ${tab.tabId} returned no result; the tab navigated or reloaded`);
    default: throw new GmailStepError("the script returned an unknown result");
  }
}

// Read-only: the List-Unsubscribe targets, the one-click offer and the unsubscribe links of a conversation's newest message.
export const gmailUnsubscribeInfo: BrowserTool = {
  id: "appdata.gmail.unsubscribeInfo",
  section: "appdata",
  group: "gmail",
  title: "Gmail: read how to unsubscribe from a conversation's sender (read-only)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const selection = unsubscribeArgs(args, usage);
    if ("ok" in selection)
      return selection;
    let step = "find the Gmail tab";
    try
    {
      const read = await readUnsubscribe(selection, name => { step = name; });
      if ("ok" in read)
        return read;
      return { ok: true, value: { account: read.tab.info.account, tabId: read.tab.tabId, threadId: selection.threadId, messageId: read.messageId, ...read.info,
        truncated: read.truncated } };
    }
    catch (error)
    {
      return stepFailure("read the unsubscribe information", step, error);
    }
  },
};
