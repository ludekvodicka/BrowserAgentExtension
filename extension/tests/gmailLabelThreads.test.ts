import { afterEach, expect, it, vi } from "vitest";
import { gmailLabelThreads, resolveLabels } from "../src/tools/appdata/gmail/gmailLabelThreads.ts";
import { gmailLabels } from "../src/tools/appdata/gmail/gmailLabels.ts";
import { closeMatches, labelDefinitions } from "../src/tools/appdata/gmail/gmailSync.ts";
import type { SyncCall, SyncReply } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import { changeReply, json, labels, stateReply, syncFake } from "./gmailSyncFake.ts";
import type { FakeThread } from "./gmailSyncFake.ts";

afterEach(() => vi.unstubAllGlobals());

const definitions = labelDefinitions(stateReply(labels));
type Change = { number: number; threadId: string; add: string[] | null; remove: string[] | null; messageIds: string[] };
const changesOf = (call: SyncCall): Change[] => (JSON.parse(call.body) as [null, [[number, [string, unknown[]]][]]])[1][0].map(([number, [threadId, details]]) =>
{
  const [add, remove, messageIds] = details[6] as [string[] | null, string[] | null, string[]];
  return { number, threadId, add, remove, messageIds };
});
const isChange = (call: SyncCall) => call.endpoint === "s" && call.body.startsWith("[null,");

// A Gmail whose conversations hold `messages`; a change call applies its label ids to the named messages and answers with each
// changed conversation, as Gmail does. `answer` can replace the answer to a change call.
function gmail(messages: Record<string, { id: string; labels: string[] }[]>, answer?: (changes: Change[]) => SyncReply | null)
{
  const fake = syncFake(call =>
  {
    if (call.endpoint === "fd")
    {
      const threadId = (JSON.parse(call.body) as [[[string]]])[0][0][0];
      return { status: 200, text: null, messages: messages[threadId] ?? [] };
    }
    if (!isChange(call))
      return json(stateReply(labels));
    const changes = changesOf(call);
    const replaced = answer?.(changes);
    if (replaced)
      return replaced;
    const changed: FakeThread[] = [];
    for (const change of changes)
    {
      let touched = false;
      for (const message of messages[change.threadId] ?? [])
      {
        if (!change.messageIds.includes(message.id))
          continue;
        const before = message.labels.join();
        message.labels = [...new Set([...message.labels.filter(id => !(change.remove ?? []).includes(id)), ...(change.add ?? [])])];
        touched ||= before !== message.labels.join();
      }
      if (touched)
        changed.push({ threadId: change.threadId, messages: messages[change.threadId] });
    }
    return json(changeReply(changes.map(() => 0), changed));
  });
  return fake;
}

const inbox = (id: string) => ({ id, labels: ["^all", "^i", "^smartlabel_promo"] });

it.each([
  [{ account: "a@example.com", add: ["[0-ToDelete]"] }, "\"threadIds\" is required"],
  [{ threadIds: ["thread-f:1"], add: ["[0-ToDelete]"] }, "\"account\" or \"tabId\" is required"],
  [{ account: "a@example.com", threadIds: ["thread-f:1"] }, "Name at least one label"],
  [{ account: "a@example.com", threadIds: [], add: ["x"] }, "\"threadIds\" must be an array"],
  [{ account: "a@example.com", threadIds: ["thread-f:1", "thread-f:1"], add: ["x"] }, "\"threadIds\" must be an array"],
  [{ account: "a@example.com", threadIds: Array.from({ length: 101 }, (_, index) => `thread-f:${index}`), add: ["x"] }, "\"threadIds\" must be an array"],
  [{ account: "a@example.com", threadIds: ["msg-f:1"], add: ["x"] }, "\"threadIds\" must be an array"],
  [{ account: "a@example.com", threadIds: ["thread-f:1"], add: ["Trash"] }, "\"Trash\" is refused: this tool never trashes or deletes mail"],
  [{ account: "a@example.com", threadIds: ["thread-f:1"], add: ["spam", "INBOX"] }, "\"SPAM\" in \"add\" moves conversations out of the inbox"],
  [{ account: "a@example.com", threadIds: ["thread-f:1"], remove: ["SPAM", "inbox"] }, "\"SPAM\" in \"remove\" moves conversations back to the inbox"],
  [{ account: "a@example.com", threadIds: ["thread-f:1"], remove: ["trash"] }, "\"trash\" is refused"],
  [{ account: "a@example.com", threadIds: ["thread-f:1"], add: ["x"], remove: ["X"] }, "\"x\" is in both"],
  [{ account: "a@example.com", threadIds: ["thread-f:1"], add: ["x"], delete: true }, "Unknown key \"delete\""],
])("refuses %j before touching a tab", async (args, message) =>
{
  const s = gmail({});
  expect(await gmailLabelThreads.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(s.executeScript).not.toHaveBeenCalled();
});

it("resolves INBOX, UNREAD, SPAM and user labels by exact name or letter case, and names close matches of an unknown label", () =>
{
  expect(resolveLabels(["inbox", "Unread", "Spam", "[0-ToDelete]", "[2-skipper]/errors"], definitions)).toEqual({ ids: ["^i", "^u", "^s", "^x_1", "^x_2"],
    names: ["inbox", "Unread", "Spam", "[0-ToDelete]", "[2-skipper]/errors"] });
  expect(resolveLabels(["STARRED"], definitions)).toMatchObject({ code: "tool_args_invalid", message: expect.stringContaining("only INBOX, UNREAD and SPAM can be added or removed") as unknown });
  expect(resolveLabels(["[4-Soukrome]/Travl"], definitions)).toMatchObject({ code: "tool_args_invalid",
    message: expect.stringContaining("no label \"[4-Soukrome]/Travl\"; close matches: \"[4-Soukrome]/Travel\". The tool does not create labels") as unknown });
  expect(closeMatches("errors", definitions)).toEqual(["[2-Skipper]/Errors"]);
  expect(closeMatches("Completely different", definitions)).toEqual([]);
});

it("archives remembered conversations in one request with all their messages and reads the labels back", async () =>
{
  const messages = { "thread-f:1": [inbox("msg-f:1"), inbox("msg-f:2")], "thread-f:3": [inbox("msg-f:3")] };
  const s = gmail(messages);
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1", "msg-f:2"]);
  s.store.set("gmailMessages:a@example.com:thread-f:3", ["msg-f:3"]);
  const result = await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1", "thread-f:3"], add: ["[0-ToDelete]"], remove: ["INBOX"] });
  expect(result).toEqual({ ok: true, value: { account: "a@example.com", tabId: 5, add: ["[0-ToDelete]"], remove: ["INBOX"], changed: 2, failed: 0, results: [
    { threadId: "thread-f:1", ok: true, labels: ["CATEGORY_PROMOTIONS", "[0-ToDelete]"] }, { threadId: "thread-f:3", ok: true, labels: ["CATEGORY_PROMOTIONS", "[0-ToDelete]"] }] } });
  expect(s.calls.map(call => call.endpoint)).toEqual(["s", "s"]);
  expect(changesOf(s.calls[1])).toEqual([{ number: 1, threadId: "thread-f:1", add: ["^x_1"], remove: ["^i"], messageIds: ["msg-f:1", "msg-f:2"] },
    { number: 2, threadId: "thread-f:3", add: ["^x_1"], remove: ["^i"], messageIds: ["msg-f:3"] }]);
});

it("marks conversations read by removing both of Gmail's unread ids from every message, and unread by adding UNREAD", async () =>
{
  const messages = { "thread-f:1": [{ id: "msg-f:1", labels: ["^all", "^x_1", "^u", "^us"] }, { id: "msg-f:2", labels: ["^all", "^x_1", "^u"] }] };
  const s = gmail(messages);
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1", "msg-f:2"]);
  expect(await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1"], remove: ["UNREAD"] })).toMatchObject({ ok: true,
    value: { remove: ["UNREAD"], changed: 1, results: [{ threadId: "thread-f:1", ok: true, labels: ["[0-ToDelete]"] }] } });
  expect(changesOf(s.calls[1])).toEqual([{ number: 1, threadId: "thread-f:1", add: null, remove: ["^u", "^us"], messageIds: ["msg-f:1", "msg-f:2"] }]);
  expect(messages["thread-f:1"].map(message => message.labels)).toEqual([["^all", "^x_1"], ["^all", "^x_1"]]);
  expect(await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1"], add: ["UNREAD"] })).toMatchObject({ ok: true,
    value: { results: [{ threadId: "thread-f:1", ok: true, labels: ["UNREAD", "[0-ToDelete]"] }] } });
  expect(changesOf(s.calls[3])).toEqual([{ number: 1, threadId: "thread-f:1", add: ["^u"], remove: null, messageIds: ["msg-f:1", "msg-f:2"] }]);
});

it("reports spam by adding SPAM and removing INBOX, and not spam by removing SPAM and adding INBOX", async () =>
{
  const messages = { "thread-f:1": [inbox("msg-f:1")] };
  const s = gmail(messages);
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  expect(await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1"], add: ["SPAM"] })).toMatchObject({ ok: true,
    value: { add: ["SPAM"], changed: 1, results: [{ threadId: "thread-f:1", ok: true, labels: ["SPAM", "CATEGORY_PROMOTIONS"] }] } });
  expect(changesOf(s.calls[1])).toEqual([{ number: 1, threadId: "thread-f:1", add: ["^s"], remove: ["^i"], messageIds: ["msg-f:1"] }]);
  expect(await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1"], remove: ["spam"] })).toMatchObject({ ok: true,
    value: { remove: ["spam"], changed: 1, results: [{ threadId: "thread-f:1", ok: true, labels: ["INBOX", "CATEGORY_PROMOTIONS"] }] } });
  expect(changesOf(s.calls[3])).toEqual([{ number: 1, threadId: "thread-f:1", add: ["^i"], remove: ["^s"], messageIds: ["msg-f:1"] }]);
});

it("reads the messages of a conversation the search did not list, and reports one the account does not have", async () =>
{
  const s = gmail({ "thread-f:1": [inbox("msg-f:1")] });
  const result = await gmailLabelThreads.run({ tabId: 5, threadIds: ["thread-f:1", "thread-f:9"], remove: ["INBOX"] });
  expect(result).toMatchObject({ ok: true, value: { changed: 1, failed: 1, results: [{ threadId: "thread-f:1", ok: true, labels: ["CATEGORY_PROMOTIONS"] },
    { threadId: "thread-f:9", ok: false, labels: null, error: expect.stringContaining("shows no conversation thread-f:9") as unknown }] } });
  expect(s.calls.map(call => call.endpoint)).toEqual(["s", "fd", "fd", "s"]);
  expect(s.store.get("gmailMessages:a@example.com:thread-f:1")).toEqual(["msg-f:1"]);
});

it("reads back a conversation that already had the labels, which Gmail leaves out of its answer", async () =>
{
  const s = gmail({ "thread-f:1": [{ id: "msg-f:1", labels: ["^all", "^x_1"] }] });
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  expect(await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1"], add: ["[0-ToDelete]"] })).toMatchObject({ ok: true,
    value: { results: [{ threadId: "thread-f:1", ok: true, labels: ["[0-ToDelete]"] }] } });
  expect(s.calls.map(call => call.endpoint)).toEqual(["s", "s", "fd"]);
});

it("changes again with every message when a message arrived after the search", async () =>
{
  const messages = { "thread-f:1": [inbox("msg-f:1"), inbox("msg-f:2")] };
  const s = gmail(messages);
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  expect(await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1"], remove: ["INBOX"] })).toMatchObject({ ok: true,
    value: { results: [{ threadId: "thread-f:1", ok: true, labels: ["CATEGORY_PROMOTIONS"] }] } });
  expect(s.calls.filter(isChange).map(call => changesOf(call)[0].messageIds)).toEqual([["msg-f:1"], ["msg-f:1", "msg-f:2"]]);
  expect(s.store.get("gmailMessages:a@example.com:thread-f:1")).toEqual(["msg-f:1", "msg-f:2"]);
});

it("sends 25 conversations per request and retries a refused request one conversation at a time", async () =>
{
  const ids = Array.from({ length: 30 }, (_, index) => `thread-f:${index + 1}`);
  const messages = Object.fromEntries(ids.map(id => [id, [inbox(id.replace("thread", "msg"))]]));
  const s = gmail(messages, changes => changes.length > 1 && changes.some(change => change.threadId === "thread-f:7") ? { status: 500, text: null, messages: null }
    : changes.length === 1 && changes[0].threadId === "thread-f:7" ? json(changeReply([5], [])) : null);
  ids.forEach(id => s.store.set(`gmailMessages:a@example.com:${id}`, [id.replace("thread", "msg")]));
  const result = await gmailLabelThreads.run({ account: "a@example.com", threadIds: ids, add: ["[0-ToDelete]"] }) as { value: { changed: number; failed: number; results: { ok: boolean; error?: string }[] } };
  expect(result.value).toMatchObject({ changed: 29, failed: 1 });
  expect(result.value.results[6]).toEqual({ threadId: "thread-f:7", ok: false, labels: null, error: "Gmail refused the change (status 5)" });
  expect(s.calls.filter(isChange).map(call => changesOf(call).length)).toEqual([25, ...Array.from({ length: 25 }, () => 1), 5]);
});

it("reports a change Gmail did not answer in time without reading the conversation again", async () =>
{
  const s = gmail({ "thread-f:1": [inbox("msg-f:1")] }, () => ({ status: 0, text: null, messages: null }));
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  expect(await gmailLabelThreads.run({ account: "a@example.com", threadIds: ["thread-f:1"], remove: ["INBOX"] })).toMatchObject({ ok: true,
    value: { failed: 1, results: [{ ok: false, error: expect.stringContaining("did not answer the change in time") as unknown }] } });
  expect(s.calls.map(call => call.endpoint)).toEqual(["s", "s"]);
});

it("lists user labels with ids and the system labels, of which only INBOX, UNREAD and SPAM are changeable", async () =>
{
  const s = gmail({});
  const result = await gmailLabels.run({ account: "a@example.com" }) as { ok: true; value: { labels: unknown[]; system: { name: string; changeable: boolean }[] } };
  expect(result).toMatchObject({ ok: true, value: { account: "a@example.com", tabId: 5 } });
  expect(result.value.labels).toEqual([{ id: "^x_1", name: "[0-ToDelete]", type: "user" }, { id: "^x_2", name: "[2-Skipper]/Errors", type: "user" },
    { id: "^x_3", name: "[4-Soukrome]/Travel", type: "user" }]);
  expect(result.value.system.filter(label => label.changeable).map(label => label.name)).toEqual(["INBOX", "UNREAD", "SPAM"]);
  expect(result.value.system.map(label => label.name)).toContain("TRASH");
  expect(s.calls.map(call => call.endpoint)).toEqual(["s"]);
  expect(await gmailLabels.run({ folder: "x" })).toMatchObject({ ok: false, code: "tool_args_invalid" });
});
