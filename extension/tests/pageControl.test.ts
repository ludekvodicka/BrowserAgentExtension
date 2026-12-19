import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDispatcher } from "../src/dispatcher.ts";
import { ProfileState } from "../src/profileState.ts";
import { RequestLog } from "../src/requestLog.ts";
import { pageDocument } from "../src/tools/page/pageDocument.ts";
import type { PageCommand, PageDocumentResult } from "../src/tools/page/pageDocument.ts";
import { pageTools } from "../src/tools/page/pageTools.ts";
import { trustedPageTools } from "../src/tools/page/trustedTools.ts";
import { pageDownload } from "../src/tools/page/pageDownload.ts";
import { hostPattern, openApproval, SiteAccess, webOrigin } from "../src/tools/page/siteAccess.ts";
import { mountSiteAccess } from "../src/siteAccessPanel.ts";
import { debuggerText, pageStatus } from "../src/tools/page/pageStatus.ts";
import { siteAccessMessage } from "../src/siteAccessMessages.ts";
import { protocolVersion } from "../../shared/protocol.ts";

const windows: JSDOM[] = [];
function page(html: string, url = "https://support.example/ticket")
{
  const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true });
  windows.push(dom);
  const win = dom.window;
  Object.defineProperty(win.Element.prototype, "getClientRects", { value() { return [ { width: 10, height: 10 } ]; } });
  Object.defineProperty(win.HTMLElement.prototype, "isContentEditable", { get(this: HTMLElement) { return this.getAttribute("contenteditable") === "true"; } });
  win.HTMLElement.prototype.scrollIntoView = vi.fn();
  win.HTMLElement.prototype.scrollBy = vi.fn();
  win.scrollBy = vi.fn();
  win.PointerEvent = win.MouseEvent;
  win.document.execCommand = vi.fn((_command: string, _show?: boolean, value?: string) =>
  {
    const selection = win.getSelection()!;
    const range = selection.getRangeAt(0);
    range.deleteContents();
    range.insertNode(win.document.createTextNode(value ?? ""));
    return true;
  });
  const execute = win.eval(`(${pageDocument.toString()})`) as (command: PageCommand) => PageDocumentResult;
  return { dom, document: win.document, execute };
}
const command = (overrides: Partial<PageCommand> = {}): PageCommand => ({ operation: "snapshot", origins: ["https://support.example"], generation: "one", limit: 100, ...overrides });

let data: Record<string, unknown>;
let permitted: Set<string>;
let badge: string;
let sessionSet: ReturnType<typeof vi.fn>;
beforeEach(() =>
{
  data = { instanceId: "00000000-0000-4000-8000-000000000000", agentAccess: true, enabledTools: pageTools.map(tool => tool.id) };
  permitted = new Set();
  badge = "";
  sessionSet = vi.fn(() => Promise.resolve());
  vi.stubGlobal("chrome", {
    storage: { local: { get: vi.fn(() => Promise.resolve(structuredClone(data))), set: vi.fn((values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); return Promise.resolve(); }) },
      session: { set: sessionSet } },
    permissions: { contains: vi.fn(({ origins }: { origins: string[] }) => Promise.resolve(origins.every(origin => permitted.has(origin)))),
      request: vi.fn(({ origins }: { origins: string[] }) => { origins.forEach(origin => permitted.add(origin)); return Promise.resolve(true); }) },
    action: { setBadgeText: vi.fn(({ text }: { text: string }) => { badge = text; return Promise.resolve(); }), getBadgeText: vi.fn(() => Promise.resolve(badge)), openPopup: vi.fn(() => Promise.resolve()) },
    runtime: { getURL: (path: string) => `chrome-extension://fixture/${path}`, getContexts: vi.fn(() => Promise.resolve([])) },
    windows: { update: vi.fn(() => Promise.resolve({})) },
    tabs: { get: vi.fn(() => Promise.resolve({ id: 7, windowId: 1, url: "https://support.example/ticket", title: "Ticket", active: true, status: "complete" })),
      query: vi.fn(() => Promise.resolve([])), create: vi.fn(() => Promise.resolve({ id: 8 })), update: vi.fn(() => Promise.resolve({})) },
    scripting: { executeScript: vi.fn() },
  });
});
afterEach(() => { windows.splice(0).forEach(dom => dom.window.close()); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("normalizes exact origins including IDNs and ports, but rejects credentials and non-web schemes", () =>
{
  expect(webOrigin("https://bücher.example:8443/path?q=1")).toBe("https://xn--bcher-kva.example:8443");
  expect(hostPattern("https://support.example:8443")).toBe("https://support.example/*");
  for (const input of ["javascript:alert(1)", "file:///tmp/x", "https://user:pass@example.test", "bad"])
    expect(webOrigin(input)).toBeNull();
});

it("keeps one pending request per origin, records caller, denies and expires after ten minutes", async () =>
{
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  const access = new SiteAccess();
  const [first, duplicate] = await Promise.all([access.request("https://support.example", "first", false), access.request("https://support.example", "second", false)]);
  expect(first).toEqual(duplicate);
  expect(first).toMatchObject({ status: "pending_approval", caller: "first", expiresAt: Date.now() + 600_000 });
  expect(await access.read()).toHaveLength(1);
  expect(badge).toBe("?");
  await access.deny(first.origin, first.id);
  expect(await access.request(first.origin, "again", false)).toMatchObject({ status: "denied" });
  expect(badge).toBe("");
  const next = await access.request(first.origin, "again", true);
  expect(next.id).not.toBe(first.id);
  vi.advanceTimersByTime(600_000);
  expect(await access.read()).toMatchObject([{ status: "expired" }]);
  await expect(access.beginApproval(first.origin, next.id)).rejects.toThrow("expired");
  await access.badge();
  expect(badge).toBe("");
});

it("browser host permission alone is not an approval; revocation and ports are checked separately", async () =>
{
  const access = new SiteAccess();
  const origin = "https://support.example:8443";
  permitted.add(hostPattern(origin));
  await access.request(origin, "agent", false);
  await access.completeApprovals();
  expect(await access.check(origin)).toMatchObject({ code: "permission_missing" });
  const site = (await access.read())[0];
  await access.beginApproval(origin, site.id);
  expect(await access.check(origin)).toBeUndefined();
  expect(await access.check("https://support.example")).toMatchObject({ code: "permission_missing" });
  permitted.clear();
  expect(await access.check(origin)).toMatchObject({ code: "permission_missing", message: expect.stringContaining("Browser permission") as unknown });
  permitted.add(hostPattern(origin));
  await access.remove(origin);
  expect(await access.check(origin)).toMatchObject({ code: "permission_missing" });
});

it("opens the settings page at the request's section when openPopup is unavailable", async () =>
{
  await openApproval("page-control");
  expect(chrome.tabs.create).not.toHaveBeenCalled();
  vi.mocked(chrome.action.openPopup).mockRejectedValue(new Error("Unavailable"));
  await openApproval("page-control");
  expect(chrome.tabs.create).toHaveBeenCalledWith({ url: "chrome-extension://fixture/options.html#page-control", active: true });
});

it("requestAccess returns immediately with caller and polling reports denial without requesting permission", async () =>
{
  const request = pageTools.find(tool => tool.id === "page.requestAccess")!;
  const status = pageTools.find(tool => tool.id === "page.accessStatus")!;
  const args = { url: "https://support.example/ticket" };
  const result = await request.run(args, [], { caller: "test-agent" });
  expect(result).toMatchObject({ ok: true, value: { status: "pending_approval", caller: "test-agent", origin: "https://support.example" } });
  expect(chrome.permissions.request).not.toHaveBeenCalled();
  const access = new SiteAccess();
  const site = (await access.read())[0];
  await access.deny(site.origin, site.id);
  expect(await status.run(args)).toMatchObject({ ok: true, value: { status: "denied" } });
  expect(await request.run({ ...args, approve: true })).toMatchObject({ code: "tool_args_invalid" });
});

it("names the current origin of a redirected tab an agent opened, but never of a tab the user opened", async () =>
{
  const owned = new Set(["agentTab:9"]);
  const getTargets = vi.fn(() => Promise.resolve([{ type: "page", tabId: 9, url: "https://www.market.example/add#DE" },
    { type: "page", tabId: 10, url: "https://private.example/mail" }]));
  Object.assign(chrome.storage.session, { get: vi.fn((key: string) => Promise.resolve(owned.has(key) ? { [key]: true } : {})) });
  Object.assign(chrome, { debugger: { getTargets } });
  // Without host permission for the new origin, chrome.tabs gives no URL.
  vi.mocked(chrome.tabs.get).mockImplementation((tabId: number) => Promise.resolve({ id: tabId, windowId: 1, status: "complete" } as chrome.tabs.Tab));
  const tool = (id: string) => pageTools.find(item => item.id === id)!;
  expect(await tool("page.accessStatus").run({ tabId: 9 })).toMatchObject({ ok: true, value: { origin: "https://www.market.example", status: "not_requested" } });
  expect(await tool("page.snapshot").run({ tabId: 9 })).toMatchObject({ code: "permission_missing",
    message: expect.stringContaining("no grant for https://www.market.example") as unknown });
  expect(await tool("page.accessStatus").run({ tabId: 10 })).toMatchObject({ code: "tool_args_invalid",
    message: expect.stringContaining("The tab URL is unavailable") as unknown });
  expect(await tool("page.snapshot").run({ tabId: 10 })).toMatchObject({ code: "permission_missing", message: expect.stringContaining("no accessible web URL") as unknown });
  expect(JSON.stringify(await tool("page.snapshot").run({ tabId: 10 }))).not.toContain("private.example");
  expect(getTargets).toHaveBeenCalledTimes(2);
});

it("screenshots require an active, granted tab and are sensitive, bounded, and discarded after a tab switch", async () =>
{
  const access = new SiteAccess();
  permitted.add("https://support.example/*");
  await access.beginApproval("https://support.example", null);
  const tool = pageTools.find(tool => tool.id === "page.screenshot")!;
  expect(tool.sensitive).toBe(true);
  const tab = await chrome.tabs.get(7);
  const query = vi.fn(() => Promise.resolve([tab]));
  chrome.tabs.query = query;
  const capture = vi.fn(() => Promise.resolve("data:image/jpeg;base64,fixture"));
  chrome.tabs.captureVisibleTab = capture;
  expect(await tool.run({ tabId: 7 })).toMatchObject({ ok: true, value: { status: "captured", mimeType: "image/jpeg" } });
  capture.mockResolvedValueOnce("x".repeat(800_001));
  expect(await tool.run({ tabId: 7 })).toMatchObject({ code: "result_too_large" });
  query.mockResolvedValueOnce([tab]).mockResolvedValueOnce([{ ...tab, id: 8 }]);
  expect(await tool.run({ tabId: 7 })).toMatchObject({ code: "tab_not_ready" });
  query.mockResolvedValueOnce([{ ...tab, id: 8 }]);
  expect(await tool.run({ tabId: 7 })).toMatchObject({ code: "tab_not_ready" });
  await access.remove("https://support.example");
  expect(await tool.run({ tabId: 7 })).toMatchObject({ code: "permission_missing" });
});

it("Approve requests permission synchronously in the click handler, then stores the grant", async () =>
{
  const access = new SiteAccess();
  const site = await access.request("https://support.example", "agent", false);
  const { document, dom } = page("<div id=\"panel\"></div><p id=\"message\"></p>");
  const runtime = { sendMessage: vi.fn(siteAccessMessage) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  await mountSiteAccess(document, document.getElementById("panel")!, runtime, chrome.permissions);
  expect(document.getElementById("panel")!.textContent).toContain(site.origin);
  [...document.querySelectorAll("button")].find(button => button.textContent === "Approve")!.click();
  expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ["https://support.example/*"] });
  await vi.waitFor(async () => expect(await access.check(site.origin)).toBeUndefined());
  expect((await access.read())[0].status).toBe("approved");
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
});

it("settings table lists the pending row first with Approve and Deny, filters by text, and approves a typed site inside the submit", async () =>
{
  const access = new SiteAccess();
  permitted.add(hostPattern("https://granted.example"));
  await access.beginApproval("https://granted.example", null);
  const site = await access.request("https://support.example", "agent", false);
  const { document, dom } = page("<div id=\"panel\"></div><p id=\"message\"></p>");
  const runtime = { sendMessage: vi.fn(siteAccessMessage) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  const rendered = vi.fn();
  await mountSiteAccess(document, document.getElementById("panel")!, runtime, chrome.permissions, "settings", rendered);
  expect(rendered).toHaveBeenCalled();
  const rows = () => [...document.querySelectorAll("tbody tr")].map(row => row.textContent);
  expect(rows()).toEqual([expect.stringContaining(`${site.origin}pendingagent`), expect.stringContaining("https://granted.exampleapproveduser")]);
  expect(document.querySelector("tbody tr")!.getAttribute("data-pending")).toBe("site");
  expect([...document.querySelectorAll("tbody tr:first-child button")].map(button => button.textContent)).toEqual(["Deny", "Approve"]);
  expect(document.querySelector("h2")!.textContent).toBe("Sites · 2 of 100");
  const filter = document.querySelector<HTMLInputElement>("input[type=search]")!;
  filter.value = "granted";
  filter.dispatchEvent(new dom.window.Event("input"));
  expect(rows()).toEqual([expect.stringContaining(site.origin), expect.stringContaining("https://granted.example")]);
  filter.value = "nothing matches";
  filter.dispatchEvent(new dom.window.Event("input"));
  expect(rows()).toEqual([expect.stringContaining(site.origin)]);
  const typed = document.querySelector<HTMLInputElement>("input[aria-label=\"Site to approve\"]")!;
  typed.value = "not a site";
  document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  expect(document.getElementById("message")!.textContent).toContain("Type a web address");
  typed.value = "new.example";
  document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ["https://new.example/*"] });
  await vi.waitFor(async () => expect(await access.check("https://new.example")).toBeUndefined());
  expect((await access.read()).find(item => item.origin === "https://new.example")).toMatchObject({ caller: "user", status: "approved" });
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
});

it("gives the popup facts and the trusted switch line as plain text from the site list and the debugger state", async () =>
{
  const access = new SiteAccess();
  permitted.add(hostPattern("https://granted.example"));
  await access.beginApproval("https://granted.example", null);
  await access.request("https://support.example", "agent", false);
  expect(await pageStatus()).toEqual({ facts: [{ label: "Approved sites", value: "1" }, { label: "Debugger", value: "Not attached" }],
    switches: { "page-control-trusted": "Debugger: not attached" } });
  expect(debuggerText({ tabs: 2, idleUntil: null })).toBe("Attached to 2 tabs · working");
  expect(debuggerText({ tabs: 1, idleUntil: 20_400 }, 8_000)).toBe("Attached to 1 tab · detaches in 13 s");
  expect(debuggerText({ tabs: 1, idleUntil: 1_000 }, 8_000)).toBe("Attached to 1 tab · detaches in 0 s");
});

it("popup part shows only pending requests and Allow this site for an unapproved active tab", async () =>
{
  const access = new SiteAccess();
  const site = await access.request("https://support.example", "agent", false);
  chrome.tabs.query = vi.fn(() => Promise.resolve([{ url: "https://other.example/page" } as chrome.tabs.Tab]));
  const { document, dom } = page("<div id=\"panel\"></div><p id=\"message\"></p>");
  const runtime = { sendMessage: vi.fn(siteAccessMessage) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  await mountSiteAccess(document, document.getElementById("panel")!, runtime, chrome.permissions, "waiting");
  const panel = document.getElementById("panel")!;
  expect(panel.querySelector("table")).toBeNull();
  expect(panel.querySelectorAll("[data-pending]")).toHaveLength(1);
  expect(panel.textContent).toContain(`${site.origin}Asked by agent`);
  expect(panel.textContent).toContain("https://other.example");
  [...panel.querySelectorAll("button")].find(button => button.textContent === "Allow this site")!.click();
  expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ["https://other.example/*"] });
  await vi.waitFor(() => expect(panel.textContent).not.toContain("Allow this site"));
  [...panel.querySelectorAll("button")].find(button => button.textContent === "Deny")!.click();
  await vi.waitFor(() => expect(panel.querySelectorAll(".waiting-row")).toHaveLength(0));
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
});

it("snapshots visible controls with names, values, states and open shadow roots, with bounded results", () =>
{
  const p = page("<label for=\"body\">Reply</label><textarea id=\"body\">draft</textarea><input type=\"checkbox\" aria-label=\"Notify\" checked><input type=\"password\" value=\"fixture\"><button hidden>Hidden</button><div id=\"shadow\"></div>");
  p.document.getElementById("shadow")!.attachShadow({ mode: "open" }).innerHTML = "<button aria-label=\"Comment\">+</button>";
  const result = p.execute(command());
  expect(result).toMatchObject({ ok: true, elements: [
    { ref: "e1", role: "textbox", name: "Reply", value: "draft" },
    { ref: "e2", role: "checkbox", name: "Notify", checked: true },
    { ref: "e3", value: "[redacted]" }, { ref: "e4", role: "button", name: "Comment" },
  ] });
  expect(p.execute(command({ limit: 1 }))).toMatchObject({ ok: true, elements: [expect.any(Object)], truncated: true });
});

it("retains the last four snapshot generations on the same page and refuses evicted, detached, ambiguous, hidden or ungranted refs", () =>
{
  const p = page("<button>Comment</button><button>Comment</button>");
  p.execute(command({ generation: "g1" }));
  p.execute(command({ generation: "g2" }));
  expect(p.execute(command({ operation: "act", generation: "g1", locator: { ref: "e1" }, action: "click" }))).toMatchObject({ ok: true });
  for (const gen of ["g3", "g4", "g5"])
    p.execute(command({ generation: gen }));
  expect(p.execute(command({ operation: "act", generation: "g1", locator: { ref: "e1" }, action: "click" }))).toMatchObject({ code: "stale_ref", message: expect.stringContaining("Stale") as unknown });
  expect(p.execute(command({ operation: "act", locator: { role: "button", name: "Comment" }, action: "click" }))).toMatchObject({ code: "locator_ambiguous", message: expect.stringContaining("2") as unknown });
  p.document.querySelector("button")!.remove();
  expect(p.execute(command({ operation: "act", generation: "g5", locator: { ref: "e1" }, action: "click" }))).toMatchObject({ code: "stale_ref" });
  expect(p.execute(command({ origins: ["https://different.example"] }))).toMatchObject({ code: "permission_missing" });
});

it("filters snapshots by role, query, selector and frame, reports ARIA states, placeholder and optional rect", () =>
{
  const p = page("<button aria-expanded=\"true\" aria-pressed=\"false\">Track Changes</button><div role=\"tab\" aria-selected=\"true\">Review</div><input aria-label=\"Find\" placeholder=\"Search document\" value=\"abc\">");
  Object.defineProperty(p.dom.window.Element.prototype, "getBoundingClientRect", {
    value() { return { left: 10.4, top: 20.6, width: 100.2, height: 30.8, right: 110.6, bottom: 51.4, x: 10.4, y: 20.6, toJSON() {} }; },
  });
  expect(p.execute(command({ includeRect: true }))).toMatchObject({ ok: true, elements: [
    { role: "button", name: "Track Changes", expanded: true, pressed: false, rect: { x: 10, y: 21, width: 100, height: 31 } },
    { role: "tab", name: "Review", selected: true, rect: { x: 10, y: 21, width: 100, height: 31 } },
    { role: "textbox", name: "Find", value: "abc", placeholder: "Search document", rect: { x: 10, y: 21, width: 100, height: 31 } },
  ] });
  expect(p.execute(command({ filterRole: "button" }))).toMatchObject({ ok: true, elements: [{ name: "Track Changes" }] });
  expect(p.execute(command({ query: "search document" }))).toMatchObject({ ok: true, elements: [{ name: "Find" }] });
  expect(p.execute(command({ filterSelector: "input" }))).toMatchObject({ ok: true, elements: [{ name: "Find" }] });
  expect(p.execute(command({ filterSelector: "div..bad" }))).toMatchObject({ ok: false, code: "tool_args_invalid" });
});

it.each(["<button type=\"submit\">comment</button>", "<button>comment</button>", "<input type=\"submit\" value=\"comment\">"])(
  "clicks control buttons of submit type, such as a comment toggle that the page handles itself: %s", html =>
  {
    const p = page(`<form>${html}</form><textarea hidden></textarea>`);
    p.document.querySelector("button,input")!.addEventListener("click", event =>
    {
      event.preventDefault();
      p.document.querySelector("textarea")!.hidden = false;
    });
    expect(p.execute(command({ operation: "act", action: "click", locator: { selector: "button,input" } }))).toMatchObject({ ok: true, status: "acted" });
    expect(p.document.querySelector("textarea")!.hidden).toBe(false);
  });

it("has no submit action: the agent clicks controls and leaves the final send to the user", async () =>
{
  const act = pageTools.find(tool => tool.id === "page.act")!;
  expect(await act.run({ tabId: 7, action: "submit", selector: "form" })).toMatchObject({ code: "tool_args_invalid" });
});

it("fills native fields and rich text, selects options, checks boxes, types and dispatches pointer/key events", () =>
{
  const p = page("<input aria-label=\"Title\"><textarea></textarea><div contenteditable=\"true\">old</div><select><option value=\"a\">A</option><option value=\"b\">B</option></select><input type=\"checkbox\">");
  const input = p.document.querySelector("input")!;
  const changed = vi.fn();
  input.addEventListener("input", changed);
  const act = (selector: string, action: PageCommand["action"], rest: Partial<PageCommand> = {}) => p.execute(command({ operation: "act", locator: { selector }, action, ...rest }));
  expect(act("input[aria-label]", "fill", { text: "draft" })).toMatchObject({ ok: true });
  expect(input.value).toBe("draft");
  expect(changed).toHaveBeenCalledOnce();
  expect(act("textarea", "fill", { text: "body" })).toMatchObject({ ok: true });
  expect(act("textarea", "type", { text: "!" })).toMatchObject({ ok: true });
  expect(p.document.querySelector("textarea")!.value).toBe("body!");
  expect(act("div", "fill", { text: "new" })).toMatchObject({ ok: true });
  expect(p.document.querySelector("div")!.textContent).toBe("new");
  expect(act("select", "select", { values: ["b"] })).toMatchObject({ ok: true });
  expect(p.document.querySelector("select")!.value).toBe("b");
  expect(act("input[type=checkbox]", "check", { checked: true })).toMatchObject({ ok: true });
  expect(p.document.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked).toBe(true);
  expect(act("textarea", "press", { key: "Enter" })).toMatchObject({ ok: true });
  expect(p.document.querySelector("textarea")!.value).toBe("body!\n");
  const hover = vi.fn();
  input.addEventListener("mouseover", hover);
  expect(act("input[aria-label]", "hover")).toMatchObject({ ok: true });
  expect(hover).toHaveBeenCalledOnce();
  expect(p.execute(command({ operation: "act", action: "scroll", y: 200 }))).toMatchObject({ ok: true });
  expect(p.dom.window.scrollBy).toHaveBeenCalledWith({ left: 0, top: 200, behavior: "instant" });
});

it("highlights one element at a time, disabled ones too, with an optional label and without operating it", async () =>
{
  const p = page("<button type=\"button\" disabled>Renew</button><button type=\"button\">Delete</button>");
  const clicked = vi.fn();
  p.document.addEventListener("click", clicked);
  const highlight = (selector: string, label?: string) => p.execute(command({ operation: "act", action: "highlight", locator: { selector }, label }));
  const boxes = () => p.document.querySelectorAll("[data-browser-agent-highlight]");
  expect(highlight("button[disabled]", "Renew is here")).toMatchObject({ ok: true, status: "highlighted" });
  expect(boxes()).toHaveLength(1);
  expect(boxes()[0].textContent).toBe("Renew is here");
  expect(highlight("button:not([disabled])")).toMatchObject({ ok: true });
  expect(boxes()).toHaveLength(1);
  expect(boxes()[0].textContent).toBe("");
  expect(clicked).not.toHaveBeenCalled();
  const act = pageTools.find(tool => tool.id === "page.act")!;
  expect(await act.run({ tabId: 7, action: "click", selector: "button", label: "x" })).toMatchObject({ code: "tool_args_invalid" });
  expect(await act.run({ tabId: 7, action: "highlight", selector: "button", label: "x".repeat(201) })).toMatchObject({ code: "tool_args_invalid" });
});

it("reads bounded text and sanitized HTML without script or hidden-field content", () =>
{
  const p = page("<main>Ticket <b>status</b><span hidden>hidden</span><script>untrusted_code()</script><input type=\"hidden\" value=\"hidden-data\"></main>");
  expect(p.execute(command({ operation: "read", format: "text", limit: 6 }))).toMatchObject({ ok: true, content: "Ticket", truncated: true });
  const html = p.execute(command({ operation: "read", format: "html", limit: 1000 }));
  expect(html).toMatchObject({ ok: true });
  if (html.ok)
    expect(html.content).not.toMatch(/untrusted_code|hidden-data|<script/);
});

it("preserves the caret for repeated middle-of-field insertion and deletion", () =>
{
  const p = page("<textarea>abcde</textarea>");
  const field = p.document.querySelector("textarea")!;
  field.setSelectionRange(2, 2);
  const press = () => p.execute(command({ operation: "act", action: "press", key: "Backspace", locator: { selector: "textarea" } }));
  press();
  press();
  expect(field.value).toBe("cde");
  field.setSelectionRange(1, 1);
  p.execute(command({ operation: "act", action: "type", text: "X", locator: { selector: "textarea" } }));
  p.execute(command({ operation: "act", action: "type", text: "Y", locator: { selector: "textarea" } }));
  expect(field.value).toBe("cXYde");
});

it("flags incomplete DOM scans and refuses locators whose uniqueness cannot be proved", () =>
{
  const p = page("<button>Action</button>" + "<i></i>".repeat(10_001) + "<button>Action</button>");
  expect(p.execute(command())).toMatchObject({ ok: true, truncated: true });
  expect(p.execute(command({ operation: "act", action: "click", locator: { role: "button", name: "Action" } })))
    .toMatchObject({ code: "locator_ambiguous" });
});

it("uses inherited document origins for blank editor frames while refusing opaque origins", () =>
{
  const p = page("<iframe></iframe>");
  const frame = p.document.querySelector("iframe")!.contentWindow! as unknown as JSDOM["window"];
  frame.document.body.innerHTML = "<textarea aria-label=\"Editor\"></textarea>";
  Object.defineProperty(frame.Element.prototype, "getClientRects", { value() { return [{ width: 10, height: 10 }]; } });
  const execute = frame.eval(`(${pageDocument.toString()})`) as typeof pageDocument;
  expect(frame.location.origin).toBe("null");
  expect(frame.origin).toBe("https://support.example");
  expect(execute(command())).toMatchObject({ ok: true, origin: "https://support.example", elements: [{ name: "Editor" }] });
  Object.defineProperty(frame, "origin", { value: "null" });
  expect(execute(command())).toMatchObject({ code: "permission_missing" });
});

it("lets the user remove terminal requests at capacity and gives an actionable refusal", async () =>
{
  data.pageSites = Array.from({ length: 100 }, (_, index) => ({ origin: `https://site${index}.example`, id: String(index), caller: "agent",
    requestedAt: 0, expiresAt: 0, status: index % 2 ? "denied" : "expired" }));
  const tool = pageTools.find(tool => tool.id === "page.requestAccess")!;
  expect(await tool.run({ url: "https://new.example" })).toMatchObject({ code: "tool_denied", message: expect.stringContaining("Remove") as unknown });
  const p = page("<div id=\"panel\"></div><p id=\"message\"></p>");
  const runtime = { sendMessage: vi.fn(siteAccessMessage) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  await mountSiteAccess(p.document, p.document.getElementById("panel")!, runtime, chrome.permissions);
  const remove = [...p.document.querySelectorAll("button")].find(button => button.textContent === "Remove");
  expect(remove).toBeDefined();
  remove!.click();
  await vi.waitFor(() => expect(data.pageSites).toHaveLength(99));
  expect(await tool.run({ url: "https://new.example" })).toMatchObject({ ok: true, value: { status: "pending_approval" } });
});

it("dispatches the real registry tools through site gates and frame-bound refs, logging metadata only", async () =>
{
  const p = page("<button type=\"button\">Comment</button><textarea></textarea>");
  const child = page("<button type=\"button\">Frame action</button>", "https://frame.example/editor");
  const access = new SiteAccess();
  const storage = chrome.storage.local;
  const log = new RequestLog(storage);
  const dispatch = createDispatcher(new ProfileState(storage), log, pageTools, chrome.permissions, chrome.action, "0.2.0");
  const call = (tool: string, args: unknown) => dispatch({ id: "test", protocolVersion, op: "call", caller: "tester", tool, args });
  expect(await call("page.snapshot", { tabId: 7 })).toMatchObject({ code: "permission_missing" });
  expect(chrome.scripting.executeScript).not.toHaveBeenCalled();
  for (const origin of ["https://support.example", "https://frame.example"])
  {
    permitted.add(hostPattern(origin));
    await access.beginApproval(origin, null);
  }
  vi.mocked(chrome.scripting.executeScript).mockImplementation(((injection: { args: [PageCommand]; target: { allFrames?: boolean; documentIds?: string[] } }) =>
  {
    const frames = injection.target.allFrames ? [0, 1] : [injection.target.documentIds?.[0] === "doc1" ? 1 : 0];
    return Promise.resolve(frames.map(frameId =>
    {
      const frame = frameId === 0 ? p : child;
      return { frameId, documentId: `doc${frameId}`, result: frame.execute(...injection.args) };
    }));
  }) as unknown as typeof chrome.scripting.executeScript);
  const snapshot = await call("page.snapshot", { tabId: 7, limit: 10 });
  expect(snapshot.ok).toBe(true);
  if (!snapshot.ok || !("value" in snapshot))
    throw new Error("Missing snapshot");
  const value = snapshot.value as { elements: { ref: string; name: string }[] };
  expect(value.elements.map(element => element.name)).toEqual(["Comment", "", "Frame action"]);
  expect(await call("page.act", { tabId: 7, ref: value.elements[1].ref, action: "fill", text: "Private draft" })).toMatchObject({ ok: true });
  expect(p.document.querySelector("textarea")!.value).toBe("Private draft");
  expect(await call("page.act", { tabId: 7, ref: value.elements[2].ref, action: "click" })).toMatchObject({ ok: true });
  // One extra snapshot keeps recent refs valid; four more snapshots evict the oldest generation.
  await call("page.snapshot", { tabId: 7, frameId: 1 });
  expect(await call("page.act", { tabId: 7, ref: value.elements[0].ref, action: "click" })).toMatchObject({ ok: true });
  for (let i = 0; i < 4; i++)
    await call("page.snapshot", { tabId: 7 });
  expect(await call("page.act", { tabId: 7, ref: value.elements[0].ref, action: "click" })).toMatchObject({ code: "stale_ref" });
  data.agentAccess = false;
  expect(await call("page.read", { tabId: 7 })).toMatchObject({ code: "access_off" });
  expect(JSON.stringify(await log.read())).not.toContain("Private draft");
});

it("waits for visible and hidden text or elements across frames with page.waitFor", async () =>
{
  const p = page("<div id=\"status\">Loading</div>");
  permitted.add(hostPattern("https://support.example"));
  await new SiteAccess().beginApproval("https://support.example", null);
  let polls = 0;
  vi.mocked(chrome.scripting.executeScript).mockImplementation(((injection: { args: [PageCommand] }) =>
  {
    polls++;
    if (polls === 2)
      p.document.getElementById("status")!.textContent = "Result 1 of 1";
    return Promise.resolve([{ frameId: 0, documentId: "doc0", result: p.execute(...injection.args) }]);
  }) as unknown as typeof chrome.scripting.executeScript);
  const waitFor = pageTools.find(tool => tool.id === "page.waitFor")!;
  expect(await waitFor.run({ tabId: 7, text: "Result 1 of 1", timeoutMs: 2000 })).toMatchObject({ ok: true, value: { status: "matched", state: "visible", frameId: 0 } });
  expect(polls).toBe(2);
  expect(await waitFor.run({ tabId: 7, text: "Loading", state: "hidden", timeoutMs: 1000 })).toMatchObject({ ok: true, value: { status: "matched", state: "hidden" } });
  expect(await waitFor.run({ tabId: 7, text: "Never appears", timeoutMs: 120 })).toMatchObject({ ok: false, code: "wait_timeout", message: expect.stringContaining("Timed out") as unknown });
  const running = waitFor.run({ tabId: 7, text: "Never appears", timeoutMs: 300 });
  expect(await waitFor.run({ tabId: 7, text: "Result 1 of 1" })).toMatchObject({ ok: false, code: "tab_busy" });
  expect(await running).toMatchObject({ code: "wait_timeout" });
  expect(await waitFor.run({ tabId: 7 })).toMatchObject({ code: "tool_args_invalid" });
  expect(await waitFor.run({ tabId: 7, text: "x", timeoutMs: 20_000 })).toMatchObject({ code: "tool_args_invalid" });
});

it("click with newTab opens the link in a background tab beside the page, like Ctrl+click, and leaves the page in place", async () =>
{
  const p = page("<a href=\"/movies/42\"><span>Movie 42</span></a><a href=\"mailto:x@support.example\">Mail</a><button type=\"button\">Play</button>");
  const navigate = vi.fn((event: Event) => event.preventDefault());
  p.document.querySelectorAll("a").forEach(link => link.addEventListener("click", navigate));
  const act = (selector: string, newTab = true) => p.execute(command({ operation: "act", locator: { selector }, action: "click", newTab }));
  expect(act("span")).toEqual({ ok: true, status: "link", url: "https://support.example/movies/42" });
  expect(act("a[href^=mailto]")).toMatchObject({ code: "tool_args_invalid" });
  expect(act("button")).toMatchObject({ code: "tool_args_invalid" });
  expect(navigate).not.toHaveBeenCalled();
  permitted.add(hostPattern("https://support.example"));
  await new SiteAccess().beginApproval("https://support.example", null);
  vi.mocked(chrome.scripting.executeScript).mockImplementation(((injection: { args: [PageCommand] }) =>
    Promise.resolve([{ frameId: 0, documentId: "doc0", result: p.execute(...injection.args) }])) as unknown as typeof chrome.scripting.executeScript);
  const tool = pageTools.find(candidate => candidate.id === "page.act")!;
  expect(await tool.run({ tabId: 7, selector: "a[href^='/movies']", action: "click", newTab: true }, [], { caller: "tester" }))
    .toEqual({ ok: true, value: { status: "openedInNewTab", tabId: 7, frameId: 0, newTabId: 8, url: "https://support.example/movies/42" } });
  expect(chrome.tabs.create).toHaveBeenCalledWith({ url: "https://support.example/movies/42", active: false, openerTabId: 7, windowId: 1 });
  expect(sessionSet).toHaveBeenCalledWith({ "agentTab:8": true });
  expect(await tool.run({ tabId: 7, selector: "button", action: "hover", newTab: true }, [], { caller: "tester" })).toMatchObject({ code: "tool_args_invalid" });
  expect(await tool.run({ tabId: 7, selector: "button", action: "click", newTab: "yes" }, [], { caller: "tester" })).toMatchObject({ code: "tool_args_invalid" });
});

it("reads the current value of input, textarea and select fields as text and html, never a password", () =>
{
  const p = page("<main><label>Title <input aria-label=\"Title\" value=\"old title\"></label><textarea aria-label=\"Body\">old body</textarea>"
    + "<select aria-label=\"Kind\"><option value=\"a\">Bug</option><option value=\"b\">Idea</option></select>"
    + "<input type=\"checkbox\" aria-label=\"Notify\"><input type=\"password\" aria-label=\"Secret\" value=\"fixture\"></main>");
  p.document.querySelector("input")!.value = "new title";
  p.document.querySelector("textarea")!.value = "line one\nline two";
  p.document.querySelector("select")!.value = "b";
  p.document.querySelector<HTMLInputElement>("input[type=checkbox]")!.checked = true;
  p.document.querySelector<HTMLInputElement>("input[type=password]")!.value = "typed-secret";
  const text = p.execute(command({ operation: "read" }));
  expect(text).toMatchObject({ ok: true, content: "Title new title line one line two Idea [redacted]" });
  expect(p.execute(command({ operation: "read", locator: { selector: "textarea" } }))).toMatchObject({ ok: true, content: "line one\nline two" });
  const html = p.execute(command({ operation: "read", format: "html", limit: 10_000 }));
  if (!html.ok)
    throw new Error("Missing html");
  expect(html.content).toContain("value=\"new title\"");
  expect(html.content).toContain(">line one\nline two</textarea>");
  expect(html.content).toMatch(/<option value="b" selected="">Idea/);
  expect(html.content).toMatch(/type="checkbox" aria-label="Notify" checked=""/);
  expect(html.content).not.toMatch(/fixture|typed-secret/);
});

it("names a field by its wrapping label without the field's own text, so snapshot and role+name agree after typing", () =>
{
  const p = page("<label><span>Popis</span><div><textarea></textarea></div></label>"
    + "<span id=\"cap\">Cena</span><div aria-labelledby=\"cap\" role=\"textbox\" contenteditable=\"true\"></div>");
  const area = p.document.querySelector("textarea")!;
  const editor = p.document.querySelector<HTMLElement>("[contenteditable]")!;
  // React keeps a controlled textarea's defaultValue, its text content, equal to the typed value.
  area.defaultValue = "Prodám kočárek";
  editor.textContent = "1200";
  expect(p.execute(command({ filterRole: "textbox" }))).toMatchObject({ ok: true, elements: [{ role: "textbox", name: "Popis", value: "Prodám kočárek" }, { role: "textbox", name: "Cena" }] });
  expect(p.execute(command({ operation: "read", locator: { role: "textbox", name: "Popis" } }))).toMatchObject({ ok: true, content: "Prodám kočárek" });
  expect(p.execute(command({ operation: "read", locator: { role: "textbox", name: "Cena" } }))).toMatchObject({ ok: true, content: "1200" });
});

it("locates by a unique query, keeps the innermost match, and narrows a role by query", () =>
{
  const p = page("<div role=\"tree\" aria-label=\"\"><div role=\"treeitem\">Inboxselected</div><div role=\"treeitem\">Drafts[12]items</div></div>"
    + "<input aria-label=\"Search\" placeholder=\"Find mail\"><button>Draft reply</button>");
  const clicked = vi.fn();
  p.document.querySelectorAll("[role=treeitem]")[1].addEventListener("click", clicked);
  expect(p.execute(command({ operation: "act", action: "click", locator: { query: "drafts[12" } }))).toMatchObject({ ok: true });
  expect(clicked).toHaveBeenCalledOnce();
  expect(p.execute(command({ operation: "read", locator: { query: "inbox" } }))).toMatchObject({ ok: true, content: "Inboxselected" });
  expect(p.execute(command({ operation: "act", action: "fill", text: "invoice", locator: { query: "find mail" } }))).toMatchObject({ ok: true });
  expect(p.document.querySelector("input")!.value).toBe("invoice");
  expect(p.execute(command({ operation: "act", action: "click", locator: { query: "draft" } })))
    .toMatchObject({ code: "locator_ambiguous", message: expect.stringContaining("Locator matches 2 visible elements") as unknown });
  expect(p.execute(command({ operation: "read", locator: { role: "button", query: "draft" } }))).toMatchObject({ ok: true, content: "Draft reply" });
  expect(p.execute(command({ operation: "read", locator: { query: "draft" } })))
    .toMatchObject({ code: "locator_ambiguous", message: expect.stringContaining("add nth or all:true") as unknown });
});

it("reads all matches or the nth match within the limit, and includes hidden elements only on request", () =>
{
  const p = page("<table><tr class=\"row\"><td>First</td></tr><tr class=\"row\"><td>Second</td></tr><tr class=\"row\"><td>Third</td></tr></table>"
    + "<details><summary>More</summary><div class=\"answer\" style=\"display:none\">Hidden answer</div></details>");
  expect(p.execute(command({ operation: "read", all: true, locator: { selector: "tr.row" } }))).toEqual({ ok: true, items: ["First", "Second", "Third"], count: 3, truncated: false });
  expect(p.execute(command({ operation: "read", all: true, limit: 8, locator: { selector: "tr.row" } }))).toEqual({ ok: true, items: ["First", "Sec"], count: 3, truncated: true });
  expect(p.execute(command({ operation: "read", nth: 1, locator: { selector: "tr.row" } }))).toMatchObject({ ok: true, content: "Second" });
  expect(p.execute(command({ operation: "read", nth: 3, locator: { selector: "tr.row" } })))
    .toMatchObject({ code: "locator_not_found", message: expect.stringContaining("nth 3 is out of range") as unknown });
  expect(p.execute(command({ operation: "read", locator: { selector: ".answer" } }))).toMatchObject({ code: "locator_not_found" });
  expect(p.execute(command({ operation: "read", includeHidden: true, locator: { selector: ".answer" } }))).toMatchObject({ ok: true, content: "Hidden answer" });
  expect(p.execute(command({ operation: "read", locator: { selector: "details" } }))).toMatchObject({ ok: true, content: "More" });
  expect(p.execute(command({ operation: "read", includeHidden: true, locator: { selector: "details" } }))).toMatchObject({ ok: true, content: "More Hidden answer" });
});

it("gives a hint when the top frame is empty and lists frames of unapproved origins in the snapshot", () =>
{
  const p = page("<div id=\"app\"></div><iframe src=\"https://editor.example/frame\"></iframe><iframe name=\"WebApplicationFrame\"></iframe>"
    + "<form target=\"WebApplicationFrame\" action=\"https://word.office.example/we/editor\" method=\"post\"></form>"
    + "<iframe src=\"/same-origin\"></iframe><iframe src=\"https://hidden.example/\" hidden></iframe>");
  const read = p.execute(command({ operation: "read" }));
  expect(read).toMatchObject({ ok: true, content: "", hint: expect.stringContaining("3 frames") as unknown });
  expect(p.execute(command({ operation: "read", format: "html", limit: 10_000 }))).toMatchObject({ ok: true, hint: expect.stringContaining("3 frames") as unknown });
  expect(p.execute(command())).toMatchObject({ ok: true, blockedFrames: ["https://editor.example", "https://word.office.example"] });
  expect(p.execute(command({ origins: ["https://support.example", "https://editor.example", "https://word.office.example"] }))).not.toHaveProperty("blockedFrames");
  const refused = page("<p>Frame</p>", "https://editor.example/frame").execute(command());
  expect(refused).toMatchObject({ ok: false, code: "permission_missing", origin: "https://editor.example" });
});

it("page.snapshot returns blockedFrames with the frameId the browser reports, and page.read drops the internal origin of a refusal", async () =>
{
  const top = page("<button>Top</button><iframe src=\"https://editor.example/frame\"></iframe><iframe src=\"https://other.example/x\"></iframe>");
  const editor = page("<p>Editor</p>", "https://editor.example/frame");
  permitted.add(hostPattern("https://support.example"));
  await new SiteAccess().beginApproval("https://support.example", null);
  vi.mocked(chrome.scripting.executeScript).mockImplementation(((injection: { args: [PageCommand]; target: { allFrames?: boolean } }) =>
    Promise.resolve((injection.target.allFrames ? [0, 3] : [0]).map(frameId =>
      ({ frameId, documentId: `doc${frameId}`, result: (frameId === 0 ? top : editor).execute(...injection.args) })))) as unknown as typeof chrome.scripting.executeScript);
  const snapshot = pageTools.find(tool => tool.id === "page.snapshot")!;
  expect(await snapshot.run({ tabId: 7 })).toMatchObject({ ok: true, value: { frames: [{ frameId: 0, origin: "https://support.example" }],
    blockedFrames: [{ origin: "https://editor.example", frameId: 3 }, { origin: "https://other.example" }] } });
  vi.mocked(chrome.scripting.executeScript).mockImplementation(((injection: { args: [PageCommand] }) =>
    Promise.resolve([{ frameId: 0, documentId: "doc0", result: editor.execute(...injection.args) }])) as unknown as typeof chrome.scripting.executeScript);
  expect(await pageTools.find(tool => tool.id === "page.read")!.run({ tabId: 7 })).toEqual({ ok: false, code: "permission_missing", message: expect.any(String) as unknown });
});

it("argument errors of page tools name the wrong key and the locator rules", async () =>
{
  const tool = (id: string) => [...pageTools, ...trustedPageTools, pageDownload].find(item => item.id === id)!;
  const refusal = (message: string) => ({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(await tool("page.read").run({ tabId: 7, locator: { selector: "main" } })).toMatchObject(refusal("Unknown argument \"locator\": put ref, selector"));
  expect(await tool("page.snapshot").run({ tabId: 7, filter: "x" })).toMatchObject(refusal("Unknown argument \"filter\""));
  expect(await tool("page.act").run({ tabId: 7, action: "click", selector: "a", nth: 1 })).toMatchObject(refusal("Unknown argument \"nth\""));
  expect(await tool("page.waitFor").run({ tabId: 7, text: "x", timeout: 1 })).toMatchObject(refusal("Unknown argument \"timeout\""));
  expect(await tool("page.tabs").run({ tabId: 7 })).toMatchObject(refusal("Unknown argument \"tabId\""));
  expect(await tool("page.screenshot").run({ tabId: 7, format: "png" })).toMatchObject(refusal("Unknown argument \"format\""));
  expect(await tool("page.capture").run({ tabId: 7, scale: 2 })).toMatchObject(refusal("Unknown argument \"scale\""));
  expect(await tool("page.download").run({ tabId: 7, url: "https://support.example/a", out: "x" })).toMatchObject(refusal("Unknown argument \"out\""));
  expect(await tool("page.requestAccess").run({ origin: "https://support.example" })).toMatchObject(refusal("Unknown argument \"origin\""));
  expect(await tool("page.input").run({ tabId: 7, action: "click", selector: "a", text: "x" })).toMatchObject(refusal("Unknown argument \"text\""));
  expect(await tool("page.read").run({ tabId: 7, frameId: "1" })).toMatchObject(refusal("frameId must be a frame number"));
  expect(await tool("page.read").run({ tabId: 7, selector: "a", ref: "x" })).toMatchObject(refusal("not ref and selector"));
  expect(await tool("page.read").run({ tabId: 7, name: "Send" })).toMatchObject(refusal("name requires role"));
  expect(await tool("page.read").run({ tabId: 7, role: "button" })).toMatchObject(refusal("role takes either name"));
  expect(await tool("page.read").run({ tabId: 7, query: "" })).toMatchObject(refusal("query must be a non-empty string"));
  expect(await tool("page.read").run({ tabId: 7, all: true })).toMatchObject(refusal("all and nth take a selector"));
  expect(await tool("page.read").run({ tabId: 7, selector: "a", all: true, nth: 0 })).toMatchObject(refusal("only one of them"));
  expect(await tool("page.read").run({ tabId: 7, selector: "a", nth: -1 })).toMatchObject(refusal("nth must be an integer"));
  expect(await tool("page.read").run({ tabId: 7, includeHidden: "yes" })).toMatchObject(refusal("includeHidden must be a boolean"));
  // A valid query locator passes argument checks and reaches the site gate.
  expect(await tool("page.input").run({ tabId: 7, action: "click", query: "Send" })).toMatchObject({ code: "permission_missing" });
  expect(await tool("page.act").run({ tabId: 7, action: "click", role: "button", query: "Send" })).toMatchObject({ code: "permission_missing" });
});

it("requestAccess with urls makes one group the user approves with one click and one browser prompt", async () =>
{
  const request = pageTools.find(tool => tool.id === "page.requestAccess")!;
  const status = pageTools.find(tool => tool.id === "page.accessStatus")!;
  const urls = ["https://support.example/doc", "https://editor.example/frame?x=1", "https://support.example/other"];
  const requested = await request.run({ urls }, [], { caller: "agent" });
  expect(requested).toMatchObject({ ok: true, value: { sites: [{ origin: "https://support.example", status: "pending_approval" }, { origin: "https://editor.example", status: "pending_approval" }] } });
  const stored = await new SiteAccess().read();
  expect(stored).toHaveLength(2);
  expect(stored[0].group).toBeDefined();
  expect(stored[1].group).toBe(stored[0].group);
  expect(await request.run({ urls: ["https://a.example", "ftp://b.example"] })).toMatchObject({ code: "tool_args_invalid", message: expect.stringContaining("urls[1]") as unknown });
  expect(await request.run({ urls: Array.from({ length: 11 }, (_, index) => `https://s${index}.example`) })).toMatchObject({ code: "tool_args_invalid" });
  expect(await request.run({ urls, url: urls[0] })).toMatchObject({ code: "tool_args_invalid" });
  const { document, dom } = page("<div id=\"panel\"></div><p id=\"message\"></p>");
  const runtime = { sendMessage: vi.fn(siteAccessMessage) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  await mountSiteAccess(document, document.getElementById("panel")!, runtime, chrome.permissions, "waiting");
  const panel = document.getElementById("panel")!;
  expect(panel.querySelectorAll(".waiting-row")).toHaveLength(1);
  expect(panel.textContent).toContain("Site access · 2 sites");
  expect(panel.textContent).toContain("Asked by agent");
  expect([...panel.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Deny", "Deny", "Deny", "Approve all 2"]);
  [...panel.querySelectorAll("button")].find(button => button.textContent === "Approve all 2")!.click();
  expect(chrome.permissions.request).toHaveBeenCalledOnce();
  expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ["https://support.example/*", "https://editor.example/*"] });
  await vi.waitFor(async () => expect((await new SiteAccess().read()).map(site => site.status)).toEqual(["approved", "approved"]));
  expect(await status.run({ urls })).toMatchObject({ ok: true, value: { sites: [{ status: "approved" }, { status: "approved" }] } });
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
});

it("settings table names the other sites of a group, and a declined prompt denies every site of the click, also one whose host Chrome holds", async () =>
{
  await pageTools.find(tool => tool.id === "page.requestAccess")!.run({ urls: ["https://support.example", "https://editor.example"] }, [], { caller: "agent" });
  // A tool host or a removed site leaves Chrome's host permission behind without a Page control grant.
  permitted.add(hostPattern("https://editor.example"));
  vi.mocked(chrome.permissions.request).mockImplementationOnce(() => Promise.resolve(false));
  const { document, dom } = page("<div id=\"panel\"></div><p id=\"message\"></p>");
  const runtime = { sendMessage: vi.fn(siteAccessMessage) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  await mountSiteAccess(document, document.getElementById("panel")!, runtime, chrome.permissions);
  expect([...document.querySelectorAll("tbody tr:first-child button")].map(button => button.textContent)).toEqual(["Deny", "Approve", "Approve all 2"]);
  expect(document.querySelector("tbody tr:first-child td")!.textContent).toBe("https://support.exampleAsked together with https://editor.example");
  [...document.querySelectorAll<HTMLButtonElement>("tbody tr:first-child button")].find(button => button.textContent === "Approve all 2")!.click();
  await vi.waitFor(async () => expect((await new SiteAccess().read()).map(site => site.status)).toEqual(["denied", "denied"]));
  expect(document.getElementById("message")!.textContent).toContain("declined");
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
});

it("a group row of the popup lets the user deny one site and approve the rest with one prompt", async () =>
{
  await pageTools.find(tool => tool.id === "page.requestAccess")!.run({ urls: ["https://support.example", "https://editor.example", "https://ads.example"] }, [], { caller: "agent" });
  const { document, dom } = page("<div id=\"panel\"></div><p id=\"message\"></p>");
  const runtime = { sendMessage: vi.fn(siteAccessMessage) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  await mountSiteAccess(document, document.getElementById("panel")!, runtime, chrome.permissions, "waiting");
  const panel = document.getElementById("panel")!;
  const ads = [...panel.querySelectorAll(".waiting-row div")].find(line => line.textContent?.startsWith("https://ads.example"))!;
  ads.querySelector("button")!.click();
  await vi.waitFor(() => expect(panel.textContent).toContain("Approve all 2"));
  expect(panel.textContent).not.toContain("https://ads.example");
  [...panel.querySelectorAll("button")].find(button => button.textContent === "Approve all 2")!.click();
  expect(chrome.permissions.request).toHaveBeenCalledWith({ origins: ["https://support.example/*", "https://editor.example/*"] });
  await vi.waitFor(async () => expect((await new SiteAccess().read()).map(site => site.status)).toEqual(["approved", "approved", "denied"]));
  dom.window.dispatchEvent(new dom.window.Event("pagehide"));
});
