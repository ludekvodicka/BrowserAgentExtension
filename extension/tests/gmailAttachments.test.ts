import { afterEach, expect, it, vi } from "vitest";
import { maxFileBytes } from "../../shared/protocol.ts";
import { gmailAttachments } from "../src/tools/appdata/gmail/gmailAttachments.ts";
import type { GmailTabInfo } from "../src/tools/appdata/gmail/gmailTabPage.ts";
import type { GmailThreadPageResult } from "../src/tools/appdata/gmail/gmailThreadPage.ts";
import { pageDownloadPage } from "../src/tools/page/pageDownloadPage.ts";
import type { PageDownloadPageResult } from "../src/tools/page/pageDownloadPage.ts";

afterEach(() => vi.unstubAllGlobals());
const tabInfo: GmailTabInfo = { account: "a@example.com", ik: "ab12", user: "0", threadId: "thread-f:42" };
const message = (attachments: { id: string | null; name: string; size: string }[]) => ({ from: "x", date: "d", recipients: [], body: "", attachments });
const twoFiles: GmailThreadPageResult = { kind: "thread", subject: "Fixture", messages: [
  message([{ id: "1a17336a31a58f16:0.1", name: "card.jpg", size: "292K" }, { id: null, name: "inline", size: "" }]),
  message([{ id: "1a17772c61c9a95d:0.2", name: "a/b:c?.pdf", size: "3K" }]),
] };
const oneFile: GmailThreadPageResult = { kind: "thread", subject: "Fixture", messages: [message([{ id: "1a17336a31a58f16:0.1", name: "card.jpg", size: "292K" }])] };
const fetched: PageDownloadPageResult = { kind: "ok", finalUrl: "https://mail-attachment.googleusercontent.com/attachment/u/0/?x", status: 200,
  contentType: "image/jpeg; name=card.jpg", contentDisposition: "attachment; filename=\"card.jpg\"", bytes: 3, data: "AQID" };

// Tab 3 was viewed last; tab 5 shows another conversation, opened by an agent.
const otherInfo: GmailTabInfo = { account: "a@example.com", ik: "ab12", user: "0", threadId: "thread-f:77" };
const tabUrls = new Map([[3, "https://mail.google.com/mail/u/0/#inbox/a"], [5, "https://mail.google.com/mail/u/0/#search/x/b"], [6, "https://example.com/"]]);

type Injection = { world?: string; func: unknown; target: { tabId: number; frameIds?: number[] } };

// No chrome.downloads: a call to it fails the test.
function setup(thread: GmailThreadPageResult = twoFiles, download: PageDownloadPageResult = fetched)
{
  const query = vi.fn(() => Promise.resolve([{ id: 3, lastAccessed: 9 }, { id: 5, lastAccessed: 1 }]));
  const get = vi.fn((tabId: number) => Promise.resolve({ id: tabId, url: tabUrls.get(tabId), discarded: false }));
  const executeScript = vi.fn((injection: Injection) => Promise.resolve([{ result:
    injection.world === "MAIN" ? injection.target.tabId === 5 ? otherInfo : tabInfo : injection.func === pageDownloadPage ? download : thread }]));
  vi.stubGlobal("chrome", { tabs: { query, get }, scripting: { executeScript } });
  const fetches = () => executeScript.mock.calls.map(([injection]) => injection).filter(injection => injection.func === pageDownloadPage);
  return { query, get, executeScript, fetches };
}

it("is sensitive, so the bytes go only into --out", () =>
{
  expect(gmailAttachments.sensitive).toBe(true);
});

it.each([[{ ids: ["1a17336a31a58f16:0.1"] }], [{ id: "../x" }], [{ id: 5 }], [{ account: "a@example.com", folder: "x" }], [[]], [{ tabId: "5" }], [{ threadId: "thread-f:9" }]])(
  "refuses args %j before touching a tab", async args =>
  {
  const s = setup();
  expect(await gmailAttachments.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(s.query).not.toHaveBeenCalled();
});

it("fetches the named attachment inside the Gmail tab and returns its bytes, without the browser's downloads", async () =>
{
  const s = setup();
  expect(await gmailAttachments.run({ id: "1a17772c61c9a95d:0.2" })).toEqual({ ok: true, value: { account: "a@example.com", tabId: 3, threadId: "thread-f:42",
    subject: "Fixture", id: "1a17772c61c9a95d:0.2", name: "a/b:c?.pdf", mimeType: "image/jpeg", bytes: 3 }, file: { data: "AQID" } });
  const [injection] = s.fetches();
  expect(s.fetches()).toHaveLength(1);
  expect(injection).toMatchObject({ target: { tabId: 3, frameIds: [0] }, world: "ISOLATED", args: [
    "https://mail.google.com/mail/u/0/?ui=2&ik=ab12&view=att&th=1a17772c61c9a95d&attid=0.2&disp=safe&zw",
    "https://mail.google.com", ["https://mail.google.com", "https://mail-attachment.googleusercontent.com"], maxFileBytes, expect.any(Number)] });
});

it("takes the only attachment of the conversation without an id", async () =>
{
  const s = setup(oneFile);
  expect(await gmailAttachments.run(undefined)).toMatchObject({ ok: true, value: { id: "1a17336a31a58f16:0.1", name: "card.jpg" }, file: { data: "AQID" } });
  expect(s.fetches()).toHaveLength(1);
});

it("refuses a call without an id when the conversation has several attachments, naming their ids", async () =>
{
  const s = setup();
  const result = await gmailAttachments.run({});
  expect(result).toMatchObject({ ok: false, code: "tool_args_invalid" });
  expect(JSON.stringify(result)).toContain("1a17336a31a58f16:0.1");
  expect(JSON.stringify(result)).toContain("1a17772c61c9a95d:0.2");
  expect(s.fetches()).toHaveLength(0);
});

it("refuses an id the conversation does not have", async () =>
{
  const s = setup();
  expect(await gmailAttachments.run({ id: "1a17772c61c9a95d:0.9" })).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining("0.9") as unknown });
  expect(s.fetches()).toHaveLength(0);
});

it("fetches in the tab named by tabId although another tab was viewed later", async () =>
{
  const s = setup();
  expect(await gmailAttachments.run({ tabId: 5, id: "1a17336a31a58f16:0.1" })).toMatchObject({ ok: true, value: { tabId: 5, threadId: "thread-f:77", name: "card.jpg" } });
  expect(s.query).not.toHaveBeenCalled();
  expect(s.executeScript.mock.calls.every(([injection]) => injection.target.tabId === 5)).toBe(true);
});

it("refuses a named tab that is not Gmail, of another account, or without an open conversation, before any fetch", async () =>
{
  const s = setup();
  expect(await gmailAttachments.run({ tabId: 6 })).toMatchObject({ ok: false, code: "tab_missing" });
  expect(await gmailAttachments.run({ tabId: 5, account: "b@gmail.com" })).toMatchObject({ ok: false, code: "tool_args_invalid" });
  otherInfo.threadId = null;
  try
  {
    expect(await gmailAttachments.run({ tabId: 5 })).toMatchObject({ ok: false, code: "tab_not_ready" });
  }
  finally
  {
    otherInfo.threadId = "thread-f:77";
  }
  expect(s.fetches()).toHaveLength(0);
});

it("fetches an attachment of a conversation named by threadId without a tab that shows it", async () =>
{
  setup();
  tabInfo.threadId = null;
  try
  {
    expect(await gmailAttachments.run({ account: "a@example.com", threadId: "thread-f:99", id: "1a17336a31a58f16:0.1" })).toMatchObject({ ok: true,
      value: { tabId: 3, threadId: "thread-f:99", name: "card.jpg" } });
  }
  finally
  {
    tabInfo.threadId = "thread-f:42";
  }
});

it.each<[PageDownloadPageResult, string]>([
  [{ kind: "too_large", bytes: maxFileBytes + 1 }, "result_too_large"],
  [{ kind: "redirect_denied", finalOrigin: "https://accounts.google.com", finalUrl: "https://accounts.google.com/x" }, "extension_error"],
  [{ ...fetched, status: 404, contentType: "text/html" }, "extension_error"],
  [{ kind: "timeout" }, "extension_error"],
  [{ kind: "network_error" }, "extension_error"],
  [{ kind: "origin_mismatch", origin: "https://accounts.google.com" }, "tab_not_ready"],
])("returns no file when the fetch ends with %j", async (download, code) =>
{
  setup(twoFiles, download);
  const result = await gmailAttachments.run({ id: "1a17336a31a58f16:0.1" });
  expect(result).toMatchObject({ ok: false, code });
  expect(result).not.toHaveProperty("file");
});

it("contains a failing scripting call", async () =>
{
  const s = setup();
  s.executeScript.mockImplementation((injection: Injection) => injection.func === pageDownloadPage ? Promise.reject(new Error("invented-private-error"))
    : Promise.resolve([{ result: injection.world === "MAIN" ? tabInfo : twoFiles }]));
  const result = await gmailAttachments.run({ id: "1a17336a31a58f16:0.1" });
  expect(result).toMatchObject({ ok: false, code: "extension_error" });
  expect(JSON.stringify(result)).not.toContain("invented-private-error");
});
