import type { ToolFile } from "../../../../../shared/protocol.ts";
import type { ToolFailure } from "../../browserTool.ts";
import { typedFiles } from "../../fileTypes.ts";
import { agentTabs } from "../../browser/tabs/agentTabs.ts";
import { accountRule, invalidArgs, tabIdRule, threadIdRule } from "./gmailArgs.ts";
import type { GmailArgs } from "./gmailArgs.ts";
import { gmailComposePage } from "./gmailComposePage.ts";
import type { GmailComposeRequest } from "./gmailComposePage.ts";
import { gmailDiscardPage } from "./gmailDiscardPage.ts";
import { gmailTabPage } from "./gmailTabPage.ts";
import type { GmailTabInfo } from "./gmailTabPage.ts";
import { gmailThreadPage } from "./gmailThreadPage.ts";
import type { GmailMessage } from "./gmailThreadPage.ts";

type SignedInInfo = GmailTabInfo & { account: string; ik: string; user: string };
export type GmailAccountTab = { tabId: number; windowId: number; index: number; info: SignedInInfo };
export type GmailTab = { tabId: number; info: SignedInInfo & { threadId: string } };
export type GmailThread = { account: string; tabId: number; threadId: string; subject: string; messages: GmailMessage[] };
export type ConversationArgs = { account: string | undefined; tabId: number | undefined; threadId: string | undefined };
export type Filled = { attached: { name: string; shown: boolean }[]; discarded: number; bodyVerified: boolean | null };
// leftOpen: a compose window or reply with content stays open in the tab after the refusal.
export type ComposeRefusal = { failure: ToolFailure; leftOpen: boolean };

export const conversationRules = { account: accountRule, tabId: tabIdRule, threadId: threadIdRule };
// A new Gmail tab shows its conversation after Gmail's own start; the host answers the whole request within 30 seconds.
const openWaitMs = 15_000;

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// The account, tab and thread of the conversation tools, from --args that gmailArgs already checked.
export function conversationSelection(fields: GmailArgs, usage: string): ConversationArgs | ToolFailure
{
  const { account, tabId, threadId } = fields as Partial<ConversationArgs>;
  if (threadId !== undefined && account === undefined && tabId === undefined)
    return invalidArgs("\"threadId\" needs \"account\" or \"tabId\" beside it to name the Gmail account it belongs to", usage);
  return { account, tabId, threadId };
}

// A reason the Gmail tools word themselves. A browser error's own text stays out of a result: a download error can repeat its URL,
// which carries Gmail's request key.
export class GmailStepError extends Error {}

// The failure of a Gmail tool whose step threw, naming the step and, for a GmailStepError, the reason.
export const stepFailure = (action: string, step: string, error: unknown): ToolFailure => ({ ok: false, code: "extension_error",
  message: `Could not ${action}: the step "${step}" failed (${error instanceof GmailStepError ? error.message : "the browser refused the call"}). Check that Gmail tab, then retry once; if it fails again, reload the extension.` });

async function signedInInfo(tabId: number): Promise<SignedInInfo | null>
{
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: gmailTabPage }).catch(() => []);
  const info = injection?.result;
  return info?.account && info.ik && info.user ? { ...info, account: info.account, ik: info.ik, user: info.user } : null;
}

// A tab that is still loading (one the agent has just opened) gets until the deadline to show a signed-in Gmail.
async function loadedInfo(tabId: number, until: (info: SignedInInfo) => boolean, ms: number): Promise<SignedInInfo | null>
{
  let info = await signedInInfo(tabId);
  for (const end = Date.now() + ms; !(info && until(info)) && Date.now() < end; info = await signedInInfo(tabId))
    await sleep(300);
  return info;
}

// The signed-in Gmail tabs of the given account when one is named, the one the user viewed last first.
export async function accountTabs(account: string | undefined): Promise<GmailAccountTab[] | ToolFailure>
{
  const tabs = await chrome.tabs.query({ url: "https://mail.google.com/mail/*", discarded: false });
  const read = await Promise.all(tabs.map(async ({ id, windowId, index, lastAccessed }) =>
  {
    if (id === undefined)
      return null;
    const info = await signedInInfo(id);
    return info ? { tabId: id, windowId, index, lastAccessed: lastAccessed ?? 0, info } : null;
  }));
  const signedIn = read.filter(tab => tab !== null);
  const ofAccount = signedIn.filter(tab => account === undefined || tab.info.account.toLowerCase() === account.toLowerCase());
  if (!ofAccount.length)
    return { ok: false, code: "tab_missing", message: account === undefined ? "Open Gmail at mail.google.com in this browser profile, then request the tool again."
      : `No Gmail tab of ${account} is open in this browser profile (open accounts: ${[...new Set(signedIn.map(tab => tab.info.account))].join(", ") || "none"}).` };
  return ofAccount.sort((a, b) => b.lastAccessed - a.lastAccessed).map(({ tabId, windowId, index, info }) => ({ tabId, windowId, index, info }));
}

// With threadId: that conversation, read through the session of the named tab or of the account's last viewed tab; no tab needs to
// show it. Otherwise the named tab when tabId is given (account then only checks it), else the Gmail tab whose open conversation
// the user looked at last, of the given account when one is named. An agent's navigation inside a tab does not change lastAccessed.
export async function conversationTab({ account, tabId, threadId }: ConversationArgs): Promise<GmailTab | ToolFailure>
{
  if (threadId === undefined)
    return tabId === undefined ? lastConversationTab(account) : namedConversationTab(tabId, account);
  const tab = tabId === undefined ? await accountTabs(account).then(tabs => "ok" in tabs ? tabs : tabs[0]) : await namedTab(tabId, account);
  return "ok" in tab ? tab : { tabId: tab.tabId, info: { ...tab.info, threadId } };
}

// The signed-in Gmail tab named by tabId, of the given account when one is named. A tab still loading gets time to sign in.
export async function namedTab(tabId: number, account: string | undefined): Promise<{ tabId: number; info: SignedInInfo } | ToolFailure>
{
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!(tab?.pendingUrl ?? tab?.url)?.startsWith("https://mail.google.com/mail/") || tab.discarded)
    return { ok: false, code: "tab_missing", message: `Tab ${tabId} is not an open Gmail tab (mail.google.com/mail/) in this browser profile; take the tabId from page.tabs.` };
  const info = tab.status === "loading" ? await loadedInfo(tabId, () => true, openWaitMs) : await signedInInfo(tabId);
  if (!info)
    return { ok: false, code: "not_signed_in", message: `Gmail in tab ${tabId} shows no signed-in account. Sign in or reload that tab, then retry.` };
  if (account !== undefined && info.account.toLowerCase() !== account.toLowerCase())
    return { ok: false, code: "tool_args_invalid", message: `Tab ${tabId} shows Gmail of ${info.account}, not ${account}. Leave out account or name a tab of ${account}.` };
  return { tabId, info };
}

async function namedConversationTab(tabId: number, account: string | undefined): Promise<GmailTab | ToolFailure>
{
  const named = await namedTab(tabId, account);
  if ("ok" in named)
    return named;
  const { info } = named;
  if (!info.threadId)
    return { ok: false, code: "tab_not_ready", message: `Tab ${tabId} shows no open conversation (${info.account}). Open the conversation in that tab, then retry.` };
  return { tabId, info: { ...info, threadId: info.threadId } };
}

async function lastConversationTab(account: string | undefined): Promise<GmailTab | ToolFailure>
{
  const tabs = await accountTabs(account);
  if ("ok" in tabs)
    return tabs;
  const chosen = tabs.find(tab => tab.info.threadId);
  if (!chosen)
    return { ok: false, code: "tab_not_ready", message: `Open the conversation in Gmail (${tabs[0].info.account}), then request the tool again.` };
  return { tabId: chosen.tabId, info: { ...chosen.info, threadId: chosen.info.threadId! } };
}

export async function closeAgentTab(tabId: number): Promise<void>
{
  await chrome.tabs.remove(tabId).catch(() => undefined);
  await agentTabs.forget(tabId);
}

// Opens conversation threadId of the account of `tab` in a new tab beside it, recorded as the agent's, and waits until Gmail shows
// it. Gmail's link to a conversation is the hexadecimal form of the number in a thread-f id; a thread-a id has no such link.
export async function openConversation(tab: GmailTab): Promise<GmailTab | ToolFailure>
{
  const { account, user, threadId } = tab.info;
  const number = /^thread-f:(\d+)$/.exec(threadId)?.[1];
  if (!number)
    return { ok: false, code: "tool_args_invalid", message: `Conversation ${threadId} has no Gmail link to open it by. Open it in a Gmail tab through Page control and call again with that tabId instead of threadId.` };
  const beside = await chrome.tabs.get(tab.tabId);
  const opened = await chrome.tabs.create({ windowId: beside.windowId, index: beside.index + 1, active: true,
    url: `https://mail.google.com/mail/u/${user}/#all/${BigInt(number).toString(16)}` });
  if (opened.id === undefined)
    throw new GmailStepError("the browser returned no id for the new tab");
  await agentTabs.record(opened.id);
  const info = await loadedInfo(opened.id, shown => shown.threadId === threadId, openWaitMs);
  if (info?.threadId !== threadId)
  {
    await closeAgentTab(opened.id);
    return { ok: false, code: "tab_not_ready", message: `Gmail of ${account} did not show conversation ${threadId} within ${openWaitMs / 1000} seconds in the tab it opened; that tab is closed again. Check the threadId and account, then retry once.` };
  }
  return { tabId: opened.id, info: { ...info, threadId } };
}

// Opens a reply (or takes the tab's only compose window), types the body, reads it back and attaches the files.
export async function fillCompose(tabId: number, request: Omit<GmailComposeRequest, "files"> & { files: ToolFile[] }): Promise<Filled | ComposeRefusal>
{
  const { from } = request;
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: gmailComposePage, args: [{ ...request, files: typedFiles(request.files) }] });
  const result = injection?.result;
  if (!result)
    throw new GmailStepError(`the script in tab ${tabId} returned no result; the tab navigated or reloaded`);
  const refusal = (code: ToolFailure["code"], message: string, leftOpen = false): ComposeRefusal => ({ failure: { ok: false, code, message }, leftOpen });
  switch (result.kind)
  {
    case "filled":
      return { attached: result.attached, discarded: result.discarded, bodyVerified: result.bodyVerified };
    case "no_reply_link":
      return refusal("tab_not_ready", `Gmail in tab ${tabId} shows no reply link below the open conversation. Scroll to its end or open it again, then retry.`);
    case "no_message":
      return refusal("tab_not_ready", `The conversation in tab ${tabId} shows no message from ${from}. Check the address or expand the conversation's messages, then retry.`);
    case "no_message_reply":
      return refusal("extension_error", `Gmail in tab ${tabId} showed no reply button on the message from ${from}. Expand that message, then retry.`);
    case "no_discard":
      return refusal("extension_error", `An open draft to ${from} in tab ${tabId} did not close on Gmail's discard button. Nothing was typed; ask the user to discard that draft, then retry.`);
    case "other_recipient":
      return result.discarded
        ? refusal("extension_error", `A reply opened in tab ${tabId}, but its recipients do not show ${from}; the tool discarded that empty reply. Check the address, then retry.`)
        : refusal("extension_error", `A reply opened in tab ${tabId}, but its recipients do not show ${from}, and Gmail's discard button did not close it. Nothing was typed; ask the user to discard the empty reply.`, true);
    case "no_compose":
      return refusal("extension_error", `Gmail opened no compose window in tab ${tabId}. Check that tab and retry.`);
    case "no_attach_button":
    case "no_file_input":
      return refusal("extension_error", `The draft in tab ${tabId} is open with its text${result.bodyVerified === false ? " (not read back)" : ""}, but Gmail's attach control was not found (${result.kind}). Attach the files by hand.`, true);
    default: throw new GmailStepError("the script in the Gmail tab returned an unknown result");
  }
}

// Discards the draft in a compose tab that appdata.gmail.draft opened in this browser session; refuses any other tab.
export async function discardDraftTab(tabId: number): Promise<true | ToolFailure>
{
  if (!await agentTabs.isGmailDraft(tabId))
    return { ok: false, code: "tool_denied", message: `Tab ${tabId} holds no draft that appdata.gmail.draft opened in this browser session; only such a draft can be replaced or discarded. Ask the user to delete any other draft.` };
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab)
  {
    await agentTabs.forget(tabId);
    return { ok: false, code: "tab_missing", message: `Tab ${tabId} is closed. Its draft stays in Gmail's Drafts; ask the user to delete it there.` };
  }
  // The user may have gone on to another Gmail page in that tab, whose open reply is not this tool's draft.
  const shown = new URL(tab.url || "about:blank");
  if (shown.origin !== "https://mail.google.com" || shown.searchParams.get("view") !== "cm")
    return { ok: false, code: "tab_not_ready", message: `Tab ${tabId} no longer shows the Gmail compose page of its draft. Nothing was discarded; the draft stays in Gmail's Drafts.` };
  // Gmail can close or leave the compose page once the draft is gone; the script's result is then lost.
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: gmailDiscardPage }).catch(() => []);
  const result = injection?.result ?? (await chrome.tabs.get(tabId).catch(() => null) ? undefined : { kind: "discarded" as const });
  switch (result?.kind)
  {
    case "discarded":
      return true;
    case "no_compose":
      return { ok: false, code: "tab_not_ready", message: `Tab ${tabId} shows no draft any more (the user sent or discarded it). Nothing was discarded.` };
    case "several_composes":
      return { ok: false, code: "tab_not_ready", message: `Tab ${tabId} shows more than one compose window. Nothing was discarded; ask the user which draft to delete.` };
    case "no_discard":
      return { ok: false, code: "extension_error", message: `The draft in tab ${tabId} did not close on Gmail's discard button. Nothing was discarded; ask the user to delete it.` };
    case undefined:
      throw new GmailStepError(`the script in tab ${tabId} returned no result`);
    default: throw new GmailStepError("the discard script returned an unknown result");
  }
}

export async function readThread(tab: GmailTab): Promise<GmailThread | ToolFailure>
{
  const { account, user, ik, threadId } = tab.info;
  const [injection] = await chrome.scripting.executeScript({ target: { tabId: tab.tabId }, func: gmailThreadPage, args: [user, ik, threadId] });
  const result = injection?.result;
  switch (result?.kind)
  {
    case "thread":
      return result.messages.length ? { account, tabId: tab.tabId, threadId, subject: result.subject, messages: result.messages }
        : { ok: false, code: "tool_args_invalid", message: `Gmail of ${account} shows no message in conversation ${threadId}. A threadId belongs to one account; check both.` };
    // Gmail also answers an unknown or foreign threadId with a failed print view.
    case "extension_error":
      return { ok: false, code: "extension_error", message: `Gmail of ${account} did not return conversation ${threadId}. Check the threadId and account, or the Gmail tab, then retry.` };
    case undefined:
      throw new GmailStepError(`the script in tab ${tab.tabId} returned no result; the tab navigated or reloaded`);
    default: throw new GmailStepError("the conversation script returned an unknown result");
  }
}

