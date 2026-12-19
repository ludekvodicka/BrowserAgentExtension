import type { ToolFailure } from "../../browserTool.ts";
import { accountTabs, GmailStepError, namedTab } from "./gmailTabs.ts";
import { gmailSyncPage } from "./gmailSyncPage.ts";
import type { SyncCall, SyncReply } from "./gmailSyncPage.ts";
import { threadIdPattern } from "./gmailArgs.ts";

// Gmail's own web client reads and changes mail through JSON arrays posted to /sync/u/<n>/i/<endpoint>: "bv" lists the
// conversations of a search, "s" returns the label definitions and applies label changes, "fd" returns whole conversations.
// The positions below are observed behavior (docs/architecture/gmail-tools.md), not a published format.

export type SyncMessage = { id: string; from: { email: string; name: string } | null; time: number | null; labels: string[]; attachments: number };
export type SyncThread = { threadId: string; subject: string; snippet: string; time: number | null; messages: SyncMessage[] };
export type LabelDefinition = { id: string; name: string };
export type ListTotal = { total: number; exact: boolean } | null;
export type LabelChange = { threadId: string; add: string[]; remove: string[]; messageIds: string[] };

const messagePattern = /^msg-(f:|a:r-?)\d{1,30}$/;

// The system labels the tools name, in Gmail API spelling. Only INBOX, UNREAD and SPAM can be added or removed: removing INBOX archives,
// removing UNREAD marks read, adding SPAM reports spam and removing it reports not spam.
export const systemLabels: readonly LabelDefinition[] = [
  { id: "^i", name: "INBOX" }, { id: "^t", name: "STARRED" }, { id: "^io_im", name: "IMPORTANT" }, { id: "^u", name: "UNREAD" },
  { id: "^f", name: "SENT" }, { id: "^r", name: "DRAFT" }, { id: "^s", name: "SPAM" }, { id: "^k", name: "TRASH" },
  { id: "^smartlabel_personal", name: "CATEGORY_PERSONAL" }, { id: "^smartlabel_social", name: "CATEGORY_SOCIAL" },
  { id: "^smartlabel_promo", name: "CATEGORY_PROMOTIONS" }, { id: "^smartlabel_notification", name: "CATEGORY_UPDATES" },
  { id: "^smartlabel_group", name: "CATEGORY_FORUMS" }];
export const changeableSystemLabels = ["INBOX", "UNREAD", "SPAM"];
// Gmail's own client removes both ids to mark mail read (seen in its filter dialog); "^us" is internal, label lists drop it.
export const markReadIds = ["^u", "^us"];

export const listBody = (query: string, count: number, pageIndex: number) => JSON.stringify([[79, count, null, query,
  [null, null, null, null, 0, null, null, null, null, null, null, Date.now(), 3_600_000, null, null, null, null, null, null, null, null, null, null, 0, 0, 0, 0],
  "itemlist-ViewType(79)-1", 1, 2000, null, pageIndex, null, null, null, 1, null, [1, 0, 0, null, null, 0, 1, null, null, 1, null, null, 1, null, 1, null, null, null, null, null, 0],
  null, null, 1, null, null, 0, 1, 0, [], 0, 0, null, null, null, null, null, null], null, [0, 5, null, null, 1, 1, 1]]);
export const stateBody = () => JSON.stringify([[1, null, null, 0], null, [1, null, null, null, [null, 25], null, 1], null, 2]);
// Gmail applies a label change to the listed messages only, so every change names all messages of its conversation.
export const changeBody = (changes: LabelChange[]) => JSON.stringify([null, [changes.map(({ threadId, add, remove, messageIds }, index) =>
  [index + 1, [threadId, [null, null, null, null, null, null, [add.length ? add : null, remove.length ? remove : null, messageIds]]]])],
  [1, null, null, null, [null, 0], null, 1], null, 2]);
export const conversationBody = (threadId: string) => JSON.stringify([[[threadId, 1]], 2]);

const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
const text = (value: unknown) => typeof value === "string" ? value : "";
const time = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;

function message(entry: unknown[]): SyncMessage
{
  const sender = isArray(entry[1]) && typeof entry[1][1] === "string" ? { email: entry[1][1], name: text(entry[1][2]) } : null;
  return { id: entry[0] as string, from: sender, time: time(entry[6]), labels: isArray(entry[10]) ? entry[10].filter(label => typeof label === "string") : [],
    attachments: isArray(entry[11]) ? entry[11].length : 0 };
}

// The conversations in a list ("bv") or change ("s") reply: [subject, snippet, time, threadId, messages, ...], wherever they sit.
export function syncThreads(reply: unknown): SyncThread[]
{
  const found = new Map<string, SyncThread>();
  const walk = (node: unknown) =>
  {
    if (!isArray(node))
      return;
    const [subject, snippet, at, threadId, messages] = node;
    if (typeof threadId === "string" && threadIdPattern.test(threadId) && isArray(messages)
      && messages.every(entry => isArray(entry) && typeof entry[0] === "string" && messagePattern.test(entry[0])))
    {
      if (!found.has(threadId))
        found.set(threadId, { threadId, subject: text(subject), snippet: text(snippet), time: time(at), messages: (messages as unknown[][]).map(message) });
      return;
    }
    node.forEach(walk);
  };
  walk(reply);
  return [...found.values()];
}

// The user labels of a state ("s") reply: [id "^x_<n>", full name, ...].
export function labelDefinitions(reply: unknown): LabelDefinition[]
{
  const found = new Map<string, string>();
  const walk = (node: unknown) =>
  {
    if (!isArray(node))
      return;
    if (typeof node[0] === "string" && /^\^x_\d+$/.test(node[0]) && typeof node[1] === "string" && node[1])
      found.set(node[0], node[1]);
    else
      node.forEach(walk);
  };
  walk(reply);
  return [...found].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
}

// A list reply's count at position 11: [2, n] is exact, [1, n] a lower estimate that grows while paging.
export function listTotal(reply: unknown): ListTotal
{
  const total = isArray(reply) && isArray(reply[11]) ? reply[11] : null;
  return total && typeof total[1] === "number" ? { total: total[1], exact: total[0] === 2 } : null;
}

// The status of each change in a change reply: [[[number, status, null, history], ...]], status 0 is done.
export function changeStatuses(reply: unknown): Map<number, number>
{
  const rows = isArray(reply) && isArray(reply[0]) && isArray(reply[0][0]) ? reply[0][0] : [];
  return new Map(rows.filter(isArray).filter(row => typeof row[0] === "number" && typeof row[1] === "number").map(row => [row[0] as number, row[1] as number]));
}

// The names of a conversation's labels as the tools show them: the system labels above, then the user labels by full name.
export function labelNames(ids: Iterable<string>, definitions: LabelDefinition[]): string[]
{
  const set = new Set(ids);
  return [...systemLabels.filter(label => set.has(label.id)).map(label => label.name),
    ...definitions.filter(label => set.has(label.id)).map(label => label.name)];
}

function distance(a: string, b: string): number
{
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++)
  {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    row = next;
  }
  return row[b.length];
}

// The closest user label names: those containing the name, contained in it or near it in spelling, nearest spelling first.
export function closeMatches(name: string, definitions: LabelDefinition[]): string[]
{
  const wanted = name.toLowerCase();
  return definitions.map(label => ({ name: label.name, near: label.name.toLowerCase().includes(wanted) || wanted.includes(label.name.toLowerCase()),
    score: distance(wanted, label.name.toLowerCase()) })).filter(match => match.near || match.score <= Math.max(3, Math.floor(wanted.length / 3)))
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name)).slice(0, 5).map(match => match.name);
}

// A user label by its exact full name, else by the one name that differs from it only in letter case.
export function findUserLabel(name: string, definitions: LabelDefinition[]): LabelDefinition | undefined
{
  const folded = definitions.filter(label => label.name.toLowerCase() === name.toLowerCase());
  return definitions.find(label => label.name === name) ?? (folded.length === 1 ? folded[0] : undefined);
}

export const threadLabelIds = (thread: { messages: { labels: string[] }[] }) => new Set(thread.messages.flatMap(entry => entry.labels));

export function parseReply(reply: SyncReply, what: string): unknown
{
  if (reply.status !== 200 || reply.text === null)
    throw new GmailStepError(reply.status === 0 ? `Gmail did not answer ${what} in time` : reply.status < 0 ? `the request for ${what} failed in the tab`
      : `Gmail answered HTTP ${reply.status}${reply.error === undefined ? "" : ` (error ${reply.error})`} to ${what}; reload the Gmail tab if it repeats`);
  try
  {
    return JSON.parse(reply.text) as unknown;
  }
  catch
  {
    throw new GmailStepError(`Gmail's answer to ${what} was not the expected JSON`);
  }
}

// Runs the calls in Gmail's main world of the tab (the client values the requests carry live there) and returns one reply per call.
export async function runSync(tabId: number, user: string, calls: SyncCall[], ms: number): Promise<SyncReply[]>
{
  const [injection] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, world: "MAIN", func: gmailSyncPage, args: [user, calls, ms] });
  const result = injection?.result;
  switch (result?.kind)
  {
    case "replies":
      return result.replies;
    case "no_client":
      throw new GmailStepError(`Gmail in tab ${tabId} shows no client data for its requests; reload that tab`);
    case undefined:
      throw new GmailStepError(`the script in tab ${tabId} returned no result; the tab navigated or reloaded`);
    default: throw new GmailStepError("the request script returned an unknown result");
  }
}

export type SyncTab = { tabId: number; account: string; user: string };
export type Sync = (calls: SyncCall[]) => Promise<SyncReply[]>;
export type FoundMessages = { messages: { id: string; labels: string[] }[]; error?: string };

// The messages of each conversation, read whole inside the tab and remembered in the message cache; an empty list means the
// account has no such conversation.
export async function conversationMessages(account: string, threadIds: string[], sync: Sync): Promise<Map<string, FoundMessages>>
{
  if (!threadIds.length)
    return new Map();
  const replies = await sync(threadIds.map(threadId => ({ endpoint: "fd", body: conversationBody(threadId), keep: "messages" })));
  const found = new Map(threadIds.map((threadId, index): [string, FoundMessages] =>
  {
    const { status, messages } = replies[index];
    return [threadId, status === 200 && messages ? { messages } : { messages: [], error: status === 0 ? "Gmail did not return the conversation in time"
      : `Gmail did not return the conversation (HTTP ${status})` }];
  }));
  await messageCache.store(account, [...found].filter(([, entry]) => entry.messages.length).map(([threadId, entry]) => ({ threadId, messages: entry.messages })));
  return found;
}

// The named tab, else the account's Gmail tab the user viewed last.
export async function syncTab(account: string | undefined, tabId: number | undefined): Promise<SyncTab | ToolFailure>
{
  const tab = tabId === undefined ? await accountTabs(account).then(tabs => "ok" in tabs ? tabs : tabs[0]) : await namedTab(tabId, account);
  return "ok" in tab ? tab : { tabId: tab.tabId, account: tab.info.account, user: tab.info.user };
}

// The message ids of conversations that appdata.gmail.search listed in this browser session, so a label change needs no
// conversation download for them. One key per conversation keeps parallel calls from overwriting each other.
const messageKey = (account: string, threadId: string) => `gmailMessages:${account.toLowerCase()}:${threadId}`;
export const messageCache = {
  async store(account: string, threads: { threadId: string; messages: { id: string }[] }[]): Promise<void>
  {
    if (threads.length)
      await chrome.storage.session.set(Object.fromEntries(threads.map(thread => [messageKey(account, thread.threadId), thread.messages.map(entry => entry.id)])));
  },
  async read(account: string, threadIds: string[]): Promise<Map<string, string[]>>
  {
    const stored = await chrome.storage.session.get(threadIds.map(threadId => messageKey(account, threadId)));
    return new Map(threadIds.flatMap(threadId =>
    {
      const ids: unknown = stored[messageKey(account, threadId)];
      return Array.isArray(ids) && ids.length && ids.every(id => typeof id === "string" && messagePattern.test(id)) ? [[threadId, ids as string[]]] : [];
    }));
  },
};
