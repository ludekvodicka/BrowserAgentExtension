import { runInThisContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { changeBody, changeStatuses, labelDefinitions, labelNames, listBody, listTotal, parseReply, syncThreads } from "../src/tools/appdata/gmail/gmailSync.ts";
import { gmailSyncPage } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import type { SyncCall } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import { changeReply, labels, listReply, stateReply } from "./gmailSyncFake.ts";

afterEach(() => vi.useRealTimers());

const one = { threadId: "thread-f:11", subject: "Faktura", time: 1_796_000_000_000, messages: [
  { id: "msg-f:11", from: ["e-bill@eon.cz", "E.ON"] as [string, string], labels: ["^all", "^i", "^x_2"], attachments: 2 },
  { id: "msg-a:r-12", from: ["me@example.com", ""] as [string, string], labels: ["^all", "^f", "^u"] }] };

it("reads conversations from a list reply and from a change reply alike", () =>
{
  const expected = [{ threadId: "thread-f:11", subject: "Faktura", snippet: " Snippet  text ", time: 1_796_000_000_000, messages: [
    { id: "msg-f:11", from: { email: "e-bill@eon.cz", name: "E.ON" }, time: 1_796_000_000_000, labels: ["^all", "^i", "^x_2"], attachments: 2 },
    { id: "msg-a:r-12", from: { email: "me@example.com", name: "" }, time: 1_796_000_000_000, labels: ["^all", "^f", "^u"], attachments: 0 }] }];
  expect(syncThreads(listReply([one]))).toEqual(expected);
  expect(syncThreads(changeReply([0], [one]))).toEqual(expected);
  expect(syncThreads([0, null, [[["Not a conversation", "", 1, "thread-x:1", []], 1]]])).toEqual([]);
});

it("reads user label definitions, totals and change statuses", () =>
{
  expect(labelDefinitions(stateReply([["^x_9", "[1-Acme s.r.o.]"], ...labels]))).toEqual([{ id: "^x_1", name: "[0-ToDelete]" }, { id: "^x_9", name: "[1-Acme s.r.o.]" },
    { id: "^x_2", name: "[2-Skipper]/Errors" }, { id: "^x_3", name: "[4-Soukrome]/Travel" }]);
  expect(listTotal(listReply([], [2, 10]))).toEqual({ total: 10, exact: true });
  expect(listTotal(listReply([], [1, 201]))).toEqual({ total: 201, exact: false });
  expect(listTotal([0])).toBeNull();
  expect(changeStatuses(changeReply([0, 3], []))).toEqual(new Map([[1, 0], [2, 3]]));
});

it("names system labels in Gmail API spelling and user labels by full name, dropping Gmail's internal ones", () =>
{
  expect(labelNames(["^all", "^x_2", "^i", "^u", "^smartlabel_promo", "^io_lr"], labelDefinitions(stateReply(labels)))).toEqual(["INBOX", "UNREAD", "CATEGORY_PROMOTIONS", "[2-Skipper]/Errors"]);
});

it("builds a list request for a page and a change that names every message", () =>
{
  const list = JSON.parse(listBody("in:inbox", 100, 2)) as unknown[][];
  expect([list[0][0], list[0][1], list[0][3], list[0][9]]).toEqual([79, 100, "in:inbox", 2]);
  expect(JSON.parse(changeBody([{ threadId: "thread-f:1", add: ["^x_1"], remove: [], messageIds: ["msg-f:1"] },
    { threadId: "thread-f:2", add: [], remove: ["^i"], messageIds: ["msg-f:2", "msg-f:3"] }]))).toEqual([null, [[
    [1, ["thread-f:1", [null, null, null, null, null, null, [["^x_1"], null, ["msg-f:1"]]]]],
    [2, ["thread-f:2", [null, null, null, null, null, null, [null, ["^i"], ["msg-f:2", "msg-f:3"]]]]]]], [1, null, null, null, [null, 0], null, 1], null, 2]);
});

type Page = { globals?: unknown; scripts?: string[]; origin?: string };
function page({ globals = [null, null, 1024, "gmail.build_1", null, null, null, null, null, "ab12"], scripts = ["_GM_setData({\"w43KIf\":[\"sdpc\",\"XSRF:1\"]});"],
  origin = "https://mail.google.com" }: Page, fetch: (url: string, init: RequestInit) => Promise<Response>)
{
  const run = runInThisContext("((window, document, location, fetch) => (" + gmailSyncPage.toString() + "))") as
    (...args: unknown[]) => typeof gmailSyncPage;
  return run({ GLOBALS: globals }, { scripts: scripts.map(text => ({ text })) }, { origin }, fetch);
}

it("sends each call with Gmail's client header and token and keeps only message labels of a whole conversation, spam outside All Mail included", async () =>
{
  const sent: { url: string; init: RequestInit }[] = [];
  const conversation = [0, [["thread-f:1", null, [["msg-f:1", [[[1, "me"]], null, ["^all", "^i"], "<html>body</html>"]], ["msg-f:2", [["^all", "^x_1"]]], ["msg-f:3", [["^s", "^smartlabel_promo"]]]]]]];
  const run = page({}, (url, init) =>
  {
    sent.push({ url, init });
    return Promise.resolve(new Response(JSON.stringify(url.includes("/fd") ? conversation : [1]), { status: 200 }));
  });
  const calls: SyncCall[] = [{ endpoint: "s", body: "[1]", keep: "text" }, { endpoint: "fd", body: "[2]", keep: "messages" }];
  expect(await run("0", calls, 5_000)).toEqual({ kind: "replies", replies: [{ status: 200, text: "[1]", messages: null },
    { status: 200, text: null, messages: [{ id: "msg-f:1", labels: ["^all", "^i"] }, { id: "msg-f:2", labels: ["^all", "^x_1"] },
      { id: "msg-f:3", labels: ["^s", "^smartlabel_promo"] }] }] });
  expect(sent.map(({ url }) => url)).toEqual(["/sync/u/0/i/s?hl=en&c=0&rt=r&pt=ji", "/sync/u/0/i/fd?hl=en&c=0&rt=r&pt=ji"]);
  expect(sent[0].init).toMatchObject({ method: "POST", body: "[1]", cache: "no-store", redirect: "error", headers: { "X-Framework-Xsrf-Token": "XSRF:1",
    "X-Gmail-BTAI": JSON.stringify([null, null, [], null, "ab12", null, 25, "gmail.build_1", 1, 5, "", null, null, null, null, 1024]) } });
});

it("refuses without Gmail's client data and reports refused, failed and late calls by status", async () =>
{
  const answer = () => Promise.resolve(new Response("[]", { status: 200 }));
  expect(await page({ scripts: [] }, answer)("0", [], 1_000)).toEqual({ kind: "no_client" });
  expect(await page({ globals: null }, answer)("0", [], 1_000)).toEqual({ kind: "no_client" });
  expect(await page({ origin: "https://evil.example" }, answer)("0", [], 1_000)).toEqual({ kind: "no_client" });
  const call: SyncCall = { endpoint: "s", body: "[]", keep: "text" };
  expect(await page({}, () => Promise.resolve(new Response("x", { status: 500 })))("0", [call], 1_000)).toEqual({ kind: "replies", replies: [{ status: 500, text: null, messages: null }] });
  expect(await page({}, () => Promise.resolve(new Response("[\"er\",null,null,null,null,403,null,null,null,7]", { status: 403 })))("0", [call], 1_000))
    .toEqual({ kind: "replies", replies: [{ status: 403, text: null, messages: null, error: 7 }] });
  expect(await page({}, () => Promise.resolve(new Response("[\"er\",null,403]", { status: 403 })))("0", [call], 1_000))
    .toEqual({ kind: "replies", replies: [{ status: 403, text: null, messages: null }] });
  expect(await page({}, () => Promise.reject(new TypeError("Failed to fetch")))("0", [call], 1_000)).toEqual({ kind: "replies", replies: [{ status: -1, text: null, messages: null }] });
  vi.useFakeTimers();
  const late = page({}, (_url, init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new Error("aborted")))))("0", [call], 1_000);
  await vi.advanceTimersByTimeAsync(1_100);
  expect(await late).toEqual({ kind: "replies", replies: [{ status: 0, text: null, messages: null }] });
});

it("runs at most six requests at once and keeps the replies in call order", async () =>
{
  let open = 0;
  let most = 0;
  const run = page({}, async (_url, init) =>
  {
    most = Math.max(most, ++open);
    await new Promise(resolve => setTimeout(resolve, 5));
    open--;
    return new Response(init.body as string, { status: 200 });
  });
  const calls = Array.from({ length: 14 }, (_, index): SyncCall => ({ endpoint: "s", body: `[${index}]`, keep: "text" }));
  const result = await run("0", calls, 5_000);
  expect(most).toBe(6);
  expect(result.kind === "replies" && result.replies.map(reply => reply.text)).toEqual(calls.map(call => call.body));
});

it("names Gmail's error number in a refused reply", () =>
{
  expect(() => parseReply({ status: 403, text: null, messages: null, error: 7 }, "the new filter")).toThrow("Gmail answered HTTP 403 (error 7) to the new filter");
  expect(() => parseReply({ status: 500, text: null, messages: null }, "the search")).toThrow("Gmail answered HTTP 500 to the search;");
});
