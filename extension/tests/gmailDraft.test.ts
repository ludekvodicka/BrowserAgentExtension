import { afterEach, expect, it, vi } from "vitest";
import { gmailDraft } from "../src/tools/appdata/gmail/gmailDraft.ts";
import type { GmailComposeResult } from "../src/tools/appdata/gmail/gmailComposePage.ts";
import type { GmailDiscardResult } from "../src/tools/appdata/gmail/gmailDiscardPage.ts";
import type { GmailTabInfo } from "../src/tools/appdata/gmail/gmailTabPage.ts";

afterEach(() =>
{
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const info = (account: string, user: string): GmailTabInfo => ({ account, ik: "ab12", user, threadId: null });

// Tabs 3 and 4 are the user's Gmail tabs; the tool opens compose tab 20. Tab 12 holds an earlier draft of the tool.
function setup(compose: GmailComposeResult = { kind: "filled", attached: [], discarded: 0, bodyVerified: true }, discard: GmailDiscardResult = { kind: "discarded" })
{
  const open = new Set([3, 4, 12]);
  const stored: Record<string, unknown> = { "agentTab:12": "gmailDraft", "agentTab:13": true };
  const session = {
    set: vi.fn((values: Record<string, unknown>) => { Object.assign(stored, values); return Promise.resolve(); }),
    get: vi.fn((key: string) => Promise.resolve(key in stored ? { [key]: stored[key] } : {})),
    remove: vi.fn((key: string) => { delete stored[key]; return Promise.resolve(); }),
  };
  const query = vi.fn(() => Promise.resolve([{ id: 3, windowId: 7, index: 2, lastAccessed: 5 }, { id: 4, windowId: 8, index: 0, lastAccessed: 9 }]));
  const executeScript = vi.fn(({ target, world, func }: { target: { tabId: number }; world?: string; func: { name: string } }) => Promise.resolve([{
    result: world === "MAIN" ? target.tabId === 3 ? info("a@example.com", "0") : info("b@gmail.com", "1") : func.name === "gmailDiscardPage" ? discard : compose }]));
  const create = vi.fn((_properties: chrome.tabs.CreateProperties) => { open.add(20); return Promise.resolve({ id: 20 }); });
  const update = vi.fn((tabId: number, _properties: chrome.tabs.UpdateProperties) => open.has(tabId) ? Promise.resolve({ id: tabId }) : Promise.reject(new Error("No tab")));
  const urls = new Map([[12, "https://mail.google.com/mail/u/0/?view=cm&fs=1&to=x%40y.cz"]]);
  const get = vi.fn((tabId: number) => open.has(tabId) ? Promise.resolve({ id: tabId, status: "complete", url: urls.get(tabId) }) : Promise.reject(new Error(`No tab with id: ${tabId}.`)));
  const remove = vi.fn((tabId: number) => { open.delete(tabId); return Promise.resolve(); });
  vi.stubGlobal("chrome", { tabs: { query, create, update, get, remove }, scripting: { executeScript }, storage: { session } });
  return { query, create, update, get, remove, executeScript, stored, open, urls };
}

it.each([
  [{ to: "x@y.cz" }, "\"to\" must be an array: a list of up to 50 bare addresses"],
  [{ to: ["x@y.cz, z@y.cz"] }, "got an array that does not fit"],
  [{ bcc: ["Name <x@y.cz>"] }, "\"bcc\" must be an array"],
  [{ subject: "a\nb" }, "\"subject\" must be a string: one line"],
  [{ body: 3 }, "\"body\" must be a string"],
  [{ send: true }, "Unknown key \"send\""],
  [[], "--args must be a JSON object"],
  [{ replaceDraft: "12" }, "\"replaceDraft\" must be a number"],
  [{ discardDraft: 12, body: "x" }, "\"discardDraft\" goes alone"],
])("refuses args %j before touching a tab and names the wrong key", async (args, message) =>
{
  const s = setup();
  expect(await gmailDraft.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(s.query).not.toHaveBeenCalled();
  expect(s.executeScript).not.toHaveBeenCalled();
});

it("opens a filled compose page of the named account next to its Gmail tab, records it as the agent's draft tab and reads the body back", async () =>
{
  const s = setup();
  const args = { account: "A@example.com", to: ["x@y.cz", "z@y.cz"], bcc: ["h@y.cz"], subject: "Příloha + termín", body: "Dobrý den,\nposílám 50% & víc." };
  expect(await gmailDraft.run(args)).toEqual({ ok: true, value: { account: "a@example.com", tabId: 20, to: ["x@y.cz", "z@y.cz"], cc: [], bcc: ["h@y.cz"],
    subject: "Příloha + termín", bodyLength: 29, bodyVerified: true, attached: [] } });
  const { url, windowId, index, active } = s.create.mock.calls[0][0];
  expect({ windowId, index, active }).toEqual({ windowId: 7, index: 3, active: true });
  expect(url).toMatch(/^https:\/\/mail\.google\.com\/mail\/u\/0\/\?view=cm&fs=1&/);
  expect(url).not.toContain("+");
  const query = new URL(url!).searchParams;
  expect(Object.fromEntries(query)).toEqual({ view: "cm", fs: "1", to: "x@y.cz,z@y.cz", bcc: "h@y.cz", su: args.subject, body: args.body });
  expect(s.stored["agentTab:20"]).toBe("gmailDraft");
  expect(s.executeScript.mock.calls.at(-1)![0]).toMatchObject({ target: { tabId: 20 },
    args: [{ reply: null, body: args.body, typeBody: false, files: [], from: null, replaceDraft: false }] });
});

it("without an account takes the Gmail tab viewed last, and without a body reads nothing back", async () =>
{
  const s = setup();
  expect(await gmailDraft.run({ to: ["x@y.cz"] })).toMatchObject({ ok: true, value: { account: "b@gmail.com", tabId: 20, bodyVerified: null } });
  expect(s.create.mock.calls[0][0]).toMatchObject({ windowId: 8, index: 1, url: expect.stringContaining("/mail/u/1/") as unknown });
  expect(s.executeScript.mock.calls.every(([injection]) => injection.world === "MAIN")).toBe(true);
});

it("reports a body it could not read back", async () =>
{
  setup({ kind: "filled", attached: [], discarded: 0, bodyVerified: false });
  expect(await gmailDraft.run({ body: "x" })).toMatchObject({ ok: true, value: { bodyVerified: false } });
  setup({ kind: "no_compose" });
  expect(await gmailDraft.run({ body: "x" })).toMatchObject({ ok: true, value: { bodyVerified: false } });
});

it("reports bodyVerified false when the compose tab does not load", async () =>
{
  vi.useFakeTimers();
  const s = setup();
  s.get.mockImplementation(tabId => Promise.resolve({ id: tabId, status: "loading", url: undefined }));
  const result = gmailDraft.run({ body: "x" });
  await vi.advanceTimersByTimeAsync(9_000);
  expect(await result).toMatchObject({ ok: true, value: { tabId: 20, bodyVerified: false } });
});

it("refuses a draft longer than the compose link allows and an account without a tab", async () =>
{
  const s = setup();
  expect(await gmailDraft.run({ body: "č".repeat(2000) })).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining("shorten") as unknown });
  expect(await gmailDraft.run({ account: "c@y.cz" })).toMatchObject({ ok: false, code: "tab_missing", message: expect.stringContaining("a@example.com, b@gmail.com") as unknown });
  expect(s.create).not.toHaveBeenCalled();
});

it("replaces its own earlier draft: discards it, then opens the new draft in that tab", async () =>
{
  const s = setup();
  expect(await gmailDraft.run({ replaceDraft: 12, to: ["x@y.cz"], body: "Nový text" })).toMatchObject({ ok: true, value: { tabId: 12, replaced: 12, bodyVerified: true } });
  const calls = s.executeScript.mock.calls.map(([injection]) => injection).filter(injection => injection.world !== "MAIN");
  expect(calls.map(injection => [injection.func.name, injection.target.tabId])).toEqual([["gmailDiscardPage", 12], ["gmailComposePage", 12]]);
  expect(s.update).toHaveBeenCalledExactlyOnceWith(12, { url: expect.stringContaining("view=cm") as unknown, active: true });
  expect(s.create).not.toHaveBeenCalled();
  expect(s.stored["agentTab:12"]).toBe("gmailDraft");
});

it("opens the replacement in a new tab when Gmail closed the discarded draft's tab", async () =>
{
  const s = setup();
  s.executeScript.mockImplementation(({ world, func }) =>
  {
    if (func.name === "gmailDiscardPage")
    {
      s.open.delete(12);
      return Promise.reject(new Error("The tab was closed."));
    }
    return Promise.resolve([{ result: world === "MAIN" ? info("a@example.com", "0") : { kind: "filled", attached: [], discarded: 0, bodyVerified: true } }]);
  });
  expect(await gmailDraft.run({ replaceDraft: 12, body: "x" })).toMatchObject({ ok: true, value: { tabId: 20, replaced: 12 } });
  expect(s.stored).not.toHaveProperty("agentTab:12");
  expect(s.stored["agentTab:20"]).toBe("gmailDraft");
});

it("discards its own draft and closes the tab with discardDraft", async () =>
{
  const s = setup();
  expect(await gmailDraft.run({ discardDraft: 12 })).toEqual({ ok: true, value: { tabId: 12, discarded: true, closed: true } });
  expect(s.remove).toHaveBeenCalledExactlyOnceWith(12);
  expect(s.stored).not.toHaveProperty("agentTab:12");
  expect(s.query).not.toHaveBeenCalled();
});

it("never discards in a tab that is not a draft tab of this tool", async () =>
{
  const s = setup();
  for (const tabId of [3, 13])
    expect(await gmailDraft.run({ discardDraft: tabId })).toMatchObject({ ok: false, code: "tool_denied", message: expect.stringContaining(`Tab ${tabId} holds no draft`) as unknown });
  expect(await gmailDraft.run({ replaceDraft: 3, body: "x" })).toMatchObject({ ok: false, code: "tool_denied" });
  expect(s.executeScript.mock.calls.every(([injection]) => injection.world === "MAIN")).toBe(true);
  expect(s.create).not.toHaveBeenCalled();
});

it.each([
  [{ kind: "no_compose" }, "tab_not_ready", "no draft any more"],
  [{ kind: "several_composes" }, "tab_not_ready", "more than one compose window"],
  [{ kind: "no_discard" }, "extension_error", "did not close"],
] as const)("maps the discard outcome %j to %s and opens no new draft", async (discard, code, message) =>
{
  const s = setup(undefined, discard);
  expect(await gmailDraft.run({ replaceDraft: 12, body: "x" })).toMatchObject({ ok: false, code, message: expect.stringContaining(message) as unknown });
  expect(s.update).not.toHaveBeenCalled();
  expect(s.create).not.toHaveBeenCalled();
});

it("names a closed draft tab and forgets it", async () =>
{
  const s = setup();
  s.open.delete(12);
  expect(await gmailDraft.run({ discardDraft: 12 })).toMatchObject({ ok: false, code: "tab_missing", message: expect.stringContaining("Gmail's Drafts") as unknown });
  expect(s.stored).not.toHaveProperty("agentTab:12");
});

it("names the step that failed", async () =>
{
  const s = setup();
  s.create.mockImplementation(() => Promise.reject(new Error("Tabs cannot be edited right now.")));
  expect(await gmailDraft.run({ body: "x" })).toEqual({ ok: false, code: "extension_error",
    message: expect.stringContaining("the step \"open the compose tab\" failed (the browser refused the call)") as unknown });
});

it("discards nothing when the draft tab went on to another Gmail page", async () =>
{
  const s = setup();
  s.urls.set(12, "https://mail.google.com/mail/u/0/#inbox/FMfcgz");
  expect(await gmailDraft.run({ discardDraft: 12 })).toMatchObject({ ok: false, code: "tab_not_ready", message: expect.stringContaining("no longer shows the Gmail compose page") as unknown });
  expect(s.executeScript).not.toHaveBeenCalled();
  expect(s.remove).not.toHaveBeenCalled();
});
