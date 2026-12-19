import { afterEach, expect, it, vi } from "vitest";
import { gmailSearch } from "../src/tools/appdata/gmail/gmailSearch.ts";
import { gmailSyncPage } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import { json, labels, listReply, stateReply, syncFake, tabInfo } from "./gmailSyncFake.ts";
import type { FakeThread } from "./gmailSyncFake.ts";

afterEach(() => vi.unstubAllGlobals());

const threads: FakeThread[] = [
  { threadId: "thread-f:11", subject: "Faktura", time: Date.UTC(2026, 10, 6, 17, 6), messages: [
    { id: "msg-f:11", from: ["e-bill@eon.cz", "E.ON"], labels: ["^all", "^i", "^x_2", "^smartlabel_notification"], attachments: 1 },
    { id: "msg-f:12", from: ["E-Bill@eon.cz", "E.ON"], labels: ["^all", "^i", "^u"] },
    { id: "msg-a:r-13", from: ["me@example.com", "Me"], labels: ["^all", "^r"] }] },
  { threadId: "thread-a:r-14", subject: "Re: Travel", messages: [{ id: "msg-a:r-14", from: ["bob@example.com", "bob@example.com"], labels: ["^all", "^x_3"] }] }];

function setup(total: [number, number] | null = [2, 2])
{
  return syncFake(call => call.endpoint === "bv" ? json(listReply(threads, total)) : json(stateReply(labels)));
}

it.each([[{}], [{ query: "x" }], [{ tabId: 5 }], [{ tabId: 5, query: " " }], [{ tabId: 5, query: "a\nb" }], [{ tabId: 5, query: "x".repeat(501) }],
  [{ tabId: 5, query: "x", limit: 0 }], [{ tabId: 5, query: "x", limit: 101 }], [{ tabId: 5, query: "x", page: 0 }], [{ tabId: 5, query: "x", page: 1.5 }],
  [{ tabId: 5, query: "x", folder: "inbox" }], [{ tabId: 5, query: "x", account: "nope" }], [[]]])(
  "refuses args %j before touching a tab", async args =>
  {
    const s = setup();
    expect(await gmailSearch.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid" });
    expect(s.get).not.toHaveBeenCalled();
    expect(s.executeScript).not.toHaveBeenCalled();
  });

it("lists one page with sender addresses, label names, ISO dates and Gmail's exact total", async () =>
{
  const s = setup();
  const result = await gmailSearch.run({ tabId: 5, query: " from:eon.cz faktura ", account: "A@example.com" });
  expect(result).toMatchObject({ ok: true, value: { account: "a@example.com", tabId: 5, query: "from:eon.cz faktura", page: 1, pageSize: 50, range: "1–2 of 2",
    total: 2, totalExact: true, hasMore: false, truncated: false } });
  const rows = (result as { value: { threads: unknown[] } }).value.threads;
  expect(rows).toEqual([
    { threadId: "thread-f:11", subject: "Faktura", from: ["E.ON <e-bill@eon.cz>"], fromEmails: ["e-bill@eon.cz"], date: expect.any(String) as unknown,
      dateIso: "2026-11-06T17:06:00.000Z", snippet: "Snippet text", labels: ["INBOX", "UNREAD", "DRAFT", "CATEGORY_UPDATES", "[2-Skipper]/Errors"], messageCount: 3,
      unread: true, hasAttachment: true },
    { threadId: "thread-a:r-14", subject: "Re: Travel", from: ["bob@example.com"], fromEmails: ["bob@example.com"], date: expect.any(String) as unknown,
      dateIso: expect.any(String) as unknown, snippet: "Snippet text", labels: ["[4-Soukrome]/Travel"], messageCount: 1, unread: false, hasAttachment: false }]);
  expect(s.calls.map(call => call.endpoint)).toEqual(["s", "bv"]);
  expect(s.executeScript).toHaveBeenLastCalledWith(expect.objectContaining({ target: { tabId: 5, frameIds: [0] }, world: "MAIN", func: gmailSyncPage }));
});

it("asks Gmail for the named page and page size and remembers each conversation's messages", async () =>
{
  const s = setup([1, 201]);
  const result = await gmailSearch.run({ account: "a@example.com", query: "in:inbox", limit: 2, page: 3 });
  const list = JSON.parse(s.calls[1].body) as unknown[][];
  expect([list[0][1], list[0][3], list[0][9]]).toEqual([2, "in:inbox", 2]);
  expect(result).toMatchObject({ ok: true, value: { tabId: 5, page: 3, pageSize: 2, range: "5–6 of about 201", total: 201, totalExact: false, hasMore: true, truncated: true } });
  expect(Object.fromEntries(s.store)).toEqual({ "gmailMessages:a@example.com:thread-f:11": ["msg-f:11", "msg-f:12", "msg-a:r-13"],
    "gmailMessages:a@example.com:thread-a:r-14": ["msg-a:r-14"] });
});

it("ends paging at Gmail's exact total", async () =>
{
  setup([2, 4]);
  expect(await gmailSearch.run({ tabId: 5, query: "x", limit: 2, page: 2 })).toMatchObject({ ok: true, value: { range: "3–4 of 4", hasMore: false } });
});

it("refuses a tab that is not Gmail or of another account before it searches", async () =>
{
  const s = setup();
  s.get.mockImplementation((tabId: number) => Promise.resolve({ id: tabId, url: "https://example.com/", discarded: false }));
  expect(await gmailSearch.run({ tabId: 5, query: "x" })).toMatchObject({ ok: false, code: "tab_missing" });
  const t = setup();
  expect(await gmailSearch.run({ tabId: 5, query: "x", account: "b@gmail.com" })).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(t.calls).toEqual([]);
});

it("names the step and Gmail's answer when the list request fails", async () =>
{
  syncFake(call => call.endpoint === "bv" ? { status: 403, text: null, messages: null } : json(stateReply(labels)));
  expect(await gmailSearch.run({ tabId: 5, query: "x", page: 2 })).toMatchObject({ ok: false, code: "extension_error",
    message: expect.stringContaining("the step \"list page 2 of the search in tab 5\" failed (Gmail answered HTTP 403 to the search") as unknown });
});

it("asks for a reload when the tab has no Gmail client data", async () =>
{
  const s = setup();
  s.executeScript.mockImplementation((injection: { func: unknown }) => Promise.resolve([{ result: (injection.func === gmailSyncPage ? { kind: "no_client" } : tabInfo) as typeof tabInfo }]));
  expect(await gmailSearch.run({ tabId: 5, query: "x" })).toMatchObject({ ok: false, code: "extension_error", message: expect.stringContaining("reload that tab") as unknown });
});
