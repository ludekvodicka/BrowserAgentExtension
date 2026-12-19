import { afterEach, expect, it, vi } from "vitest";
import { gmailReply } from "../src/tools/appdata/gmail/gmailReply.ts";
import type { GmailComposeResult } from "../src/tools/appdata/gmail/gmailComposePage.ts";
import type { GmailTabInfo } from "../src/tools/appdata/gmail/gmailTabPage.ts";

afterEach(() =>
{
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const tabInfo: GmailTabInfo = { account: "a@example.com", ik: "ab12", user: "0", threadId: "thread-f:42" };
const files = [{ name: "smlouva.pdf", data: "QUJD" }];
const request = (reply: string, body: string | null, from: string | null = null, replaceDraft = false, attach: unknown[] = []) =>
  ({ reply, body, typeBody: true, files: attach, from, replaceDraft });

// Tab 3 was viewed last; tab 5 shows another conversation, opened by an agent; tab 9 is the one the tool opens.
const otherInfo: GmailTabInfo = { account: "a@example.com", ik: "ab12", user: "0", threadId: "thread-f:77" };
const tabUrls = new Map([[3, "https://mail.google.com/mail/u/0/#inbox/a"], [5, "https://mail.google.com/mail/u/0/#search/x/b"], [6, "https://example.com/"]]);
const searched = "thread-f:1881129396247803696";

function setup(compose: GmailComposeResult = { kind: "filled", attached: [{ name: "smlouva.pdf", shown: true }], discarded: 0, bodyVerified: true },
  openedInfo: GmailTabInfo = { ...tabInfo, threadId: searched })
{
  const stored: Record<string, unknown> = {};
  const session = {
    set: vi.fn((values: Record<string, unknown>) => { Object.assign(stored, values); return Promise.resolve(); }),
    get: vi.fn((key: string) => Promise.resolve(key in stored ? { [key]: stored[key] } : {})),
    remove: vi.fn((key: string) => { delete stored[key]; return Promise.resolve(); }),
  };
  const query = vi.fn(() => Promise.resolve([{ id: 3, windowId: 1, index: 0, lastAccessed: 9 }, { id: 5, windowId: 1, index: 1, lastAccessed: 1 }]));
  const get = vi.fn((tabId: number) => Promise.resolve({ id: tabId, windowId: 1, index: tabId === 3 ? 0 : 1, url: tabUrls.get(tabId), discarded: false }));
  const create = vi.fn((_properties: chrome.tabs.CreateProperties) => Promise.resolve({ id: 9, windowId: 1 }));
  const remove = vi.fn(() => Promise.resolve());
  const pageInfo = (tabId: number) => tabId === 9 ? openedInfo : tabId === 5 ? otherInfo : tabInfo;
  const executeScript = vi.fn((injection: { world?: string; target: { tabId: number }; args?: unknown[] }) =>
    Promise.resolve([{ result: injection.world === "MAIN" ? pageInfo(injection.target.tabId) : compose }]));
  vi.stubGlobal("chrome", { tabs: { query, get, create, remove }, scripting: { executeScript }, storage: { session } });
  return { query, get, create, remove, executeScript, stored };
}

it.each([
  [{ body: 1 }, "\"body\" must be a string"],
  [{ replyAll: "yes" }, "\"replyAll\" must be a boolean"],
  [{ to: ["x@y.cz"] }, "Unknown key \"to\""],
  [{ account: "nope" }, "\"account\" must be a string: the signed-in Gmail address"],
  [{ from: "nope" }, "got a string that does not fit"],
  [{ from: "a@b.cz", replyAll: true }, "cannot go with \"replyAll\""],
  [{ replaceDraft: true }, "\"replaceDraft\" needs \"from\""],
  [{ from: "a@b.cz", replaceDraft: "yes" }, "\"replaceDraft\" must be a boolean"],
  [[], "--args must be a JSON object, not an array"],
  [{ tabId: null }, "\"tabId\" must be a number"],
  [{ threadId: searched }, "\"threadId\" needs \"account\" or \"tabId\""],
  [{ account: "a@example.com", threadId: "42" }, "\"threadId\" must be a string: a conversation id"],
])("refuses args %j before touching a tab and names the wrong key", async (args, message) =>
{
  const s = setup();
  expect(await gmailReply.run(args, [])).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(s.query).not.toHaveBeenCalled();
});

it("opens the reply in the open conversation's tab with the body and files", async () =>
{
  const s = setup();
  expect(await gmailReply.run({ body: "Dobrý den,\nposílám.", replyAll: true }, files)).toEqual({ ok: true, value: { account: "a@example.com", tabId: 3,
    threadId: "thread-f:42", replyAll: true, bodyLength: 19, bodyVerified: true, attached: [{ name: "smlouva.pdf", shown: true }] } });
  const compose = s.executeScript.mock.calls.map(([injection]) => injection).find(injection => injection.world !== "MAIN");
  expect(compose).toMatchObject({ target: { tabId: 3 }, args: [request("replyAll", "Dobrý den,\nposílám.", null, false, [{ ...files[0], type: "application/pdf" }])] });
  expect(s.create).not.toHaveBeenCalled();
});

it("replies in the tab named by tabId although another tab was viewed later", async () =>
{
  const s = setup();
  expect(await gmailReply.run({ tabId: 5, body: "x" }, files)).toMatchObject({ ok: true, value: { tabId: 5, threadId: "thread-f:77" } });
  expect(s.query).not.toHaveBeenCalled();
  expect(s.executeScript.mock.calls.at(-1)![0]).toMatchObject({ target: { tabId: 5 }, args: [request("reply", "x", null, false, files)] });
});

it("refuses a named tab that is not Gmail, of another account, or without an open conversation, before it opens a reply", async () =>
{
  const s = setup();
  expect(await gmailReply.run({ tabId: 6, body: "x" })).toMatchObject({ ok: false, code: "tab_missing" });
  expect(await gmailReply.run({ tabId: 5, account: "b@gmail.com", body: "x" })).toMatchObject({ ok: false, code: "tool_args_invalid" });
  otherInfo.threadId = null;
  try
  {
    expect(await gmailReply.run({ tabId: 5, body: "x" })).toMatchObject({ ok: false, code: "tab_not_ready" });
  }
  finally
  {
    otherInfo.threadId = "thread-f:77";
  }
  expect(s.executeScript.mock.calls.every(([injection]) => injection.world === "MAIN")).toBe(true);
});

it("defaults to a plain reply without body or files", async () =>
{
  const s = setup({ kind: "filled", attached: [], discarded: 0, bodyVerified: null });
  expect(await gmailReply.run(undefined)).toMatchObject({ ok: true, value: { replyAll: false, bodyLength: 0, bodyVerified: null, attached: [] } });
  expect(s.executeScript.mock.calls.at(-1)![0]).toMatchObject({ args: [request("reply", null)] });
});

it("replies to the message of the sender named by from", async () =>
{
  const s = setup({ kind: "filled", attached: [], discarded: 0, bodyVerified: true });
  const result = await gmailReply.run({ body: "x", from: "jana@example.com" });
  expect(result).toMatchObject({ ok: true, value: { from: "jana@example.com", replyAll: false } });
  expect(result).not.toHaveProperty("value.discarded");
  expect(s.executeScript.mock.calls.at(-1)![0]).toMatchObject({ args: [request("reply", "x", "jana@example.com")] });
});

it("reports how many drafts to the sender it discarded first", async () =>
{
  const s = setup({ kind: "filled", attached: [], discarded: 1, bodyVerified: true });
  expect(await gmailReply.run({ body: "x", from: "jana@example.com", replaceDraft: true })).toMatchObject({ ok: true, value: { from: "jana@example.com", discarded: 1 } });
  expect(s.executeScript.mock.calls.at(-1)![0]).toMatchObject({ args: [request("reply", "x", "jana@example.com", true)] });
});

it("reports a body that the compose window did not show", async () =>
{
  setup({ kind: "filled", attached: [], discarded: 0, bodyVerified: false });
  expect(await gmailReply.run({ body: "x" })).toMatchObject({ ok: true, value: { bodyVerified: false } });
});

it.each([
  [{ kind: "no_reply_link" }, "tab_not_ready"],
  [{ kind: "no_message" }, "tab_not_ready"],
  [{ kind: "no_message_reply" }, "extension_error"],
  [{ kind: "other_recipient", discarded: true }, "extension_error"],
  [{ kind: "other_recipient", discarded: false }, "extension_error"],
  [{ kind: "no_discard" }, "extension_error"],
  [{ kind: "no_compose" }, "extension_error"],
  [{ kind: "no_attach_button", bodyVerified: true }, "extension_error"],
  [{ kind: "no_file_input", bodyVerified: true }, "extension_error"],
] as const)("maps the page outcome %j to %s and names the tab", async (compose, code) =>
{
  setup(compose);
  expect(await gmailReply.run({ body: "x" }, files)).toMatchObject({ ok: false, code, message: expect.stringContaining("tab 3") as unknown });
});

it("says whether it discarded the reply whose recipients do not show the sender", async () =>
{
  setup({ kind: "other_recipient", discarded: true });
  expect(await gmailReply.run({ from: "jana@example.com" })).toMatchObject({ message: expect.stringContaining("the tool discarded that empty reply") as unknown });
  setup({ kind: "other_recipient", discarded: false });
  expect(await gmailReply.run({ from: "jana@example.com" })).toMatchObject({ message: expect.stringContaining("ask the user to discard the empty reply") as unknown });
});

it("needs an open conversation", async () =>
{
  const s = setup();
  s.executeScript.mockImplementation(() => Promise.resolve([{ result: { ...tabInfo, threadId: null } }]));
  expect(await gmailReply.run({ body: "x" })).toMatchObject({ ok: false, code: "tab_not_ready" });
});

it("names the step that failed instead of a generic Gmail error", async () =>
{
  const s = setup();
  s.executeScript.mockImplementation(injection => injection.world === "MAIN" ? Promise.resolve([{ result: tabInfo }]) : Promise.reject(new Error("Frame with ID 0 was removed.")));
  const result = await gmailReply.run({ body: "x" });
  expect(result).toEqual({ ok: false, code: "extension_error",
    message: expect.stringMatching(/^Could not prepare the Gmail reply: the step "open the reply in tab 3" failed \(the browser refused the call\)/) as unknown });
  expect(JSON.stringify(result)).not.toContain("Frame with ID");
  s.executeScript.mockImplementation(injection => Promise.resolve(injection.world === "MAIN" ? [{ result: tabInfo }] : []));
  expect(await gmailReply.run({ body: "x" })).toMatchObject({ message: expect.stringContaining("returned no result") as unknown });
});

it("opens conversation threadId in a new tab of the agent beside the account's tab and replies there", async () =>
{
  const s = setup();
  expect(await gmailReply.run({ account: "a@example.com", threadId: searched, body: "x", from: "jana@example.com" })).toEqual({ ok: true, value: {
    account: "a@example.com", tabId: 9, threadId: searched, openedTab: true, replyAll: false, from: "jana@example.com", bodyLength: 1, bodyVerified: true,
    attached: [{ name: "smlouva.pdf", shown: true }] } });
  expect(s.create).toHaveBeenCalledExactlyOnceWith({ windowId: 1, index: 1, active: true, url: `https://mail.google.com/mail/u/0/#all/${(1881129396247803696n).toString(16)}` });
  expect(s.stored).toEqual({ "agentTab:9": true });
  expect(s.executeScript.mock.calls.at(-1)![0]).toMatchObject({ target: { tabId: 9 }, args: [request("reply", "x", "jana@example.com")] });
});

it("closes its tab again when that tab does not show the conversation", async () =>
{
  vi.useFakeTimers();
  const s = setup(undefined, { ...tabInfo, threadId: null });
  const result = gmailReply.run({ account: "a@example.com", threadId: searched, body: "x" });
  await vi.advanceTimersByTimeAsync(16_000);
  expect(await result).toMatchObject({ ok: false, code: "tab_not_ready", message: expect.stringContaining("that tab is closed again") as unknown });
  expect(s.remove).toHaveBeenCalledExactlyOnceWith(9);
  expect(s.stored).toEqual({});
  expect(s.executeScript.mock.calls.every(([injection]) => injection.world === "MAIN")).toBe(true);
});

it("closes its tab after a refusal that leaves nothing typed, and keeps it when the reply holds text", async () =>
{
  const s = setup({ kind: "other_recipient", discarded: true });
  expect(await gmailReply.run({ account: "a@example.com", threadId: searched, from: "jana@example.com" })).toMatchObject({ ok: false, code: "extension_error" });
  expect(s.remove).toHaveBeenCalledExactlyOnceWith(9);
  const t = setup({ kind: "no_attach_button", bodyVerified: true });
  expect(await gmailReply.run({ account: "a@example.com", threadId: searched, body: "x" }, files)).toMatchObject({ ok: false, message: expect.stringContaining("tab 9") as unknown });
  expect(t.remove).not.toHaveBeenCalled();
  expect(t.stored).toEqual({ "agentTab:9": true });
});

it("refuses a thread-a id, which has no Gmail link, before it opens a tab", async () =>
{
  const s = setup();
  expect(await gmailReply.run({ account: "a@example.com", threadId: "thread-a:r-123" })).toMatchObject({ ok: false, code: "tool_args_invalid",
    message: expect.stringContaining("no Gmail link") as unknown });
  expect(s.create).not.toHaveBeenCalled();
});
