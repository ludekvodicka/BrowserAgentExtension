import type { BrowserTool, ToolFailure } from "../../browserTool.ts";
import { accountRule, gmailArgs, invalidArgs, isFailure, tabIdRule, threadIdPattern } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import { stepFailure } from "./gmailTabs.ts";
import { changeBody, changeStatuses, changeableSystemLabels, closeMatches, conversationMessages, findUserLabel, labelDefinitions, labelNames, markReadIds, messageCache,
  parseReply, runSync, stateBody, syncTab, syncThreads, systemLabels } from "./gmailSync.ts";
import type { LabelChange, LabelDefinition, Sync, SyncTab } from "./gmailSync.ts";
import type { SyncCall, SyncReply } from "./gmailSyncPage.ts";

const maxThreads = 100;
const perRequest = 25;
// The host answers the whole request within 30 seconds.
const callMs = 27_000;
const forbidden = ["TRASH"];
const [inboxId, spamId] = ["^i", "^s"];
const usage = "Use --args with account (the signed-in Gmail address) or tabId (a Gmail tab from page.tabs), threadIds (1 to 100 ids from appdata.gmail.search), "
  + "and add and/or remove (label names as appdata.gmail.labels lists them; \"INBOX\" in remove archives, in add moves back to the inbox; \"UNREAD\" in remove marks read, "
  + "in add marks unread; \"SPAM\" in add reports spam and leaves the inbox, in remove reports not spam and moves back to the inbox, only for conversations the user named). "
  + "The tool never trashes or deletes.";
const nameList = (expected: string): ArgRule => ({ type: "array", expected,
  valid: value => Array.isArray(value) && value.length <= 20 && value.every(name => typeof name === "string" && !!name.trim() && name.length <= 225) });
const rules: Record<string, ArgRule> = {
  account: accountRule,
  tabId: tabIdRule,
  threadIds: { type: "array", expected: "1 to 100 different conversation ids from appdata.gmail.search, such as \"thread-f:1881129396247803696\"",
    valid: value => Array.isArray(value) && value.length >= 1 && value.length <= maxThreads && new Set(value).size === value.length
      && value.every(id => typeof id === "string" && threadIdPattern.test(id)) },
  add: nameList("up to 20 label names to add, such as \"[0-ToDelete]\", \"INBOX\" or \"UNREAD\" to mark unread"),
  remove: nameList("up to 20 label names to remove, such as \"INBOX\" to archive or \"UNREAD\" to mark read"),
};

export type ThreadResult = { threadId: string; ok: boolean; labels: string[] | null; error?: string };
type Resolved = { ids: string[]; names: string[] };

// Label ids for names: INBOX, UNREAD or SPAM, or a user label by its exact full name, else by a name that differs only in letter case.
export function resolveLabels(names: string[], definitions: LabelDefinition[]): Resolved | ToolFailure
{
  const ids: string[] = [];
  for (const name of names)
  {
    const system = systemLabels.find(label => label.name === name.toUpperCase());
    if (system && changeableSystemLabels.includes(system.name))
    {
      ids.push(system.id);
      continue;
    }
    const label = findUserLabel(name, definitions);
    if (label)
    {
      ids.push(label.id);
      continue;
    }
    if (system)
      return invalidArgs(`"${system.name}" is a system label this tool does not change; of the system labels only INBOX, UNREAD and SPAM can be added or removed`, usage);
    const close = closeMatches(name, definitions);
    return invalidArgs(`The account has no label "${name.slice(0, 225)}"${close.length ? `; close matches: ${close.map(match => `"${match}"`).join(", ")}` : ""}. `
      + "The tool does not create labels; take the exact name from appdata.gmail.labels", usage);
  }
  return { ids, names };
}

// Whether the conversation's messages show every added label and none of the removed ones.
const applied = (labels: string[][], add: string[], remove: string[]) => add.every(id => labels.some(message => message.includes(id)))
  && remove.every(id => labels.every(message => !message.includes(id)));

// Adds and removes labels of up to 100 conversations through Gmail's own label request in the account's tab, then reads each
// conversation's labels back. Removing INBOX archives, removing UNREAD marks read, adding SPAM reports spam (and removes INBOX, as
// Gmail's own button does), removing SPAM reports not spam (and adds INBOX). It never trashes or deletes, and it creates no label.
export const gmailLabelThreads: BrowserTool = {
  id: "appdata.gmail.labelThreads",
  section: "appdata",
  group: "gmail",
  title: "Gmail: add or remove labels of conversations, archive, mark read, report spam (never deletes)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const deadline = Date.now() + callMs;
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    if (fields.threadIds === undefined)
      return invalidArgs("\"threadIds\" is required", usage);
    if (fields.tabId === undefined && fields.account === undefined)
      return invalidArgs("\"account\" or \"tabId\" is required to name the Gmail account the conversations belong to", usage);
    const [addNames, removeNames] = [(fields.add as string[] | undefined) ?? [], (fields.remove as string[] | undefined) ?? []].map(names => names.map(name => name.trim()));
    if (!addNames.length && !removeNames.length)
      return invalidArgs("Name at least one label in \"add\" or \"remove\"", usage);
    const refused = [...addNames, ...removeNames].find(name => forbidden.includes(name.toUpperCase()));
    if (refused)
      return invalidArgs(`"${refused}" is refused: this tool never trashes or deletes mail; the user does that by hand`, usage);
    const twice = addNames.find(name => removeNames.some(other => other.toLowerCase() === name.toLowerCase()));
    if (twice)
      return invalidArgs(`"${twice}" is in both "add" and "remove"`, usage);
    const named = (names: string[], label: string) => names.some(name => name.toUpperCase() === label);
    if (named(addNames, "SPAM") && named(addNames, "INBOX"))
      return invalidArgs("\"SPAM\" in \"add\" moves conversations out of the inbox, so \"INBOX\" cannot be in \"add\" beside it", usage);
    if (named(removeNames, "SPAM") && named(removeNames, "INBOX"))
      return invalidArgs("\"SPAM\" in \"remove\" moves conversations back to the inbox, so \"INBOX\" cannot be in \"remove\" beside it; archive them in a second call", usage);
    const threadIds = fields.threadIds as string[];
    let step = "find the Gmail tab";
    try
    {
      const tab = await syncTab(fields.account as string | undefined, fields.tabId as number | undefined);
      if ("ok" in tab)
        return tab;
      const sync = (calls: SyncCall[]) => runSync(tab.tabId, tab.user, calls, Math.max(1_000, deadline - Date.now()));
      step = `read the labels through tab ${tab.tabId}`;
      const definitions = labelDefinitions(parseReply((await sync([{ endpoint: "s", body: stateBody(), keep: "text" }]))[0], "the label request"));
      const add = resolveLabels(addNames, definitions);
      if ("ok" in add)
        return add;
      const remove = resolveLabels(removeNames, definitions);
      if ("ok" in remove)
        return remove;
      step = `find the messages of the conversations through tab ${tab.tabId}`;
      const results = new Map<string, ThreadResult>();
      const messages = await messageCache.read(tab.account, threadIds);
      const unknown = threadIds.filter(threadId => !messages.has(threadId));
      for (const [threadId, found] of await conversationMessages(tab.account, unknown, sync))
        if (found.messages.length)
          messages.set(threadId, found.messages.map(entry => entry.id));
        else
          results.set(threadId, { threadId, ok: false, labels: null, error: found.error ?? `Gmail of ${tab.account} shows no conversation ${threadId}; a threadId belongs to one account` });
      step = `change the labels through tab ${tab.tabId}`;
      // Gmail's spam button also takes the conversation out of the inbox, and "not spam" puts it back.
      const addIds = [...new Set([...add.ids, ...remove.ids.includes(spamId) ? [inboxId] : []])];
      const checkedRemove = [...new Set([...remove.ids, ...add.ids.includes(spamId) ? [inboxId] : []])];
      const removeIds = checkedRemove.flatMap(id => id === markReadIds[0] ? markReadIds : [id]);
      const after = await change(tab, threadIds.filter(threadId => messages.has(threadId)).map(threadId => ({ threadId, add: addIds, remove: removeIds,
        messageIds: messages.get(threadId)! })), sync);
      step = `read the labels back through tab ${tab.tabId}`;
      const unread = [...after].filter(([, state]) => state.labels === null && !state.error).map(([threadId]) => threadId);
      for (const [threadId, found] of await conversationMessages(tab.account, unread, sync))
        after.set(threadId, { ...after.get(threadId)!, labels: found.messages.length ? found.messages.map(entry => entry.labels) : null });
      for (const [threadId, state] of after)
        results.set(threadId, state.error ? { threadId, ok: false, labels: state.labels && labelNames(state.labels.flat(), definitions), error: state.error }
          : !state.labels ? { threadId, ok: false, labels: null, error: "Gmail did not return the conversation's labels after the change; check it with appdata.gmail.search" }
          : applied(state.labels, addIds, checkedRemove) ? { threadId, ok: true, labels: labelNames(state.labels.flat(), definitions) }
          : { threadId, ok: false, labels: labelNames(state.labels.flat(), definitions), error: "The conversation's labels after the change do not match the request" });
      const ordered = threadIds.map(threadId => results.get(threadId)!);
      return { ok: true, value: { account: tab.account, tabId: tab.tabId, add: add.names, remove: remove.names, changed: ordered.filter(result => result.ok).length,
        failed: ordered.filter(result => !result.ok).length, results: ordered } };
    }
    catch (error)
    {
      return stepFailure("change the Gmail labels", step, error);
    }
  },
};

type ChangeState = { labels: string[][] | null; messageIds?: string[]; error?: string };

// Sends the changes in requests of 25 conversations. A conversation whose reply shows a message the change did not name (one that
// arrived after the search) gets a second change with all its messages. Labels stay null where the reply does not show the
// conversation: Gmail leaves out a conversation whose labels did not change.
async function change(tab: SyncTab, changes: LabelChange[], sync: Sync): Promise<Map<string, ChangeState>>
{
  const states = new Map<string, ChangeState>();
  let pending = changes;
  for (let round = 0; round < 2 && pending.length; round++)
  {
    const retry: LabelChange[] = [];
    for (let start = 0; start < pending.length; start += perRequest)
    {
      const chunk = pending.slice(start, start + perRequest);
      const [reply] = await sync([{ endpoint: "s", body: changeBody(chunk), keep: "text" }]);
      // A request that Gmail refuses as a whole is sent again per conversation, so one bad conversation does not fail the others.
      if (reply.status !== 200 && reply.status !== 0 && chunk.length > 1)
      {
        const replies = await sync(chunk.map(item => ({ endpoint: "s", body: changeBody([item]), keep: "text" })));
        chunk.forEach((item, index) => record([item], replies[index], states, retry, round));
      }
      else
        record(chunk, reply, states, retry, round);
    }
    pending = retry;
  }
  await messageCache.store(tab.account, [...states].filter(([, state]) => state.messageIds).map(([threadId, state]) => ({ threadId,
    messages: state.messageIds!.map(id => ({ id })) })));
  return new Map(changes.map(item => [item.threadId, states.get(item.threadId) ?? { labels: null }]));
}

function record(part: LabelChange[], reply: SyncReply, states: Map<string, ChangeState>, retry: LabelChange[], round: number)
{
  if (reply.status !== 200 || reply.text === null)
  {
    for (const item of part)
      states.set(item.threadId, { labels: null, error: reply.status === 0 ? "Gmail did not answer the change in time; check the conversation before you retry"
        : `Gmail refused the change (HTTP ${reply.status})` });
    return;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(reply.text); }
  catch { parsed = null; }
  const statuses = changeStatuses(parsed);
  const threads = new Map(syncThreads(parsed).map(thread => [thread.threadId, thread]));
  part.forEach((item, index) =>
  {
    const status = statuses.get(index + 1);
    const thread = threads.get(item.threadId);
    if (status !== undefined && status !== 0)
      states.set(item.threadId, { labels: null, error: `Gmail refused the change (status ${status})` });
    else if (!thread)
      states.set(item.threadId, { labels: null });
    else
    {
      const labels = thread.messages.map(entry => entry.labels);
      const messageIds = thread.messages.map(entry => entry.id);
      if (round === 0 && messageIds.some(id => !item.messageIds.includes(id)) && !applied(labels, item.add, item.remove))
        retry.push({ ...item, messageIds });
      states.set(item.threadId, { labels, messageIds });
    }
  });
}
