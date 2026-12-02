import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInThisContext } from "node:vm";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { outlookMail, outlookMailArgsMessage, outlookMailPath } from "../src/tools/appdata/outlook/outlookMail.ts";
import { outlookMailPage } from "../src/tools/appdata/outlook/outlookMailPage.ts";
import type { OutlookMailPageResult, OutlookRequest } from "../src/tools/appdata/outlook/outlookMailPage.ts";
import { conversationPath, messagePath, openMessageId } from "../src/tools/appdata/outlook/outlookTabs.ts";
import { outlookFake } from "./outlookFake.ts";

afterEach(() => vi.unstubAllGlobals());
const list = { method: "messages.list", params: { folder: "inbox", since: "2026-10-28T08:00:00Z", top: 10, unreadOnly: true } };
const listPath = outlookMailPath(list.method, list.params)!;
const mail = { id: 7, url: "https://outlook.cloud.microsoft/mail/inbox", title: "Mail - Outlook", lastAccessed: 1 };
const calendar = { id: 3, url: "https://outlook.cloud.microsoft/calendar/view/week", title: "Calendar - Outlook", lastAccessed: 9 };

it("builds only read paths with an encoded id, a filter and the selected fields", () =>
{
  expect(outlookMailPath("folders.list", {})).toMatch(/^\/api\/v2\.0\/me\/mailfolders\?\$top=100&\$select=/);
  expect(outlookMailPath("folders.list", { parent: "AAMk=" })).toMatch(/^\/api\/v2\.0\/me\/mailfolders\/AAMk%3D\/childfolders\?/);
  expect(listPath).toMatch(/^\/api\/v2\.0\/me\/mailfolders\/inbox\/messages\?\$top=10&\$orderby=/);
  expect(decodeURIComponent(listPath)).toContain("$filter=ReceivedDateTime ge 2026-10-28T08:00:00.000Z and IsRead eq false");
  expect(outlookMailPath("messages.get", { id: "AAMk-_1=" })).toMatch(/^\/api\/v2\.0\/me\/messages\/AAMk-_1%3D\?\$select=.*Body/);
  expect(outlookMailPath("attachments.list", { id: "AAMk=" })).toBe("/api/v2.0/me/messages/AAMk%3D/attachments?$select=Id%2CName%2CContentType%2CSize%2CIsInline");
});

it.each([["messages.send", {}], ["messages.list", {}], ["messages.list", { folder: "inbox/../x" }], ["messages.list", { folder: "inbox", top: 101 }],
  ["messages.list", { folder: "inbox", top: 1.5 }], ["messages.list", { folder: "inbox", since: "not a date" }], ["messages.list", { folder: "inbox", since: 5 }],
  ["messages.list", { folder: "inbox", unreadOnly: "yes" }], ["messages.get", { id: "a/b" }], ["messages.get", {}], ["folders.list", { parent: "../" }],
  ["attachments.list", {}], ["messages.open", { id: "AAMk" }], [undefined, {}]])(
  "refuses %s %j before touching a tab", async (method, params) =>
  {
  const fake = outlookFake([mail]);
  expect(await outlookMail.run({ method, params })).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(fake.query).not.toHaveBeenCalled();
});

it("shows the argument shape with params and names keys that belong inside params", async () =>
{
  outlookFake([mail]);
  const refused = await outlookMail.run({ method: "messages.list", folder: "inbox", top: 20 });
  expect(refused).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringMatching(/^Put folder, top inside "params"\. Use --args like \{"method":"messages\.list","params":\{"folder":"inbox","top":20\}\}/) as unknown });
  expect(outlookMailArgsMessage({})).toContain("messages.open (no params");
  expect(await outlookMail.run({ method: "messages.list", params: { folder: "inbox" }, tabId: "7" })).toMatchObject({ code: "tool_args_invalid" });
});

it("prefers a mail tab over a more recent calendar tab and returns the tab it read", async () =>
{
  const fake = outlookFake([calendar, mail], () => ({ kind: "response", status: 200, body: { value: [{ Subject: "fixture" }] } }));
  expect(await outlookMail.run(list)).toEqual({ ok: true, value: { tabId: 7, status: 200, body: { value: [{ Subject: "fixture" }] } } });
  expect(fake.query).toHaveBeenCalledExactlyOnceWith({ url: ["https://outlook.cloud.microsoft/*"], discarded: false });
  expect(fake.executeScript).toHaveBeenCalledExactlyOnceWith({ target: { tabId: 7 }, world: "MAIN", func: outlookMailPage, args: [{ method: "GET", path: listPath }] });
});

it("tries every Outlook tab for a fresh session and installs the hook where it is missing", async () =>
{
  const fake = outlookFake([mail, calendar], tabId => tabId === 7 ? { kind: "hook_missing" } : { kind: "response", status: 200, body: { value: [] } });
  expect(await outlookMail.run(list)).toEqual({ ok: true, value: { tabId: 3, status: 200, body: { value: [] } } });
  expect(fake.executeScript).toHaveBeenCalledWith({ target: { tabId: 7 }, world: "MAIN", files: ["hooks/outlookHook.js"] });
});

it("names the tried tabs when none has a fresh session", async () =>
{
  outlookFake([calendar, mail], () => ({ kind: "not_ready" }));
  const refused = await outlookMail.run(list);
  expect(refused).toMatchObject({ ok: false, code: "tab_not_ready" });
  expect((refused as { message: string }).message).toContain("tab 7 (\"Mail - Outlook\"), tab 3 (\"Calendar - Outlook\")");
  expect((refused as { message: string }).message).toContain("Open any message in Outlook tab 7");
});

it("reads only the tab tabId names and refuses a tab that is not Outlook", async () =>
{
  const fake = outlookFake([mail, calendar]);
  expect(await outlookMail.run({ ...list, tabId: 3 })).toMatchObject({ ok: true, value: { tabId: 3 } });
  expect(fake.executeScript).toHaveBeenCalledTimes(1);
  expect(await outlookMail.run({ ...list, tabId: 99 })).toMatchObject({ ok: false, code: "tab_missing", message: expect.stringContaining("Tab 99") as unknown });
});

it("asks for an open Outlook tab without opening one", async () =>
{
  const fake = outlookFake([]);
  expect(await outlookMail.run(list)).toMatchObject({ ok: false, code: "tab_missing", message: expect.stringContaining("outlook.cloud.microsoft") as unknown });
  expect(fake.executeScript).not.toHaveBeenCalled();
});

it("finds the open message id in Outlook's address in REST form", () =>
{
  expect(openMessageId("https://outlook.cloud.microsoft/mail/inbox/id/AAMkAD%2Fx%2By%3D")).toEqual({ id: "AAMkAD-x_y=", conversation: false });
  expect(openMessageId("https://outlook.cloud.microsoft/mail/0/id/AAQkAD%3D")).toEqual({ id: "AAQkAD=", conversation: true });
  expect(openMessageId("https://outlook.cloud.microsoft/mail/deeplink/read/AQMkAB")).toEqual({ id: "AQMkAB", conversation: false });
  expect(openMessageId("https://outlook.cloud.microsoft/owa/?ItemID=AAMk%2Fz&exvsurl=1")).toEqual({ id: "AAMk-z", conversation: false });
  expect(openMessageId("https://outlook.cloud.microsoft/mail/inbox")).toBeNull();
  expect(openMessageId("https://evil.example/mail/inbox/id/AAMk")).toBeNull();
  expect(openMessageId("https://outlook.cloud.microsoft/mail/inbox/id/%E0%A4%A")).toBeNull();
});

it("messages.open reads the open message, or the open conversation newest first", async () =>
{
  const open = { ...mail, url: "https://outlook.cloud.microsoft/mail/inbox/id/AAMkAD%3D" };
  const fake = outlookFake([open], () => ({ kind: "response", status: 200, body: { Id: "AAMkAD=", Subject: "fixture" } }));
  expect(await outlookMail.run({ method: "messages.open" })).toEqual({ ok: true, value: { tabId: 7, status: 200, body: { value: [{ Id: "AAMkAD=", Subject: "fixture" }] } } });
  expect(fake.requests).toEqual([{ method: "GET", path: messagePath("AAMkAD=") }]);
  const thread = { ...mail, url: "https://outlook.cloud.microsoft/mail/inbox/id/AAQkAD%3D" };
  const conversation = outlookFake([calendar, thread], () => ({ kind: "response", status: 200,
    body: { value: [{ Id: "a", ReceivedDateTime: "2026-11-01T08:00:00Z" }, { Id: "b", ReceivedDateTime: "2026-11-03T08:00:00Z" },
      { Id: "draft", ReceivedDateTime: "2026-11-04T08:00:00Z", IsDraft: true }] } }));
  expect(await outlookMail.run({ method: "messages.open", params: {} })).toMatchObject({ ok: true, value: { tabId: 7, body: { value: [{ Id: "b" }, { Id: "a" }] } } });
  expect(conversation.requests).toEqual([{ method: "GET", path: conversationPath("AAQkAD=") }]);
  expect(decodeURIComponent(conversationPath("AAQkAD="))).toContain("$filter=ConversationId eq 'AAQkAD='");
  expect(conversationPath("x")).not.toContain("orderby");
});

it("messages.open asks to open a message when no tab shows one", async () =>
{
  const fake = outlookFake([mail, calendar]);
  expect(await outlookMail.run({ method: "messages.open" })).toMatchObject({ ok: false, code: "tab_not_ready", message: expect.stringContaining("No Outlook tab shows an open message") as unknown });
  expect(await outlookMail.run({ method: "messages.open", tabId: 3 })).toMatchObject({ ok: false, code: "tab_not_ready", message: expect.stringContaining("tab 3") as unknown });
  expect(fake.executeScript).not.toHaveBeenCalled();
});

it("contains injection failures and unknown page results", async () =>
{
  const fake = outlookFake([mail], () => ({ kind: "extension_error" }));
  expect(await outlookMail.run(list)).toMatchObject({ ok: false, code: "extension_error" });
  fake.executeScript.mockRejectedValueOnce(new Error("invented-private-error"));
  expect(JSON.stringify(await outlookMail.run(list))).not.toContain("invented-private-error");
  fake.executeScript.mockResolvedValueOnce([{ result: { kind: "unexpected" } as unknown as OutlookMailPageResult }]);
  expect(await outlookMail.run(list)).toMatchObject({ ok: false, code: "extension_error" });
});

const authorization = "Bearer invented.outlook-token.signature";
function page(hook: unknown, response: { status: number; text: string } = { status: 200, text: "{\"value\":[]}" }, origin = "https://outlook.cloud.microsoft")
{
  const fetcher = vi.fn(() => Promise.resolve({ status: response.status, text: () => Promise.resolve(response.text) }));
  const scope = hook === undefined ? {} : { [Symbol.for("browserAgent.outlook")]: hook };
  const run = (runInThisContext(`((window, fetch, location) => (${outlookMailPage.toString()}))`) as
    (...args: unknown[]) => typeof outlookMailPage)(scope, fetcher, { origin });
  return { fetcher, run };
}
const get: OutlookRequest = { method: "GET", path: "/api/v2.0/me/messages/AAMk?$select=Id" };

it("serialized page function sends one GET with the captured authorization and returns no credential", async () =>
{
  const p = page({ authorization: () => authorization });
  const result = await p.run(get);
  expect(result).toEqual({ kind: "response", status: 200, body: { value: [] } });
  expect(p.fetcher).toHaveBeenCalledExactlyOnceWith(get.path, { method: "GET", redirect: "error",
    headers: { Authorization: authorization, Prefer: "outlook.body-content-type=\"text\"" } });
  expect(JSON.stringify(result)).not.toContain("invented");
});

it("serialized page function sends a draft write as JSON and asks for HTML when told", async () =>
{
  const p = page({ authorization: () => authorization }, { status: 201, text: "{\"Id\":\"d\"}" });
  const request: OutlookRequest = { method: "POST", path: "/api/v2.0/me/messages/AAMk%3D/createreplyall", body: {}, html: true };
  expect(await p.run(request)).toEqual({ kind: "response", status: 201, body: { Id: "d" } });
  expect(p.fetcher).toHaveBeenCalledExactlyOnceWith(request.path, { method: "POST", redirect: "error", body: "{}",
    headers: { Authorization: authorization, Prefer: "outlook.body-content-type=\"html\"", "Content-Type": "application/json" } });
  for (const allowed of [{ method: "POST", path: "/api/v2.0/me/messages", body: {} }, { method: "POST", path: "/api/v2.0/me/messages/A-_1/createreply", body: {} },
    { method: "POST", path: "/api/v2.0/me/messages/A%2B/attachments", body: {} }, { method: "PATCH", path: "/api/v2.0/me/messages/A%3D", body: {} }] as OutlookRequest[])
    expect(await page({ authorization: () => authorization }).run(allowed)).toMatchObject({ kind: "response" });
});

it.each([
  { method: "POST", path: "/api/v2.0/me/messages/AAMk/send", body: {} },
  { method: "POST", path: "/api/v2.0/me/messages/AAMk/reply", body: {} },
  { method: "POST", path: "/api/v2.0/me/messages/AAMk/replyall", body: {} },
  { method: "POST", path: "/api/v2.0/me/messages/AAMk/forward", body: {} },
  { method: "POST", path: "/api/v2.0/me/sendmail", body: {} },
  { method: "POST", path: "/api/v2.0/me/messages/AAMk%2Fsend/createreply", body: {} },
  { method: "POST", path: "/api/v2.0/me/messages/AAMk/move", body: {} },
  { method: "PATCH", path: "/api/v2.0/me/messages/AAMk/attachments", body: {} },
  { method: "PATCH", path: "/api/v2.0/me/mailfolders/inbox", body: {} },
  { method: "DELETE", path: "/api/v2.0/me/messages/AAMk" },
  { method: "GET", path: "/api/v2.0/me/messages/AAMk", body: {} },
  { method: "POST", path: "/api/v2.0/me/messages" },
  { method: "GET", path: "/api/v2.0/me/sendmail" },
])("serialized page function refuses %j", async request =>
{
  const p = page({ authorization: () => authorization });
  expect(await p.run(request as OutlookRequest)).toEqual({ kind: "extension_error" });
  expect(p.fetcher).not.toHaveBeenCalled();
});

it("serialized page function refuses foreign origins, a missing hook or token, an expired token and an echo", async () =>
{
  expect(await page({ authorization: () => authorization }, undefined, "https://evil.example").run(get)).toEqual({ kind: "extension_error" });
  expect(await page(undefined).run(get)).toEqual({ kind: "hook_missing" });
  expect(await page({ authorization: () => null }).run(get)).toEqual({ kind: "not_ready" });
  expect(await page({ authorization: () => authorization }, { status: 401, text: "" }).run(get)).toEqual({ kind: "not_ready" });
  expect(await page({ authorization: () => authorization }, { status: 200, text: `{"x":"${authorization.slice(7)}"}` }).run(get)).toEqual({ kind: "extension_error" });
});

function jwt(aud: string)
{
  return `Bearer h.${Buffer.from(JSON.stringify({ aud })).toString("base64url")}.s`;
}

it("hook remembers only the Outlook API authorization from fetch and XHR and keeps page calls working", async () =>
{
  const dom = new JSDOM("", { runScripts: "outside-only", url: "https://outlook.cloud.microsoft/mail/" });
  const pageFetch = vi.fn(() => Promise.resolve("page-response"));
  Object.assign(dom.window, { fetch: pageFetch, Headers });
  const code = stripTypeScriptTypes(readFileSync(new URL("../src/tools/appdata/outlook/outlookHook.ts", import.meta.url), "utf8"));
  dom.window.eval(code);
  dom.window.eval(code);
  const hook = (dom.window as unknown as Record<symbol, { authorization(): string | null }>)[Symbol.for("browserAgent.outlook")];
  expect(hook.authorization()).toBeNull();
  expect(await dom.window.fetch("/x", { headers: { Authorization: jwt("https://graph.microsoft.com") } })).toBe("page-response");
  expect(hook.authorization()).toBeNull();
  await dom.window.fetch("/x", { headers: { Authorization: jwt("https://outlook.office.com") } });
  expect(hook.authorization()).toBe(jwt("https://outlook.office.com"));
  expect(pageFetch).toHaveBeenCalledTimes(2);
  const xhr = new dom.window.XMLHttpRequest();
  xhr.open("GET", "/y");
  xhr.setRequestHeader("authorization", jwt("https://outlook.office.com") + "x");
  expect(hook.authorization()).toBe(jwt("https://outlook.office.com") + "x");
  dom.window.close();
});
