import { vi } from "vitest";
import { gmailSyncPage } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import type { GmailSyncPageResult, SyncCall, SyncReply } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import type { GmailTabInfo } from "../src/tools/appdata/gmail/gmailTabPage.ts";

export type FakeMessage = { id: string; from?: [string, string]; time?: number; labels: string[]; attachments?: number };
export type FakeThread = { threadId: string; subject?: string; snippet?: string; time?: number; messages: FakeMessage[] };

// Gmail's positions: a message [id, [1, email, name], 4 x null, time, 2 x null, snippet, labels, attachments]; a conversation
// [subject, snippet, time, threadId, messages].
export const messageEntry = ({ id, from = ["ann@example.com", "Ann"], time = 1_796_000_000_000, labels, attachments = 0 }: FakeMessage) =>
  [id, [1, ...from], null, null, null, null, time, null, null, "text", labels, attachments ? Array.from({ length: attachments }, (_, index) => ["image/png", `f${index}.png`]) : null];
export const threadEntry = ({ threadId, subject = "Subject", snippet = " Snippet  text ", time = 1_796_000_000_000, messages }: FakeThread) =>
  [subject, snippet, time, threadId, messages.map(messageEntry)];
// A list ("bv") reply: [0, null, [[conversation, version], ...], more, history, ..., total at 11].
export const listReply = (threads: FakeThread[], total: [number, number] | null = [2, threads.length]) =>
  [0, null, threads.map(thread => [threadEntry(thread), 1]), 1, 79, 1, null, null, null, null, null, total];
// A state ("s") reply with the label definitions [[definition, version], ...] at [1][2].
export const stateReply = (labels: [string, string][]) =>
  [null, [0, null, [[["^all", "^all", null, null, null, null, 1], 5], ...labels.map(([id, name]) => [[id, name, null, null, null, null, 1, null, [4]], 7])]], null, [79]];
// A state ("s") reply requested with the filter feature: the label definitions, then the filters as [null, null, [null, filter]]
// after a history row at [1][5], as Gmail sends them.
export const filterStateReply = (labels: [string, string][], filters: unknown[][]) =>
  [null, [0, null, labels.map(([id, name]) => [[id, name, null, null, null, null, 1, null, [4]], 7]), null, [], [[1, 79, null, null, "0"],
    ...filters.map(filter => [null, null, [null, filter]])]], null, [79]];
// A change ("s") reply: statuses per change number, then the changed conversations as Gmail returns them.
export const changeReply = (statuses: number[], threads: FakeThread[]) =>
  [[statuses.map((status, index) => [index + 1, status, null, 80])], [0, null, null, null, [], threads.map(thread =>
    [[thread.threadId, null, [null, null, null, null, null, null, [threadEntry(thread)]]]])]];

export const labels: [string, string][] = [["^x_1", "[0-ToDelete]"], ["^x_2", "[2-Skipper]/Errors"], ["^x_3", "[4-Soukrome]/Travel"]];
export const tabInfo: GmailTabInfo = { account: "a@example.com", ik: "ab12", user: "0", threadId: null };

export type SyncHandler = (call: SyncCall) => SyncReply;
export const json = (value: unknown): SyncReply => ({ status: 200, text: JSON.stringify(value), messages: null });

// Models Chromium's chrome.storage.session (base::Value::Dict / base::flat_map), which sorts object keys alphabetically.
function sortStoredKeys(value: unknown): unknown
{
  if (Array.isArray(value))
    return value.map(sortStoredKeys);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, sortStoredKeys(v)]));
  return value;
}

// Stubs one signed-in Gmail tab 5 and answers each sync call through `handler`; calls are recorded. storage.session is a map.
export function syncFake(handler: SyncHandler)
{
  const calls: SyncCall[] = [];
  const store = new Map<string, unknown>();
  const tabUrls = new Map<number, string>([[5, "https://mail.google.com/mail/u/0/#inbox"]]);
  const get = vi.fn((tabId: number): Promise<{ id: number; url: string; discarded: boolean; windowId?: number; index?: number }> =>
    Promise.resolve({ id: tabId, windowId: 1, index: 0, url: tabUrls.get(tabId) ?? "https://mail.google.com/mail/u/0/#inbox", discarded: false }));
  const query = vi.fn(() => Promise.resolve([{ id: 5, windowId: 1, index: 0, lastAccessed: 1 }]));
  let nextTabId = 9;
  const create = vi.fn((options: { url?: string }) =>
  {
    const id = nextTabId++;
    const url = options.url ?? "https://mail.google.com/mail/u/0/#settings/filters";
    tabUrls.set(id, url);
    return Promise.resolve({ id, windowId: 1, index: 1, url });
  });
  const remove = vi.fn(() => Promise.resolve());
  const executeScript = vi.fn((injection: { func: unknown; args?: unknown[] }): Promise<{ result: unknown }[]> =>
  {
    if (injection.func !== gmailSyncPage)
      return Promise.resolve([{ result: tabInfo }]);
    const batch = injection.args![1] as SyncCall[];
    calls.push(...batch);
    return Promise.resolve([{ result: { kind: "replies", replies: batch.map(handler) } satisfies GmailSyncPageResult }]);
  });
  const session = {
    get: vi.fn((keys: string | string[]) =>
    {
      const list = Array.isArray(keys) ? keys : [keys];
      return Promise.resolve(Object.fromEntries(list.filter(key => store.has(key)).map(key => [key, sortStoredKeys(store.get(key))])));
    }),
    set: vi.fn((items: Record<string, unknown>) => { Object.entries(items).forEach(([key, value]) => store.set(key, sortStoredKeys(value))); return Promise.resolve(); }),
    remove: vi.fn((keys: string | string[]) => { (Array.isArray(keys) ? keys : [keys]).forEach(key => store.delete(key)); return Promise.resolve(); }),
  };
  vi.stubGlobal("chrome", { tabs: { get, query, create, remove }, scripting: { executeScript }, storage: { session } });
  return { calls, store, executeScript, get, create, remove };
}
