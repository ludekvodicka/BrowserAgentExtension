import type { BrowserTool } from "../../browserTool.ts";
import { accountRule, gmailArgs, invalidArgs, isFailure, tabIdRule } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { stepFailure } from "./gmailTabs.ts";
import { labelDefinitions, labelNames, listBody, listTotal, messageCache, parseReply, runSync, stateBody, syncTab, syncThreads, threadLabelIds } from "./gmailSync.ts";
import type { LabelDefinition, SyncThread } from "./gmailSync.ts";

const hasControlChar = (text: string) => [...text].some(ch => ch.charCodeAt(0) <= 0x1f);
// The host answers the whole request within 30 seconds.
const callMs = 25_000;
const usage = "Use --args with query (Gmail search syntax, one line, up to 500 characters), tabId (a Gmail tab from page.tabs) or account (the signed-in Gmail address), "
  + "and optional limit (conversations per page, 1 to 100, default 50) and page (from 1, default 1).";
const rules: Record<string, ArgRule> = {
  account: accountRule,
  tabId: { ...tabIdRule, expected: "a Gmail tab from page.tabs or an earlier Gmail value" },
  query: { type: "string", expected: "Gmail search syntax, one line of up to 500 characters", valid: value => typeof value === "string" && !!value.trim() && value.length <= 500 && !hasControlChar(value) },
  limit: { type: "number", expected: "a whole number from 1 to 100", valid: value => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 100 },
  page: { type: "number", expected: "a whole number from 1 to 10000", valid: value => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 10_000 },
};

export type GmailSearchRow = { threadId: string; subject: string; from: string[]; fromEmails: string[]; date: string; dateIso: string | null; snippet: string;
  labels: string[]; messageCount: number; unread: boolean; hasAttachment: boolean };

const displayDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function searchRow(thread: SyncThread, definitions: LabelDefinition[]): GmailSearchRow
{
  const sent = thread.messages.filter(entry => !entry.labels.includes("^r") && entry.from);
  const senders = sent.map(entry => entry.from!).filter((sender, index, all) => all.findIndex(other => other.email.toLowerCase() === sender.email.toLowerCase()) === index);
  const ids = threadLabelIds(thread);
  return { threadId: thread.threadId, subject: thread.subject, from: senders.map(({ email, name }) => name && name !== email ? `${name} <${email}>` : email),
    fromEmails: senders.map(sender => sender.email), date: thread.time === null ? "" : displayDate.format(thread.time),
    dateIso: thread.time === null ? null : new Date(thread.time).toISOString(), snippet: thread.snippet.replace(/\s+/g, " ").trim().slice(0, 300),
    labels: labelNames(ids, definitions), messageCount: thread.messages.length, unread: ids.has("^u"), hasAttachment: thread.messages.some(entry => entry.attachments > 0) };
}

// Lists one result page of a Gmail search through Gmail's own list request in the account's tab, without changing what the tab
// shows, so a caller can read the conversations with appdata.gmail.thread or label them with appdata.gmail.labelThreads.
export const gmailSearch: BrowserTool = {
  id: "appdata.gmail.search",
  section: "appdata",
  group: "gmail",
  title: "Gmail: search conversations (read-only)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    if (fields.query === undefined)
      return invalidArgs("\"query\" is required", usage);
    if (fields.tabId === undefined && fields.account === undefined)
      return invalidArgs("\"tabId\" or \"account\" is required to name the Gmail account", usage);
    const query = (fields.query as string).trim();
    const pageSize = (fields.limit as number | undefined) ?? 50;
    const page = (fields.page as number | undefined) ?? 1;
    let step = "find the Gmail tab";
    try
    {
      const tab = await syncTab(fields.account as string | undefined, fields.tabId as number | undefined);
      if ("ok" in tab)
        return tab;
      step = `list page ${page} of the search in tab ${tab.tabId}`;
      const [state, list] = await runSync(tab.tabId, tab.user, [{ endpoint: "s", body: stateBody(), keep: "text" },
        { endpoint: "bv", body: listBody(query, pageSize, page - 1), keep: "text" }], callMs);
      const definitions = labelDefinitions(parseReply(state, "the label request"));
      const reply = parseReply(list, "the search");
      const threads = syncThreads(reply).slice(0, pageSize);
      const total = listTotal(reply);
      const start = (page - 1) * pageSize;
      const hasMore = total?.exact ? start + threads.length < total.total : threads.length === pageSize;
      await messageCache.store(tab.account, threads);
      return { ok: true, value: { account: tab.account, tabId: tab.tabId, query, page, pageSize,
        range: threads.length ? `${start + 1}–${start + threads.length} of ${total ? `${total.exact ? "" : "about "}${total.total}` : "unknown"}` : null,
        total: total?.total ?? null, totalExact: total?.exact ?? false, hasMore, truncated: hasMore, threads: threads.map(thread => searchRow(thread, definitions)) } };
    }
    catch (error)
    {
      return stepFailure("search Gmail", step, error);
    }
  },
};
