import { afterEach, expect, it, vi } from "vitest";
import { outlookAttachment } from "../src/tools/appdata/outlook/outlookAttachment.ts";
import { maxAttachmentBytes, withReplyText } from "../src/tools/appdata/outlook/outlookCompose.ts";
import { outlookDraft } from "../src/tools/appdata/outlook/outlookDraft.ts";
import { outlookMail } from "../src/tools/appdata/outlook/outlookMail.ts";
import type { OutlookMailPageResult, OutlookRequest } from "../src/tools/appdata/outlook/outlookMailPage.ts";
import { outlookReply } from "../src/tools/appdata/outlook/outlookReply.ts";
import { tools } from "../src/tools/toolRegistry.ts";
import { outlookFake } from "./outlookFake.ts";

afterEach(() => vi.unstubAllGlobals());
const mail = { id: 7, url: "https://outlook.cloud.microsoft/mail/inbox", title: "Mail - Outlook", lastAccessed: 1 };
const file = { name: "offer.pdf", data: Buffer.from("%PDF fixture").toString("base64") };
const created = (body: Record<string, unknown> = {}): OutlookMailPageResult => ({ kind: "response", status: 201,
  body: { Id: "DRAFT=", WebLink: "https://outlook.office365.com/owa/?ItemID=DRAFT", Subject: "RE: fixture",
    ToRecipients: [{ EmailAddress: { Address: "ana@example.com" } }], CcRecipients: [], ...body } });
const response = (status: number, body: unknown = {}): OutlookMailPageResult => ({ kind: "response", status, body });

// Answers the requests in order.
const script = (...results: OutlookMailPageResult[]) => () => results.shift() ?? response(500);

it("keeps every Outlook tool in the Outlook group with the one shared hook, and only the attachment tool sensitive", () =>
{
  const outlook = tools.filter(tool => tool.id.startsWith("appdata.outlook."));
  expect(outlook.map(tool => tool.id)).toEqual(["appdata.outlook.mail", "appdata.outlook.draft", "appdata.outlook.reply", "appdata.outlook.attachment"]);
  expect(new Set(outlook.map(tool => tool.group))).toEqual(new Set(["outlook"]));
  expect(new Set(outlook.map(tool => tool.pageScripts))).toEqual(new Set([outlookMail.pageScripts]));
  expect(outlook.filter(tool => tool.sensitive).map(tool => tool.id)).toEqual(["appdata.outlook.attachment"]);
  expect(outlook.filter(tool => tool.acceptsFiles).map(tool => tool.id)).toEqual(["appdata.outlook.draft", "appdata.outlook.reply"]);
});

it.each([{ bcc: "ana@example.com" }, { to: ["not an address"] }, { subject: "two\nlines" }, { body: 5 }, { send: true }, { account: "x@example.com" }, { tabId: -1 }])(
  "draft refuses %j before touching a tab", async args =>
  {
  const fake = outlookFake([mail]);
  expect(await outlookDraft.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(fake.query).not.toHaveBeenCalled();
});

it("draft refuses a file over 3 MB before creating anything", async () =>
{
  const fake = outlookFake([mail]);
  const large = { name: "big.zip", data: Buffer.alloc(maxAttachmentBytes + 1).toString("base64") };
  expect(await outlookDraft.run({}, [file, large])).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining("big.zip") as unknown });
  expect(fake.query).not.toHaveBeenCalled();
});

it("draft creates one message in Drafts, attaches the files and sends nothing", async () =>
{
  const fake = outlookFake([mail], script(created({ Subject: "Offer" }), response(201)));
  const result = await outlookDraft.run({ to: ["ana@example.com"], cc: ["bo@example.com"], subject: "Offer", body: "Hello\nAna" }, [file]);
  expect(result).toEqual({ ok: true, value: { tabId: 7, id: "DRAFT=", webLink: "https://outlook.office365.com/owa/?ItemID=DRAFT", to: ["ana@example.com"],
    cc: ["bo@example.com"], bcc: [], subject: "Offer", bodyLength: 9, attached: ["offer.pdf"] } });
  expect(fake.requests).toEqual([
    { method: "POST", path: "/api/v2.0/me/messages", body: { Subject: "Offer", Body: { ContentType: "Text", Content: "Hello\nAna" },
      ToRecipients: [{ EmailAddress: { Address: "ana@example.com" } }], CcRecipients: [{ EmailAddress: { Address: "bo@example.com" } }], BccRecipients: [] } },
    { method: "POST", path: "/api/v2.0/me/messages/DRAFT%3D/attachments", body: { "@odata.type": "#Microsoft.OutlookServices.FileAttachment", Name: "offer.pdf", ContentBytes: file.data } }]);
});

it("draft passes Outlook's refusal code and warns against a retry once the draft exists", async () =>
{
  outlookFake([mail], script(response(400, { error: { code: "ErrorInvalidRecipients", message: "mail text" } })));
  const refused = await outlookDraft.run({ to: ["ana@example.com"] });
  expect(refused).toEqual({ ok: false, code: "tool_args_invalid", message: "Outlook refused to create the draft (HTTP 400 ErrorInvalidRecipients)." });
  outlookFake([mail], script(created(), response(413)));
  const half = await outlookDraft.run({}, [file]);
  expect(half).toMatchObject({ ok: false, code: "extension_error" });
  expect((half as { message: string }).message).toMatch(/created the draft \(id DRAFT=\) but could not attach offer\.pdf.*do not repeat the call/);
});

it("draft reports a stale session in the tab it tried", async () =>
{
  outlookFake([mail], () => ({ kind: "not_ready" }));
  expect(await outlookDraft.run({ subject: "x" })).toMatchObject({ ok: false, code: "tab_not_ready", message: expect.stringContaining("tab 7") as unknown });
});

it("puts the reply text above Outlook's quote, escaped", () =>
{
  expect(withReplyText("<html><body dir=\"ltr\"><div id=\"quote\">old</div></body></html>", "Hi <Ana> & co\n\nBye"))
    .toBe("<html><body dir=\"ltr\"><div>Hi &lt;Ana&gt; &amp; co</div><div><br></div><div>Bye</div><div><br></div><div id=\"quote\">old</div></body></html>");
  expect(withReplyText("<div>old</div>", "Hi")).toBe("<div>Hi</div><div><br></div><div>old</div>");
});

it("reply creates Outlook's reply draft to the given message, writes the text and attaches the files", async () =>
{
  const quote = "<html><body><div>quoted</div></body></html>";
  const fake = outlookFake([mail], script(created({ Body: { ContentType: "HTML", Content: quote } }), response(200), response(201)));
  const result = await outlookReply.run({ id: "AAMk=", body: "Thanks", replyAll: true }, [file]);
  expect(result).toEqual({ ok: true, value: { tabId: 7, id: "DRAFT=", inReplyTo: "AAMk=", replyAll: true, webLink: "https://outlook.office365.com/owa/?ItemID=DRAFT",
    subject: "RE: fixture", to: ["ana@example.com"], cc: [], bodyLength: 6, attached: ["offer.pdf"] } });
  expect(fake.requests.map(request => [request.method, request.path])).toEqual([["POST", "/api/v2.0/me/messages/AAMk%3D/createreplyall"],
    ["PATCH", "/api/v2.0/me/messages/DRAFT%3D"], ["POST", "/api/v2.0/me/messages/DRAFT%3D/attachments"]]);
  expect(fake.requests[0]).toMatchObject({ body: {}, html: true });
  expect(fake.requests[1].body).toEqual({ Body: { ContentType: "HTML", Content: "<html><body><div>Thanks</div><div><br></div><div>quoted</div></body></html>" } });
});

it("reply without a body leaves Outlook's draft as created", async () =>
{
  const fake = outlookFake([mail], script(created()));
  expect(await outlookReply.run({ id: "AAMk" })).toMatchObject({ ok: true, value: { replyAll: false, attached: [] } });
  expect(fake.requests.map(request => request.path)).toEqual(["/api/v2.0/me/messages/AAMk/createreply"]);
});

it("reply without an id answers the newest message of the conversation open in Outlook", async () =>
{
  const open = { ...mail, url: "https://outlook.cloud.microsoft/mail/inbox/id/AAQkAD%3D" };
  const other = { id: 8, url: "https://outlook.cloud.microsoft/mail/inbox", title: "Mail", lastAccessed: 0 };
  const fake = outlookFake([other, open], script(response(200, { value: [
    { Id: "OLD", ReceivedDateTime: "2026-11-01T08:00:00Z", ParentFolderId: "INBOX" },
    { Id: "NEW", ReceivedDateTime: "2026-11-02T08:00:00Z", ParentFolderId: "INBOX" },
    { Id: "MINE", ReceivedDateTime: "2026-11-03T08:00:00Z", ParentFolderId: "SENT" },
    { Id: "DRAFT", ReceivedDateTime: "2026-11-04T08:00:00Z", ParentFolderId: "DRAFTS", IsDraft: true }] }),
  response(200, { Id: "SENT" }), created()));
  expect(await outlookReply.run({})).toMatchObject({ ok: true, value: { tabId: 7, inReplyTo: "NEW" } });
  expect(fake.requests.map(request => request.path)).toEqual([expect.stringContaining("ConversationId") as unknown,
    "/api/v2.0/me/mailfolders/sentitems?$select=Id", "/api/v2.0/me/messages/NEW/createreply"]);
  outlookFake([open], script(response(200, { value: [{ Id: "MINE", ParentFolderId: "SENT" }] }), response(200, { Id: "SENT" })));
  expect(await outlookReply.run({})).toMatchObject({ ok: false, code: "tab_not_ready", message: expect.stringContaining("pass the message id") as unknown });
  outlookFake([mail]);
  expect(await outlookReply.run({})).toMatchObject({ ok: false, code: "tab_not_ready", message: expect.stringContaining("open message") as unknown });
});

it("reply warns against a retry when the text could not be written", async () =>
{
  outlookFake([mail], script(created(), response(500)));
  expect(await outlookReply.run({ id: "AAMk", body: "x" })).toMatchObject({ ok: false, code: "extension_error", message: expect.stringContaining("do not repeat the call") as unknown });
  outlookFake([mail], script(response(404, { error: { code: "ErrorItemNotFound" } })));
  expect(await outlookReply.run({ id: "AAMk" })).toEqual({ ok: false, code: "tool_args_invalid", message: "Outlook refused to create the reply draft (HTTP 404 ErrorItemNotFound)." });
});

it.each([{ id: "a/b" }, { replyAll: "yes" }, { body: 1 }, { from: "ana@example.com" }, { tabId: 1.5 }])("reply refuses %j before touching a tab", async args =>
{
  const fake = outlookFake([mail]);
  expect(await outlookReply.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(fake.query).not.toHaveBeenCalled();
});

const attachmentPath = "/api/v2.0/me/messages/M%3D/attachments/A%3D";
const meta = (body: Record<string, unknown>) => response(200, { "@odata.type": "#Microsoft.OutlookServices.FileAttachment", Name: "offer.pdf", ContentType: "application/pdf", Size: 12, ...body });

it("attachment returns the file bytes for --out and its metadata", async () =>
{
  const fake = outlookFake([mail], script(meta({}), meta({ ContentBytes: file.data })));
  expect(await outlookAttachment.run({ messageId: "M=", id: "A=" })).toEqual({ ok: true,
    value: { tabId: 7, messageId: "M=", id: "A=", name: "offer.pdf", contentType: "application/pdf", bytes: 12 }, file: { data: file.data } });
  expect(fake.requests).toEqual<OutlookRequest[]>([{ method: "GET", path: `${attachmentPath}?$select=Name,ContentType,Size` }, { method: "GET", path: attachmentPath }]);
});

it("attachment refuses an attached message and an oversized file before reading the content", async () =>
{
  const fake = outlookFake([mail], script(meta({ "@odata.type": "#Microsoft.OutlookServices.ItemAttachment" })));
  expect(await outlookAttachment.run({ messageId: "M=", id: "A=" })).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(fake.requests).toHaveLength(1);
  const large = outlookFake([mail], script(meta({ Size: 26 * 1024 * 1024 })));
  expect(await outlookAttachment.run({ messageId: "M=", id: "A=" })).toMatchObject({ ok: false, code: "result_too_large" });
  expect(large.requests).toHaveLength(1);
  outlookFake([mail], script(response(404, { error: { code: "ErrorItemNotFound" } })));
  expect(await outlookAttachment.run({ messageId: "M=", id: "A=" })).toMatchObject({ ok: false, code: "tool_args_invalid" });
  outlookFake([mail], script(meta({}), meta({ ContentBytes: "not base64!" })));
  expect(await outlookAttachment.run({ messageId: "M=", id: "A=" })).toMatchObject({ ok: false, code: "extension_error" });
});

it.each([{}, { messageId: "M" }, { messageId: "M", id: "a/b" }, { messageId: "M", id: "A", name: "x" }])("attachment refuses %j before touching a tab", async args =>
{
  const fake = outlookFake([mail]);
  expect(await outlookAttachment.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(fake.query).not.toHaveBeenCalled();
});
