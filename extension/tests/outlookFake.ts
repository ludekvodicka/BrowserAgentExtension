import { expect, vi } from "vitest";
import type { OutlookMailPageResult, OutlookRequest } from "../src/tools/appdata/outlook/outlookMailPage.ts";

type FakeTab = { id: number; url: string; title: string; lastAccessed?: number };
type Page = (tabId: number, request: OutlookRequest) => OutlookMailPageResult;

// Stubs the Outlook tabs and answers each page request through `page`; every request is recorded and none may send mail.
export function outlookFake(tabs: FakeTab[], page: Page = () => ({ kind: "response", status: 200, body: { value: [] } }))
{
  const requests: OutlookRequest[] = [];
  const query = vi.fn(() => Promise.resolve(tabs.map(tab => ({ ...tab }))));
  const executeScript = vi.fn((details: { target: { tabId: number }; args?: [OutlookRequest]; files?: string[] }) =>
  {
    if (details.files)
      return Promise.resolve([]);
    const request = details.args![0];
    expect(request.path).not.toMatch(/\/(send|sendmail|reply|replyall|forward)([/?]|$)/i);
    requests.push(request);
    return Promise.resolve([{ result: page(details.target.tabId, request) }]);
  });
  vi.stubGlobal("chrome", { tabs: { query }, scripting: { executeScript } });
  return { query, executeScript, requests };
}
