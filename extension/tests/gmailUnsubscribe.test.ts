import { runInThisContext } from "node:vm";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { gmailRawPage } from "../src/tools/appdata/gmail/gmailRawPage.ts";
import type { GmailRawPageResult } from "../src/tools/appdata/gmail/gmailRawPage.ts";
import { gmailUnsubscribe } from "../src/tools/appdata/gmail/gmailUnsubscribe.ts";
import { decodeHeader, unsubscribeInfo } from "../src/tools/appdata/gmail/gmailUnsubscribeFormat.ts";
import { gmailUnsubscribeInfo, newestMessage } from "../src/tools/appdata/gmail/gmailUnsubscribeInfo.ts";
import { syncFake, tabInfo } from "./gmailSyncFake.ts";

afterEach(() => vi.unstubAllGlobals());

const signature = "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=news.example.com; s=s1;\n h=From:To:Subject:Date:List-Unsubscribe:\n\tList-Unsubscribe-Post:Message-ID; bh=YWJj; b=eHl6";
const gmailResults = "Authentication-Results: mx.google.com;\n       dkim=pass header.i=@news.example.com header.s=s1 header.b=eHl6;\n       spf=pass smtp.mailfrom=bounce@news.example.com";
// Quoted-printable as a sender writes it: "=" and every byte outside ASCII as =XX, with one soft line break.
const quotedPrintable = (value: string) => [...Buffer.from(value, "utf8")].map(byte => byte === 61 || byte > 126 ? `=${byte.toString(16).toUpperCase().padStart(2, "0")}`
  : String.fromCharCode(byte)).join("");
const html = quotedPrintable("<p>Deals</p><a href=\"https://shop.example.com/item?id=1&amp;x=2\">Shop now</a> <a href='https://news.example.com/u?t=abc&amp;l=cs'>Odhlásit odběr</a>"
  + " <a href=\"https://news.example.com/prefs\" title=\"Manage your email preferences\"><img src=\"p.png\"></a> <a href=\"mailto:x@example.com\">unsubscribe</a>")
  .replace("Shop now", "Shop =\r\nnow");
const text = Buffer.from("Deals\nTo unsubscribe, open:\nhttps://news.example.com/u?t=plain\nShop: https://shop.example.com/\n").toString("base64");

function raw({ list = "<mailto:unsub@news.example.com?subject=unsubscribe%20me>,\n <https://news.example.com/one-click?t=abc>", post = "List-Unsubscribe=One-Click",
  dkim = signature, results = gmailResults, forged = "" } = {})
{
  const headers = [results, "Received: from mail.news.example.com", forged, dkim, "From: =?UTF-8?B?xaBvcA==?= <shop@news.example.com>",
    "Subject: =?utf-8?Q?Velk=C3=A9?= =?utf-8?Q?_slevy?=", "Date: Sat, 5 Dec 2026 11:16:55 +0000", list && `List-Unsubscribe: ${list}`,
    post && `List-Unsubscribe-Post: ${post}`, "MIME-Version: 1.0", "Content-Type: multipart/alternative; boundary=\"b1\""].filter(Boolean);
  const body = ["--b1", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", text, "--b1", "Content-Type: text/html; charset=\"UTF-8\"",
    "Content-Transfer-Encoding: quoted-printable", "", html, "--b1--", ""];
  return [...headers, "", ...body].join("\r\n");
}

it("reads the List-Unsubscribe targets, a signed one-click offer and the body's unsubscribe links", () =>
{
  expect(unsubscribeInfo(raw())).toEqual({ from: "Šop <shop@news.example.com>", subject: "Velké slevy", date: "Sat, 5 Dec 2026 11:16:55 +0000",
    listUnsubscribe: { mailto: [{ address: "unsub@news.example.com", subject: "unsubscribe me", body: null, url: "mailto:unsub@news.example.com?subject=unsubscribe%20me" }],
      https: ["https://news.example.com/one-click?t=abc"], other: [] },
    oneClick: { offered: true, signed: true, signer: "news.example.com", url: "https://news.example.com/one-click?t=abc" },
    bodyLinks: [{ url: "https://news.example.com/u?t=plain", text: "To unsubscribe, open:" }, { url: "https://news.example.com/u?t=abc&l=cs", text: "Odhlásit odběr" },
      { url: "https://news.example.com/prefs", text: "" }] });
});

it("offers one click only with the POST header and an https target, and counts it signed only by Gmail's own DKIM pass over both headers", () =>
{
  expect(unsubscribeInfo(raw({ post: "" })).oneClick).toEqual({ offered: false, signed: false, signer: null, url: null });
  expect(unsubscribeInfo(raw({ list: "<mailto:unsub@news.example.com>" })).oneClick.offered).toBe(false);
  expect(unsubscribeInfo(raw({ dkim: signature.replace("\tList-Unsubscribe-Post:", "") })).oneClick).toMatchObject({ offered: true, signed: false });
  expect(unsubscribeInfo(raw({ results: gmailResults.replace("dkim=pass", "dkim=fail") })).oneClick.signed).toBe(false);
  expect(unsubscribeInfo(raw({ results: gmailResults.replace("header.s=s1", "header.s=other") })).oneClick.signed).toBe(false);
  // A sender's own Authentication-Results below Gmail's does not count.
  expect(unsubscribeInfo(raw({ results: "Authentication-Results: mx.google.com; dkim=none", forged: gmailResults })).oneClick.signed).toBe(false);
  expect(unsubscribeInfo(raw({ list: "" })).listUnsubscribe).toBeNull();
  expect(unsubscribeInfo(raw({ list: "<http://news.example.com/u>" })).listUnsubscribe).toEqual({ mailto: [], https: [], other: ["http://news.example.com/u"] });
  expect(decodeHeader("plain =?iso-8859-2?Q?=B9koda?=")).toBe("plain škoda");
});

it("takes the newest received message of a conversation", () =>
{
  expect(newestMessage(["msg-f:9", "msg-f:12", "msg-a:r-1"])).toBe("msg-f:12");
  expect(newestMessage(["msg-a:r-1", "msg-a:r-2"])).toBe("msg-a:r-2");
});

function rawPage(answer: (url: string) => Response | Promise<Response>, origin = "https://mail.google.com")
{
  const urls: string[] = [];
  const fetcher = vi.fn((url: string) => { urls.push(url); return Promise.resolve(answer(url)); });
  const run = (runInThisContext(`((fetch, location, DOMParser, AbortSignal) => (${gmailRawPage.toString()}))`) as
    (...args: unknown[]) => typeof gmailRawPage)(fetcher, { origin }, new JSDOM("").window.DOMParser, AbortSignal);
  return { urls, run };
}
const htmlResponse = (body: string, status = 200) => new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });

it("raw page reads the original from Gmail's Show original page, its download link or a text answer", async () =>
{
  const shown = rawPage(() => htmlResponse("<html><body><pre class=\"raw_message_text\" id=\"raw_message_text\">From: a &lt;a@example.com&gt;\nSubject: Hi</pre></body></html>"));
  expect(await shown.run("1", "ab12", "msg-f:7", 100, 1_000)).toEqual({ kind: "raw", text: "From: a <a@example.com>\nSubject: Hi", truncated: false });
  expect(shown.urls).toEqual(["/mail/u/1/?ik=ab12&view=om&permmsgid=msg-f%3A7"]);
  expect(await shown.run("1", "ab12", "msg-f:7", 10, 1_000)).toEqual({ kind: "raw", text: "From: a <a", truncated: true });
  const linked = rawPage(url => url.includes("view=om") ? htmlResponse("<a href=\"?view=att&amp;th=1&amp;attid=0&amp;disp=comp&amp;safe=1\">Download</a>")
    : new Response("From: b", { headers: { "Content-Type": "text/plain" } }));
  expect(await linked.run("0", "ab12", "msg-f:7", 100, 1_000)).toEqual({ kind: "raw", text: "From: b", truncated: false });
  expect(linked.urls[1]).toBe("https://mail.google.com/mail/u/0/?view=att&th=1&attid=0&disp=comp&safe=1");
  expect(await rawPage(() => htmlResponse("<pre id=\"x\" class=\"y\">no</pre>")).run("0", "ab12", "msg-f:7", 100, 1_000)).toEqual({ kind: "no_raw", shape: { pre: 1, firstPre: "x.y" } });
  expect(await rawPage(() => htmlResponse("", 429)).run("0", "ab12", "msg-f:7", 100, 1_000)).toEqual({ kind: "http", status: 429 });
  expect(await rawPage(() => htmlResponse("")).run("0", "ab12", "thread-f:7", 100, 1_000)).toEqual({ kind: "extension_error" });
  expect(await rawPage(() => htmlResponse(""), "https://evil.example").run("0", "ab12", "msg-f:7", 100, 1_000)).toEqual({ kind: "extension_error" });
});

// One signed-in Gmail tab 5 whose raw page answers `page`; the fd read answers the conversation's messages.
function gmail(page: GmailRawPageResult, messages: Record<string, string[]> = {})
{
  const s = syncFake(call => ({ status: 200, text: null, messages: (messages[(JSON.parse(call.body) as [[[string]]])[0][0][0]] ?? []).map(id => ({ id, labels: ["^all"] })) }));
  const base = s.executeScript.getMockImplementation()!;
  s.executeScript.mockImplementation(injection => injection.func === gmailRawPage ? Promise.resolve([{ result: page as unknown as typeof tabInfo }]) : base(injection));
  const contains = vi.fn(() => Promise.resolve(false));
  Object.assign(chrome, { permissions: { contains } });
  const fetcher = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response(null, { status: 200 })));
  vi.stubGlobal("fetch", fetcher);
  return { ...s, contains, fetcher };
}

it.each([[{}, "\"threadId\" is required"], [{ threadId: "thread-f:1" }, "\"account\" or \"tabId\" is required"],
  [{ account: "a@example.com", threadId: "thread-f:1", url: "https://x.example" }, "Unknown key \"url\""]])("refuses %j before touching a tab", async (args, message) =>
{
  const s = gmail({ kind: "extension_error" });
  for (const tool of [gmailUnsubscribeInfo, gmailUnsubscribe])
    expect(await tool.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(s.executeScript).not.toHaveBeenCalled();
});

it("reads the unsubscribe information of the newest message, from the search memory or one conversation read", async () =>
{
  const s = gmail({ kind: "raw", text: raw(), truncated: false }, { "thread-f:1": ["msg-f:1", "msg-f:3"] });
  expect(await gmailUnsubscribeInfo.run({ account: "a@example.com", threadId: "thread-f:1" })).toMatchObject({ ok: true, value: { account: "a@example.com", tabId: 5,
    threadId: "thread-f:1", messageId: "msg-f:3", subject: "Velké slevy", oneClick: { offered: true, signed: true }, truncated: false } });
  expect(s.calls.map(call => call.endpoint)).toEqual(["fd"]);
  expect(s.executeScript).toHaveBeenLastCalledWith({ target: { tabId: 5, frameIds: [0] }, func: gmailRawPage, args: ["0", "ab12", "msg-f:3", 3_000_000, expect.any(Number)] });
  s.store.set("gmailMessages:a@example.com:thread-f:2", ["msg-f:2"]);
  expect(await gmailUnsubscribeInfo.run({ tabId: 5, threadId: "thread-f:2" })).toMatchObject({ ok: true, value: { messageId: "msg-f:2" } });
  expect(s.calls).toHaveLength(1);
  expect(await gmailUnsubscribeInfo.run({ account: "a@example.com", threadId: "thread-f:9" })).toMatchObject({ ok: false, code: "tool_args_invalid",
    message: expect.stringContaining("shows no conversation thread-f:9") as unknown });
});

it("names Gmail's limit on HTTP 429 and a page without a raw message", async () =>
{
  const s = gmail({ kind: "http", status: 429 });
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  expect(await gmailUnsubscribeInfo.run({ account: "a@example.com", threadId: "thread-f:1" })).toMatchObject({ ok: false, code: "extension_error",
    message: expect.stringContaining("the step \"read the original of msg-f:1 through tab 5\" failed (Gmail answered HTTP 429 to the \"Show original\" page: it limits this account's requests; stop and tell the user, do not retry)") as unknown });
  const empty = gmail({ kind: "no_raw", shape: { pre: 0, firstPre: "" } });
  empty.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  expect(await gmailUnsubscribeInfo.run({ account: "a@example.com", threadId: "thread-f:1" })).toMatchObject({
    message: expect.stringContaining("held no raw message (0 pre elements") as unknown });
});

it("sends the one-click POST without cookies or referrer to the target read from the message", async () =>
{
  const s = gmail({ kind: "raw", text: raw(), truncated: false });
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  s.fetcher.mockResolvedValue(Object.defineProperty(new Response(null, { status: 200 }), "type", { value: "opaque" }));
  expect(await gmailUnsubscribe.run({ account: "a@example.com", threadId: "thread-f:1" })).toEqual({ ok: true, value: { account: "a@example.com", tabId: 5,
    threadId: "thread-f:1", messageId: "msg-f:1", from: "Šop <shop@news.example.com>", subject: "Velké slevy", target: "https://news.example.com", signer: "news.example.com",
    status: null, accepted: null } });
  expect(s.contains).toHaveBeenCalledWith({ origins: ["https://news.example.com/*"] });
  expect(s.fetcher).toHaveBeenCalledWith("https://news.example.com/one-click?t=abc", expect.objectContaining({ method: "POST", body: "List-Unsubscribe=One-Click",
    headers: { "Content-Type": "application/x-www-form-urlencoded" }, credentials: "omit", referrerPolicy: "no-referrer", mode: "no-cors" }));
  s.contains.mockResolvedValue(true);
  s.fetcher.mockResolvedValue(new Response(null, { status: 404 }));
  expect(await gmailUnsubscribe.run({ account: "a@example.com", threadId: "thread-f:1" })).toMatchObject({ ok: true, value: { status: 404, accepted: false } });
  expect(s.fetcher).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ mode: "cors" }));
  s.fetcher.mockRejectedValue(new TypeError("Failed to fetch"));
  expect(await gmailUnsubscribe.run({ account: "a@example.com", threadId: "thread-f:1" })).toMatchObject({ ok: false, code: "extension_error",
    message: expect.stringContaining("https://news.example.com did not answer the one-click unsubscribe") as unknown });
});

it.each([[{ post: "" }, "offers no one-click unsubscribe: it has no https target"], [{ list: "" }, "it has no List-Unsubscribe header"],
  [{ results: "Authentication-Results: mx.google.com; dkim=fail" }, "not covered by a DKIM signature that Gmail verified"]])(
  "sends nothing for a message without a signed one-click offer (%j)", async (parts, message) =>
  {
  const s = gmail({ kind: "raw", text: raw(parts), truncated: false });
  s.store.set("gmailMessages:a@example.com:thread-f:1", ["msg-f:1"]);
  expect(await gmailUnsubscribe.run({ account: "a@example.com", threadId: "thread-f:1" })).toMatchObject({ ok: false, code: "tool_denied",
    message: expect.stringContaining(message) as unknown });
  expect(s.fetcher).not.toHaveBeenCalled();
});
