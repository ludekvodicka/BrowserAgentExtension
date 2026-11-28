import { expect, it, vi } from "vitest";
import { fromExtensionPage, openSettings } from "../src/extensionPages.ts";

const runtime = { id: "own", getURL: (path: string) => `chrome-extension://own/${path}` };

it("accepts approval messages only from the extension's own popup and settings page, with any section hash", () => {
  const accepted = (sender: chrome.runtime.MessageSender) => fromExtensionPage(sender, runtime);
  expect(accepted({ id: "own", url: "chrome-extension://own/popup.html" })).toBe(true);
  expect(accepted({ id: "own", url: "chrome-extension://own/options.html" })).toBe(true);
  expect(accepted({ id: "own", url: "chrome-extension://own/options.html#page-control" })).toBe(true);
  expect(accepted({ id: "own", url: "chrome-extension://own/approval.html" })).toBe(false);
  expect(accepted({ id: "own", url: "https://support.example/options.html", tab: { id: 7 } as chrome.tabs.Tab })).toBe(false);
  expect(accepted({ id: "other", url: "chrome-extension://other/options.html" })).toBe(false);
  expect(accepted({ id: "own", url: "chrome-extension://other/options.html" })).toBe(false);
  expect(accepted({ id: "own" })).toBe(false);
});

it("focuses an open settings tab and switches its section instead of opening a second one", async () => {
  const tabs = { create: vi.fn(() => Promise.resolve({})), update: vi.fn(() => Promise.resolve({})) } as unknown as Pick<typeof chrome.tabs, "create" | "update">;
  const windows = { update: vi.fn(() => Promise.resolve({})) } as unknown as Pick<typeof chrome.windows, "update">;
  const contexts = vi.fn(() => Promise.resolve([{ tabId: -1, windowId: -1, documentUrl: "chrome-extension://own/background.js" },
    { tabId: 12, windowId: 3, documentUrl: "chrome-extension://own/options.html#profile" }]));
  const pages = { getURL: runtime.getURL, getContexts: contexts } as unknown as Pick<typeof chrome.runtime, "getURL" | "getContexts">;
  await openSettings("page-control", pages, tabs, windows);
  expect(contexts).toHaveBeenCalledWith({ contextTypes: ["TAB"] });
  expect(tabs.update).toHaveBeenCalledWith(12, { active: true, url: "chrome-extension://own/options.html#page-control" });
  expect(windows.update).toHaveBeenCalledWith(3, { focused: true });
  expect(tabs.create).not.toHaveBeenCalled();
  contexts.mockResolvedValueOnce([{ tabId: 5, windowId: 1, documentUrl: "chrome-extension://own/popup.html" }]);
  await openSettings("log", pages, tabs, windows);
  expect(tabs.create).toHaveBeenCalledWith({ url: "chrome-extension://own/options.html#log", active: true });
});
