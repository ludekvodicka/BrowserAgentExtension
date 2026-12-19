import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDispatcher } from "../src/dispatcher.ts";
import { ProfileState } from "../src/profileState.ts";
import { RequestLog } from "../src/requestLog.ts";
import { DebuggerSessions, debuggerSessions } from "../src/tools/page/debuggerSessions.ts";
import { frameOffset } from "../src/tools/page/frameOffsetPage.ts";
import type { FrameOffsetResult, FrameOffsetStep } from "../src/tools/page/frameOffsetPage.ts";
import { pageDocument } from "../src/tools/page/pageDocument.ts";
import type { PageCommand, PageDocumentResult } from "../src/tools/page/pageDocument.ts";
import { pageTools } from "../src/tools/page/pageTools.ts";
import { hostPattern, SiteAccess } from "../src/tools/page/siteAccess.ts";
import { setInputFiles, trustedPageTools } from "../src/tools/page/trustedTools.ts";
import { jpegSize, keyEvents, pngSize, typingSteps } from "../src/tools/page/trustedInput.ts";
import { protocolVersion } from "../../shared/protocol.ts";
import type { ToolFile } from "../../shared/protocol.ts";

type Box = { left: number; top: number; width: number; height: number };
const windows: JSDOM[] = [];
const rect = ({ left, top, width, height }: Box) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} });

// A jsdom page whose elements have the boxes given by data-box="left,top,width,height"; elementFromPoint picks the last box that holds the point.
function page(html: string, url = "https://support.example/doc")
{
  const dom = new JSDOM(html, { url, runScripts: "outside-only", pretendToBeVisual: true });
  windows.push(dom);
  const win = dom.window;
  const box = (element: Element): Box =>
  {
    const [left, top, width, height] = (element.getAttribute("data-box") ?? "0,0,0,0").split(",").map(Number);
    return { left, top, width, height };
  };
  Object.defineProperty(win.Element.prototype, "getClientRects", { value(this: Element) { return box(this).width ? [rect(box(this))] : []; } });
  Object.defineProperty(win.Element.prototype, "getBoundingClientRect", { value(this: Element) { return rect(box(this)); } });
  Object.defineProperty(win.HTMLElement.prototype, "isContentEditable", { get(this: HTMLElement) { return this.getAttribute("contenteditable") === "true"; } });
  const scrollIntoView = vi.fn();
  win.HTMLElement.prototype.scrollIntoView = scrollIntoView;
  win.document.elementFromPoint = (x: number, y: number) => [...win.document.querySelectorAll("[data-box]")].filter(element =>
  {
    const b = box(element);
    return x >= b.left && x < b.left + b.width && y >= b.top && y < b.top + b.height;
  }).at(-1) ?? null;
  const execute = win.eval(`(${pageDocument.toString()})`) as (command: PageCommand) => PageDocumentResult;
  const offset = win.eval(`(${frameOffset.toString()})`) as (step: FrameOffsetStep) => FrameOffsetResult | Promise<FrameOffsetResult>;
  // Stands in for the browser: a trusted mousemove reaches whatever element is at the point.
  const trustedMove = (x: number, y: number) =>
  {
    const pointer = (win as unknown as { __browserAgentPointer?: { listener: (event: unknown) => void } }).__browserAgentPointer;
    const hit = win.document.elementFromPoint(x, y);
    pointer?.listener({ isTrusted: true, composedPath: () => hit ? [hit] : [], target: hit });
  };
  return { dom, win, document: win.document, execute, offset, trustedMove, scrollIntoView };
}
const locate = (overrides: Partial<PageCommand> = {}): PageCommand => ({ operation: "locate", origins: ["https://support.example"], generation: "", limit: 1, prepare: "pointer", nonce: "n1", ...overrides });

let data: Record<string, unknown>;
let permitted: Set<string>;
let session: Record<string, unknown>;
let sent: { method: string; params?: Record<string, unknown>; sessionId?: string }[];
let onCommand: (method: string, params?: Record<string, unknown>) => unknown;
beforeEach(() =>
{
  data = { instanceId: "00000000-0000-4000-8000-000000000000", agentAccess: true, enabledTools: [...pageTools, ...trustedPageTools].map(tool => tool.id) };
  permitted = new Set();
  session = {};
  sent = [];
  onCommand = () => ({});
  vi.stubGlobal("chrome", {
    storage: { local: { get: vi.fn(() => Promise.resolve(structuredClone(data))), set: vi.fn((values: Record<string, unknown>) => { Object.assign(data, structuredClone(values)); return Promise.resolve(); }) },
      session: { get: vi.fn((key: string) => Promise.resolve(key in session ? { [key]: session[key] } : {})), set: vi.fn((values: Record<string, unknown>) => { Object.assign(session, values); return Promise.resolve(); }) } },
    permissions: { contains: vi.fn(({ origins }: { origins: string[] }) => Promise.resolve(origins.every(origin => permitted.has(origin)))) },
    action: { setBadgeText: vi.fn(() => Promise.resolve()), getBadgeText: vi.fn(() => Promise.resolve("")) },
    runtime: { getURL: (path: string) => `chrome-extension://fixture/${path}` },
    tabs: { get: vi.fn(() => Promise.resolve({ id: 7, windowId: 1, url: "https://support.example/doc", title: "Doc", active: true, status: "complete" })), query: vi.fn(() => Promise.resolve([])) },
    scripting: { executeScript: vi.fn() },
    debugger: { attach: vi.fn(() => Promise.resolve()), detach: vi.fn(() => Promise.resolve()),
      sendCommand: vi.fn((target: { sessionId?: string }, method: string, params?: Record<string, unknown>) =>
      {
        sent.push({ method, params, sessionId: target.sessionId });
        if (method === "Page.getLayoutMetrics")
          return Promise.resolve({ cssLayoutViewport: { clientWidth: 1000, clientHeight: 800 }, cssVisualViewport: { clientWidth: 1280, clientHeight: 720 } });
        return Promise.resolve(onCommand(method, params));
      }) },
  });
});
afterEach(async () =>
{
  windows.splice(0).forEach(dom => dom.window.close());
  await debuggerSessions.detach(7);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("turns key combinations into trusted CDP key events with modifiers held around the key", () =>
{
  expect(keyEvents("Control+Shift+E", "other")).toEqual([
    { type: "rawKeyDown", modifiers: 2, key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
    { type: "rawKeyDown", modifiers: 10, key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
    { type: "rawKeyDown", modifiers: 10, key: "E", code: "KeyE", windowsVirtualKeyCode: 69 },
    { type: "keyUp", modifiers: 10, key: "E", code: "KeyE", windowsVirtualKeyCode: 69 },
    { type: "keyUp", modifiers: 2, key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16 },
    { type: "keyUp", modifiers: 0, key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 },
  ]);
  expect(keyEvents("Enter", "other")![0]).toEqual({ type: "keyDown", modifiers: 0, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r", unmodifiedText: "\r" });
  expect(keyEvents("Shift+a", "other")![1]).toMatchObject({ type: "keyDown", key: "A", text: "A" });
  expect(keyEvents("Escape", "other")).toEqual([{ type: "rawKeyDown", modifiers: 0, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
    { type: "keyUp", modifiers: 0, key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }]);
  expect(keyEvents("Control++", "other")![1]).toMatchObject({ type: "rawKeyDown", key: "+", modifiers: 2 });
  expect(keyEvents("ř", "other")![0]).toEqual({ type: "keyDown", modifiers: 0, key: "ř", code: "", text: "ř", unmodifiedText: "ř" });
  expect(keyEvents("Meta+a", "mac")![1]).toMatchObject({ key: "a", commands: ["selectAll"] });
  expect(keyEvents("Meta+a", "other")![1]).not.toHaveProperty("commands");
  for (const bad of ["Foo", "Control+", "Control+Control+a", "Ctrl+a", "a b", ""])
    expect(keyEvents(bad, "other")).toBeNull();
});

it("types text as IME commits with a real Enter between lines", () =>
{
  const steps = typingSteps("Dobrý den\r\n\nřádek", "other");
  expect(steps.map(step => "insert" in step ? step.insert : step.keys[0].key)).toEqual(["Dobrý den", "Enter", "Enter", "řádek"]);
});

it("locates the visible centre of an element, refuses covered, disabled and off-screen elements, and scrolls only when needed", () =>
{
  const p = page(`<button data-box="10,20,100,40">Track changes</button><div data-box="300,300,50,50" id="cover-host"><button data-box="300,300,50,50">Under</button></div>
    <div data-box="300,300,50,50" id="overlay">Overlay</div><button disabled data-box="0,500,10,10">Off</button><button data-box="0,0,0,0">Gone</button><button data-box="900,700,200,200">Edge</button>`);
  expect(p.execute(locate({ locator: { selector: "button:not([disabled])" } }))).toMatchObject({ code: "locator_ambiguous" });
  expect(p.execute(locate({ locator: { role: "button", name: "Track changes" } }))).toEqual({ ok: true, status: "located", point: { x: 60, y: 40 }, hidden: false, url: "https://support.example/doc", target: "button \"Track changes\"" });
  expect(p.scrollIntoView).not.toHaveBeenCalled();
  expect(p.execute(locate({ locator: { role: "button", name: "Under" } }))).toMatchObject({ code: "element_not_actionable", message: expect.stringContaining("\"Overlay\" covers button \"Under\"") as unknown });
  expect(p.execute(locate({ locator: { role: "button", name: "Off" } }))).toMatchObject({ code: "element_not_actionable", message: expect.stringContaining("disabled") as unknown });
  // The element sticks out of the 1024x768 jsdom viewport: it is scrolled to the centre and clicked in its visible part.
  expect(p.execute(locate({ locator: { role: "button", name: "Edge" } }))).toMatchObject({ ok: true, point: { x: 962, y: 734 } });
  expect(p.scrollIntoView).toHaveBeenCalledWith({ block: "center", inline: "center", behavior: "instant" });
  expect(p.execute(locate({ origins: ["https://other.example"], locator: { role: "button", name: "Edge" } }))).toMatchObject({ code: "permission_missing" });
});

it("verifies that the trusted pointer reached the element and ignores untrusted events", () =>
{
  const p = page("<span data-box=\"0,0,200,100\" id=\"menu\"><button data-box=\"10,10,80,30\">Open<b data-box=\"20,15,10,10\">icon</b></button></span>");
  expect(p.execute(locate({ locator: { role: "button", name: "Openicon" } }))).toMatchObject({ point: { x: 50, y: 25 } });
  p.document.querySelector("button")!.dispatchEvent(new p.win.MouseEvent("mousemove", { bubbles: true }));
  expect(p.execute({ ...locate(), operation: "verify" })).toMatchObject({ code: "element_not_actionable", message: expect.stringContaining("No trusted pointer event") as unknown });
  p.trustedMove(150, 80);
  expect(p.execute({ ...locate(), operation: "verify" })).toMatchObject({ message: expect.stringContaining("reached span \"") as unknown });
  p.trustedMove(25, 20);
  expect(p.execute({ ...locate(), operation: "verify", nonce: "other" })).toMatchObject({ message: expect.stringContaining("missing") as unknown });
  expect(p.execute({ ...locate(), operation: "verify" })).toEqual({ ok: true, status: "hit" });
});

it("focuses or selects an element before keyboard input and refuses elements without focus", () =>
{
  const p = page("<input data-box=\"0,0,100,20\" value=\"old text\"><div data-box=\"0,30,100,20\" contenteditable=\"true\">old</div><div data-box=\"0,60,100,20\" tabindex=\"-1\" role=\"note\">Note</div><span data-box=\"0,90,50,10\" role=\"button\">Plain</span>");
  expect(p.execute(locate({ prepare: "select", locator: { selector: "input" } }))).toEqual({ ok: true, status: "focused", hidden: false });
  const input = p.document.querySelector("input")!;
  expect([p.document.activeElement, input.selectionStart, input.selectionEnd]).toEqual([input, 0, 8]);
  expect(p.execute(locate({ prepare: "select", locator: { selector: "[contenteditable]" } }))).toMatchObject({ ok: true });
  expect(p.win.getSelection()!.toString()).toBe("old");
  expect(p.execute(locate({ prepare: "select", locator: { selector: "[role=note]" } }))).toMatchObject({ message: expect.stringContaining("fill needs") as unknown });
  expect(p.execute(locate({ prepare: "focus", locator: { selector: "span" } }))).toMatchObject({ message: expect.stringContaining("does not take keyboard focus") as unknown });
});

it("adds each frame's content box, border, padding and scale while the point travels to the top page", async () =>
{
  const p = page("<iframe data-box=\"100,50,400,300\" style=\"padding: 5px 0 0 7px\"></iframe><iframe data-box=\"0,0,10,10\"></iframe>");
  const [frame, other] = [...p.document.querySelectorAll("iframe")];
  Object.defineProperty(frame, "clientLeft", { value: 2 });
  Object.defineProperty(frame, "clientTop", { value: 3 });
  Object.defineProperty(frame, "offsetWidth", { value: 200 });
  Object.defineProperty(frame, "offsetHeight", { value: 150 });
  const origins = ["https://support.example"];
  expect(p.offset({ phase: "listen", nonce: "n1", origins: ["https://other.example"] })).toMatchObject({ ok: false });
  expect(p.offset({ phase: "listen", nonce: "n1", origins })).toEqual({ ok: true });
  const send = (source: Window | null, payload: Record<string, unknown>) =>
    p.win.dispatchEvent(new p.win.MessageEvent("message", { data: payload, source: source as never }));
  send(frame.contentWindow, { browserAgentFrame: "wrong", x: 1, y: 1 });
  send(null, { browserAgentFrame: "n1", x: 1, y: 1 });
  send(frame.contentWindow, { browserAgentFrame: "n1", x: "1", y: 1 });
  expect(await p.offset({ phase: "result", nonce: "n1", origins, waitMs: 30 })).toMatchObject({ ok: false, message: expect.stringContaining("approved site") as unknown });
  void p.offset({ phase: "listen", nonce: "n2", origins });
  send(frame.contentWindow, { browserAgentFrame: "n2", x: 10, y: 20 });
  send(other.contentWindow, { browserAgentFrame: "n2", x: 0, y: 0 });
  // The iframe is drawn at twice its layout size: 100 + (2 + 7 + 10) * 2, 50 + (3 + 5 + 20) * 2.
  expect(await p.offset({ phase: "result", nonce: "n2", origins })).toEqual({ ok: true, point: { x: 138, y: 106 } });
  expect(p.offset({ phase: "post", nonce: "n2", origins, point: { x: 1, y: 1 } })).toMatchObject({ ok: false });
});

it("relays the point from a middle frame to its parent", () =>
{
  const p = page("<iframe data-box=\"0,0,500,500\"></iframe>");
  const middle = p.document.querySelector("iframe")!.contentWindow!;
  const inner = middle.document.createElement("iframe");
  middle.document.body.append(inner);
  Object.defineProperty(inner, "getBoundingClientRect", { value: () => rect({ left: 30, top: 40, width: 100, height: 100 }) });
  Object.defineProperty(inner, "offsetWidth", { value: 100 });
  Object.defineProperty(inner, "offsetHeight", { value: 100 });
  const offset = (middle as unknown as { eval(code: string): (step: FrameOffsetStep) => FrameOffsetResult }).eval(`(${frameOffset.toString()})`);
  const posted = vi.spyOn(middle.parent, "postMessage").mockImplementation(() => {});
  expect(offset({ phase: "listen", nonce: "n3", origins: [middle.origin] })).toEqual({ ok: true });
  middle.dispatchEvent(new p.win.MessageEvent("message", { data: { browserAgentFrame: "n3", x: 5, y: 6 }, source: inner.contentWindow as never }));
  expect(posted).toHaveBeenCalledWith({ browserAgentFrame: "n3", x: 35, y: 46 }, "*");
});

it("keeps one debugger session for a burst, detaches when idle, and waits until the debugging bar stops resizing the page", async () =>
{
  const heights = [800, 760, 760];
  const api = { attach: vi.fn(() => Promise.resolve()), detach: vi.fn(() => Promise.resolve()),
    sendCommand: vi.fn((_target: unknown, method: string) => Promise.resolve(method === "Page.getLayoutMetrics" ? { cssLayoutViewport: { clientWidth: 1000, clientHeight: heights.shift() ?? 760 } } : { value: method })) };
  const sessions = new DebuggerSessions(() => api, () => chrome.storage.session, { idleMs: 40, settleMs: 0, pollMs: 0 });
  expect(sessions.state()).toEqual({ tabs: 0, idleUntil: null });
  expect(await sessions.run(7, send =>
  {
    expect(sessions.state()).toEqual({ tabs: 1, idleUntil: null });
    return send("Input.insertText", { text: "a" });
  })).toEqual({ value: "Input.insertText" });
  expect(sessions.state()).toEqual({ tabs: 1, idleUntil: expect.any(Number) as unknown });
  expect(sessions.state().idleUntil! - Date.now()).toBeLessThanOrEqual(40);
  expect(api.sendCommand.mock.calls.filter(call => call[1] === "Page.getLayoutMetrics")).toHaveLength(3);
  await sessions.run(7, () => Promise.resolve("second"));
  expect(api.attach).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(api.detach).toHaveBeenCalledWith({ tabId: 7 }));
  expect(sessions.state()).toEqual({ tabs: 0, idleUntil: null });
  await sessions.run(7, () => Promise.resolve("third"));
  expect(api.attach).toHaveBeenCalledTimes(2);
  await sessions.detach(7);
});

it("refuses when DevTools holds the tab, reattaches its own stale session, and reports a closed tab", async () =>
{
  const api = { attach: vi.fn(), detach: vi.fn(), sendCommand: vi.fn(() => Promise.resolve({ cssLayoutViewport: { clientWidth: 1, clientHeight: 1 } })) };
  const sessions = new DebuggerSessions(() => api, () => chrome.storage.session, { settleMs: 0, pollMs: 0 });
  api.attach.mockRejectedValueOnce(new Error("Another debugger is already attached to the tab with id: 7.")).mockResolvedValueOnce(undefined);
  api.detach.mockRejectedValueOnce(new Error("Debugger is not attached to the tab with id: 7."));
  expect(await sessions.run(7, () => Promise.resolve("never"))).toMatchObject({ ok: false, code: "tool_denied", message: expect.stringContaining("DevTools") as unknown });
  api.attach.mockReset().mockRejectedValueOnce(new Error("Another debugger is already attached to the tab with id: 7.")).mockResolvedValue(undefined);
  api.detach.mockReset().mockResolvedValue(undefined);
  expect(await sessions.run(7, () => Promise.resolve("reattached"))).toBe("reattached");
  expect(api.attach).toHaveBeenCalledTimes(2);
  await sessions.detach(7);
  api.attach.mockRejectedValueOnce(new Error("No tab with given id 7."));
  expect(await sessions.run(7, () => Promise.resolve("never"))).toMatchObject({ code: "tab_missing" });
  api.sendCommand.mockImplementation(() =>
  {
    sessions.detached({ tabId: 7 }, "target_closed");
    return Promise.reject(new Error("Detached while handling command."));
  });
  expect(await sessions.run(7, send => send("Input.insertText"))).toMatchObject({ code: "tab_missing" });
});

it("respects Cancel on the debugging bar: the operation stops and the tab is refused for ten minutes", async () =>
{
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-27T10:00:00Z"));
  const api = { attach: vi.fn(() => Promise.resolve()), detach: vi.fn(() => Promise.resolve()), sendCommand: vi.fn((_target: unknown, method: string) =>
  {
    if (method === "Page.getLayoutMetrics")
      return Promise.resolve({ cssLayoutViewport: { clientWidth: 1, clientHeight: 1 } });
    sessions.detached({ tabId: 7 }, "canceled_by_user");
    return Promise.reject(new Error("Debugger is not attached."));
  }) };
  const sessions = new DebuggerSessions(() => api, () => chrome.storage.session, { settleMs: 0, pollMs: 0 });
  expect(await sessions.run(7, send => send("Input.dispatchMouseEvent"))).toMatchObject({ code: "tool_denied", message: expect.stringContaining("stopped the debugger") as unknown });
  await vi.waitFor(() => expect(session["debuggerStopped:7"]).toBeGreaterThanOrEqual(Date.parse("2026-11-27T10:00:00Z")));
  expect(await sessions.run(7, () => Promise.resolve("never"))).toMatchObject({ code: "tool_denied", message: expect.stringContaining("10 minutes") as unknown });
  expect(api.attach).toHaveBeenCalledOnce();
  vi.setSystemTime(new Date("2026-11-27T10:10:01Z"));
  expect(await sessions.run(7, () => Promise.resolve("again"))).toBe("again");
  await sessions.detach(7);
});

async function setupDispatch(frames: Record<number, ReturnType<typeof page>>)
{
  const access = new SiteAccess();
  for (const origin of new Set(Object.values(frames).map(frame => frame.win.origin)))
  {
    permitted.add(hostPattern(origin));
    await access.beginApproval(origin, null);
  }
  vi.mocked(chrome.scripting.executeScript).mockImplementation(((injection: { func: { name: string }; args: unknown[]; target: { allFrames?: boolean; documentIds?: string[]; frameIds?: number[] } }) =>
  {
    const ids = injection.target.allFrames ? Object.keys(frames).map(Number) : injection.target.documentIds ? [Number(injection.target.documentIds[0].slice(3))] : injection.target.frameIds!;
    return Promise.resolve(ids.map(frameId =>
    {
      const frame = frames[frameId];
      const step = injection.args[0] as FrameOffsetStep;
      const result: unknown = injection.func.name === "frameOffset"
        ? step.phase === "result" ? { ok: true, point: { x: 400, y: 300 } }
          : step.phase === "where" ? frameId === 1 ? { ok: true, point: { x: 50, y: 40 } } : { ok: true, forwarded: true }
          : { ok: true }
        : frame.execute(injection.args[0] as PageCommand);
      return { frameId, documentId: `doc${frameId}`, result };
    }));
  }) as unknown as typeof chrome.scripting.executeScript);
  const storage = chrome.storage.local;
  const log = new RequestLog(storage);
  const dispatch = createDispatcher(new ProfileState(storage), log, [...pageTools, ...trustedPageTools], chrome.permissions, chrome.action, "0.7.0");
  const call = (tool: string, args: unknown, files?: ToolFile[]) => dispatch({ id: "test", protocolVersion, op: "call", caller: "tester", tool, args, ...(files ? { files } : {}) });
  const snapshot = await call("page.snapshot", { tabId: 7 });
  return { call, log, refs: snapshot.ok && "value" in snapshot ? (snapshot.value as { elements: { ref: string; role: string; name: string }[] }).elements : [] };
}

it("clicks a ref with trusted mouse events after the pointer check, and refuses without pressing when the check fails", async () =>
{
  const top = page("<button data-box=\"10,20,100,40\">Review</button><button data-box=\"10,100,100,40\">Track changes</button><div data-box=\"10,300,100,40\">Overlay</div>");
  const { call, refs } = await setupDispatch({ 0: top });
  onCommand = (method, params) =>
  {
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      top.trustedMove(params.x as number, params.y as number);
    return {};
  };
  const review = refs.find(element => element.name === "Review")!;
  expect(await call("page.input", { tabId: 7, ref: review.ref, action: "click", clickCount: 2 })).toMatchObject({ ok: true,
    value: { status: "acted", trusted: true, tabId: 7, frameId: 0, action: "click", point: { x: 60, y: 40 } } });
  expect(sent.filter(item => item.method === "Input.dispatchMouseEvent").map(item => [item.params!.type, item.params!.x, item.params!.clickCount ?? 0])).toEqual([
    ["mouseMoved", 61, 0], ["mouseMoved", 60, 0], ["mousePressed", 60, 1], ["mouseReleased", 60, 1], ["mousePressed", 60, 2], ["mouseReleased", 60, 2]]);
  sent = [];
  // The overlay moves over the button after it was located: the trusted move reaches the overlay, so nothing is pressed.
  onCommand = (method, params) =>
  {
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
    {
      top.document.querySelector("div")!.setAttribute("data-box", "10,100,100,40");
      top.trustedMove(params.x as number, params.y as number);
    }
    return {};
  };
  expect(await call("page.input", { tabId: 7, selector: "button:nth-of-type(2)", action: "click" })).toMatchObject({ ok: false, code: "element_not_actionable",
    message: expect.stringContaining("reached div \"Overlay\" instead of button \"Track changes\"") as unknown });
  expect(sent.some(item => item.params?.type === "mousePressed")).toBe(false);
});

it("clicks inside a granted cross-origin frame at its top-page point and refuses an ungranted frame", async () =>
{
  const top = page("<iframe data-box=\"0,0,800,600\"></iframe>");
  const frame = page("<button data-box=\"40,30,20,20\">Mode</button>", "https://editor.example/doc");
  const { call, refs } = await setupDispatch({ 0: top, 1: frame });
  onCommand = (method, params) =>
  {
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      frame.trustedMove(50, 40);
    return {};
  };
  const mode = refs.find(element => element.name === "Mode")!;
  expect(await call("page.input", { tabId: 7, ref: mode.ref, action: "hover" })).toMatchObject({ ok: true, value: { frameId: 1, point: { x: 400, y: 300 } } });
  expect(sent.filter(item => item.method === "Input.dispatchMouseEvent").map(item => item.params!.type)).toEqual(["mouseMoved", "mouseMoved"]);
  await new SiteAccess().remove("https://editor.example");
  expect(await call("page.input", { tabId: 7, ref: mode.ref, action: "click" })).toMatchObject({ code: "permission_missing" });
});

it("types at the focus, presses shortcuts, fills a field and scrolls, all as trusted CDP input", async () =>
{
  const top = page("<textarea data-box=\"0,0,300,100\">old</textarea>");
  const { call, refs, log } = await setupDispatch({ 0: top });
  expect(await call("page.input", { tabId: 7, action: "type", text: "Ahoj\nsvěte" })).toMatchObject({ ok: true, value: { action: "type" } });
  expect(sent.filter(item => item.method.startsWith("Input.")).map(item => item.method === "Input.insertText" ? item.params!.text : `${String(item.params!.type)} ${String(item.params!.key)}`))
    .toEqual(["Ahoj", "keyDown Enter", "keyUp Enter", "světe"]);
  sent = [];
  expect(await call("page.input", { tabId: 7, action: "press", key: "Control+Shift+E" })).toMatchObject({ ok: true });
  expect(sent.filter(item => item.method === "Input.dispatchKeyEvent")).toHaveLength(6);
  sent = [];
  expect(await call("page.input", { tabId: 7, action: "press", key: "ArrowLeft", repeat: 3 })).toMatchObject({ ok: true });
  expect(sent.filter(item => item.method === "Input.dispatchKeyEvent")).toHaveLength(6);
  sent = [];
  expect(await call("page.input", { tabId: 7, ref: refs[0].ref, action: "fill", text: "Secret draft" })).toMatchObject({ ok: true });
  expect(top.document.activeElement).toBe(top.document.querySelector("textarea"));
  expect(sent.filter(item => item.method === "Input.dispatchKeyEvent").map(item => item.params!.key)).toContain("Backspace");
  expect(sent.filter(item => item.method === "Input.insertText").map(item => item.params!.text)).toEqual(["Secret draft"]);
  sent = [];
  expect(await call("page.input", { tabId: 7, action: "scroll", y: 300 })).toMatchObject({ ok: true });
  expect(sent.find(item => item.method === "Input.dispatchMouseEvent")!.params).toMatchObject({ type: "mouseWheel", x: 500, y: 400, deltaY: 300 });
  expect(JSON.stringify(await log.read())).not.toContain("Secret draft");
});

it("runs a batch of trusted steps in one session and stops on the first failing step", async () =>
{
  const top = page("<button data-box=\"10,20,100,40\">Open</button><div role=\"textbox\" data-box=\"10,80,200,30\"><input data-box=\"10,80,200,30\" value=\"old\"></div>");
  const { call, refs } = await setupDispatch({ 0: top });
  onCommand = (method, params) =>
  {
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      top.trustedMove(params.x as number, params.y as number);
    return {};
  };
  const open = refs.find(element => element.name === "Open")!;
  const box = refs.find(element => element.role === "textbox")!;
  expect(await call("page.input", { tabId: 7, steps: [
    { action: "click", ref: open.ref },
    { action: "wait", ms: 5 },
    { action: "fill", ref: box.ref, text: "fresh" },
    { action: "press", key: "Tab", repeat: 2 },
  ] })).toMatchObject({ ok: true, value: { action: "steps", count: 4, results: [
    { action: "click", target: "button \"Open\"" },
    { action: "wait", ms: 5 },
    { action: "fill", frameId: 0 },
    { action: "press" },
  ] } });
  expect(chrome.debugger.attach).toHaveBeenCalledOnce();
  expect(await call("page.input", { tabId: 7, steps: [
    { action: "press", key: "Escape" },
    { action: "click", selector: "#missing" },
    { action: "type", text: "never" },
  ] })).toMatchObject({ ok: false, code: "locator_not_found", message: expect.stringContaining("Step 2/3 (click) failed:") as unknown });
});

it.each([
  [{ tabId: 7, action: "submit" }, "Unknown action"],
  [{ tabId: 7, action: "click" }, "needs a ref"],
  [{ tabId: 7, action: "click", selector: "button", button: "back" }, "left, right or middle"],
  [{ tabId: 7, action: "click", selector: "button", clickCount: 4 }, "clickCount"],
  [{ tabId: 7, action: "click", selector: "button", text: "x" }, "Unknown argument"],
  [{ tabId: 7, action: "type", text: "" }, "not empty"],
  [{ tabId: 7, action: "press", key: "Ctrl+a" }, "press requires"],
  [{ tabId: 7, action: "press", key: "Enter", frameId: 1 }, "frameId selects"],
  [{ tabId: 7, action: "scroll" }, "wheel offsets"],
  [{ tabId: 7, action: "click", at: { x: 1, y: 2 }, selector: "button" }, "either a locator or at"],
  [{ tabId: 7, action: "click", at: { x: -1, y: 2 } }, "CSS pixels"],
  [{ tabId: 7, action: "click", at: { x: 1, y: 2, z: 3 } }, "CSS pixels"],
  [{ tabId: 7, action: "type", text: "x", at: { x: 1, y: 2 } }, "Unknown argument"],
  [{ tabId: 7, action: "press", key: "Tab", repeat: 0 }, "repeat"],
  [{ tabId: 7, action: "press", key: "Tab", repeat: 101 }, "repeat"],
  [{ tabId: 7, steps: [] }, "non-empty array"],
  [{ tabId: 7, steps: [{ action: "press", key: "Escape" }], action: "press" }, "either steps or a single action"],
  [{ tabId: 7, steps: [{ action: "wait", ms: 6000 }, { action: "wait", ms: 5000 }] }, "Total wait time"],
  [{ tabId: 7, action: "upload" }, "upload needs a ref"],
  [{ tabId: 7, action: "upload", selector: "input" }, "pass each with --file"],
  [{ tabId: 7, action: "upload", selector: "input", clickCount: 2 }, "Unknown argument"],
  [{ tabId: 7, steps: [{ action: "upload", selector: "input" }] }, "not inside steps"],
])("refuses page.input arguments %j", async (args, message) =>
{
  expect(await trustedPageTools[0].run(args)).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(chrome.debugger.attach).not.toHaveBeenCalled();
});

it("keeps the trusted tools behind their own switch and the site grant", async () =>
{
  data.enabledTools = pageTools.map(tool => tool.id);
  const dispatch = createDispatcher(new ProfileState(chrome.storage.local), new RequestLog(chrome.storage.local), [...pageTools, ...trustedPageTools], chrome.permissions, chrome.action, "0.7.0");
  const call = (tool: string) => dispatch({ id: "test", protocolVersion, op: "call", caller: "tester", tool, args: { tabId: 7, action: "press", key: "Escape" } });
  expect(await call("page.input")).toMatchObject({ code: "tool_denied" });
  data.enabledTools = trustedPageTools.map(tool => tool.id);
  expect(await call("page.input")).toMatchObject({ code: "permission_missing" });
  expect(chrome.debugger.attach).not.toHaveBeenCalled();
});

// A JPEG header: start of image, an APP0 segment, then the start of frame with height 1440 and width 2560.
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x05, 0xa0, 0x0a, 0x00, 0x03, 0x01, 0x22, 0x00]).toString("base64");
// A PNG signature + IHDR chunk with width 400 (0x0190) and height 200 (0x00c8).
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x01, 0x90, 0x00, 0x00, 0x00, 0xc8]).toString("base64");

it("reads the pixel size of a JPEG and a PNG from their headers", () =>
{
  expect(jpegSize(jpeg)).toEqual({ width: 2560, height: 1440 });
  expect(jpegSize(Buffer.from("not a jpeg").toString("base64"))).toBeNull();
  expect(pngSize(png)).toEqual({ width: 400, height: 200 });
  expect(pngSize(Buffer.from("not a png").toString("base64"))).toBeNull();
});

it("sends pointer input straight to a cross-origin frame's own debugger target, and clicks a point of the visible page", async () =>
{
  const top = page("<iframe data-box=\"0,0,800,600\"></iframe>");
  const frame = page("<button data-box=\"40,30,20,20\">Mode</button>", "https://editor.example/doc");
  const { call, refs } = await setupDispatch({ 0: top, 1: frame });
  onCommand = (method, params) =>
  {
    if (method === "Target.setAutoAttach" && !sent.at(-1)!.sessionId)
      debuggerSessions.event({ tabId: 7 }, "Target.attachedToTarget", { sessionId: "S1", targetInfo: { targetId: "T1", type: "iframe", url: "https://editor.example/doc" } });
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      // The page route gets top-page coordinates; the frame sits at 350,260 of the page in this fixture.
      frame.trustedMove((params.x as number) - (sent.at(-1)!.sessionId ? 0 : 350), (params.y as number) - (sent.at(-1)!.sessionId ? 0 : 260));
    return {};
  };
  const mode = refs.find(element => element.name === "Mode")!;
  expect(await call("page.input", { tabId: 7, ref: mode.ref, action: "click" })).toMatchObject({ ok: true,
    value: { frameId: 1, route: "frame", target: "button \"Mode\"", point: { x: 400, y: 300 } } });
  const mouse = sent.filter(item => item.method === "Input.dispatchMouseEvent");
  expect(mouse.map(item => [item.params!.type, item.params!.x, item.params!.y, item.sessionId])).toEqual([
    ["mouseMoved", 51, 40, "S1"], ["mouseMoved", 50, 40, "S1"], ["mousePressed", 50, 40, "S1"], ["mouseReleased", 50, 40, "S1"]]);
  sent = [];
  expect(await call("page.input", { tabId: 7, action: "click", at: { x: 400, y: 300 } })).toMatchObject({ ok: true,
    value: { frameId: 1, route: "frame", target: "button \"Mode\"", point: { x: 400, y: 300 } } });
  expect(sent.filter(item => item.params?.type === "mousePressed").map(item => [item.params!.x, item.params!.y, item.sessionId])).toEqual([[50, 40, "S1"]]);
  debuggerSessions.event({ tabId: 7 }, "Target.detachedFromTarget", { sessionId: "S1" });
  sent = [];
  expect(await call("page.input", { tabId: 7, ref: mode.ref, action: "hover" })).toMatchObject({ ok: true, value: { route: "page", point: { x: 400, y: 300 } } });
  expect(sent.find(item => item.method === "Page.captureScreenshot")!.params).toMatchObject({ clip: { width: 1, height: 1 } });
  expect(await call("page.input", { tabId: 7, action: "click", at: { x: 1200, y: 10 } })).toMatchObject({ code: "element_not_actionable", message: expect.stringContaining("outside the visible page") as unknown });
});

it("captures an approved page through the debugger into a sensitive value and discards it when the page changed", async () =>
{
  const capture = trustedPageTools.find(tool => tool.id === "page.capture")!;
  expect(capture.sensitive).toBe(true);
  permitted.add(hostPattern("https://support.example"));
  await new SiteAccess().beginApproval("https://support.example", null);
  onCommand = method => method === "Page.captureScreenshot" ? { data: jpeg } : {};
  expect(await capture.run({ tabId: 7, quality: 50 })).toEqual({ ok: true, value: { status: "captured", tabId: 7, mimeType: "image/jpeg", dataUrl: `data:image/jpeg;base64,${jpeg}`,
    viewport: { width: 1280, height: 720 }, image: { width: 2560, height: 1440 }, scale: 2 } });
  expect(sent.find(item => item.method === "Page.captureScreenshot")!.params).toEqual({ format: "jpeg", quality: 50, captureBeyondViewport: false });
  const get = chrome.tabs.get as unknown as ReturnType<typeof vi.fn>;
  get.mockResolvedValueOnce({ id: 7, windowId: 1, url: "https://support.example/doc", active: false, status: "complete" })
    .mockResolvedValueOnce({ id: 7, url: "https://support.example/other" });
  expect(await capture.run({ tabId: 7 })).toMatchObject({ code: "tab_not_ready", message: expect.stringContaining("discarded") as unknown });
  onCommand = method => method === "Page.captureScreenshot" ? { data: "A".repeat(800_000) } : {};
  expect(await capture.run({ tabId: 7 })).toMatchObject({ code: "result_too_large" });
  onCommand = method => method === "Page.captureScreenshot" ? { data: png } : {};
  sent = [];
  expect(await capture.run({ tabId: 7, format: "png", clip: { x: 10, y: 20, width: 200, height: 100 } })).toEqual({
    ok: true, value: { status: "captured", tabId: 7, mimeType: "image/png", dataUrl: `data:image/png;base64,${png}`,
      viewport: { width: 1280, height: 720 }, clip: { x: 10, y: 20, width: 200, height: 100 }, image: { width: 400, height: 200 }, scale: 2 },
  });
  expect(sent.find(item => item.method === "Page.captureScreenshot")!.params)
    .toEqual({ format: "png", captureBeyondViewport: false, clip: { x: 10, y: 20, width: 200, height: 100, scale: 1 } });
  expect(await capture.run({ tabId: 7, quality: 0 })).toMatchObject({ code: "tool_args_invalid" });
  expect(await capture.run({ tabId: 7, format: "png", quality: 80 })).toMatchObject({ code: "tool_args_invalid" });
  expect(await capture.run({ tabId: 7, clip: { x: -1, y: 0, width: 10, height: 10 } })).toMatchObject({ code: "tool_args_invalid" });
});

it("reports a hidden tab, and activate brings the tab to the front before acting", async () =>
{
  const top = page("<button data-box=\"10,20,100,40\">Review</button>");
  Object.defineProperty(top.document, "visibilityState", { value: "hidden" });
  const { call, refs } = await setupDispatch({ 0: top });
  onCommand = (method, params) =>
  {
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      top.trustedMove(params.x as number, params.y as number);
    return {};
  };
  vi.stubGlobal("chrome", { ...chrome, tabs: { ...chrome.tabs, update: vi.fn(() => Promise.resolve({})),
    get: vi.fn(() => Promise.resolve({ id: 7, windowId: 1, url: "https://support.example/doc", title: "Doc", active: false, status: "complete" })) } });
  expect(await call("page.input", { tabId: 7, ref: refs[0].ref, action: "hover" })).toMatchObject({ ok: true, value: { hidden: true, note: expect.stringContaining("activate:true") as unknown } });
  expect(chrome.tabs.update).not.toHaveBeenCalled();
  expect(await call("page.input", { tabId: 7, ref: refs[0].ref, action: "click", activate: true })).toMatchObject({ ok: true });
  expect(chrome.tabs.update).toHaveBeenCalledWith(7, { active: true });
  expect(await call("page.input", { tabId: 7, action: "press", key: "Escape", activate: "yes" })).toMatchObject({ code: "tool_args_invalid" });
});

it("treats visibility as the element's own computed value and sees through display:contents portal wrappers", () =>
{
  const p = page(`<div style="visibility:hidden" data-box="0,0,300,300"><div role="menu" style="visibility:visible" data-box="10,10,100,90">
    <div role="menuitemradio" data-box="10,10,100,30">Off</div><div role="menuitemradio" data-box="10,40,100,30">Just Mine</div></div>
    <button data-box="200,10,50,20">Inherited hidden</button></div><div id="portal" style="display:contents"><button data-box="0,400,80,20">In portal</button></div>`);
  const snapshot = p.execute({ operation: "snapshot", origins: ["https://support.example"], generation: "g", limit: 50 });
  expect(snapshot.ok && snapshot.elements!.map(element => `${element.role}:${element.name}`)).toEqual(["menu:OffJust Mine", "menuitemradio:Off", "menuitemradio:Just Mine", "button:In portal"]);
  expect(p.execute({ operation: "read", origins: ["https://support.example"], generation: "", limit: 100, locator: { selector: "#portal" } })).toMatchObject({ ok: true, content: "In portal" });
});

it("locates the element drawn at a point even when it is hidden from assistive technology", () =>
{
  const p = page("<div aria-hidden=\"true\" data-box=\"0,0,400,300\"><span data-box=\"20,20,200,20\">Paragraph text</span></div>");
  expect(p.execute(locate({ at: { x: 30, y: 25 } }))).toMatchObject({ ok: true, point: { x: 30, y: 25 }, target: "span \"Paragraph text\"" });
  expect(p.execute(locate({ at: { x: 900, y: 700 } }))).toMatchObject({ code: "locator_not_found", message: expect.stringContaining("Nothing is drawn") as unknown });
});

const fileOf = (name: string, text: string): ToolFile => ({ name, data: Buffer.from(text).toString("base64") });

it("refuses files for every page.input action except upload", async () =>
{
  const run = (args: unknown, files: ToolFile[]) => trustedPageTools[0].run(args, files);
  expect(trustedPageTools[0].acceptsFiles).toBe(true);
  expect(await run({ tabId: 7, action: "click", selector: "button" }, [fileOf("a.txt", "a")])).toMatchObject({ code: "tool_args_invalid", message: expect.stringContaining("Only the upload action takes files") as unknown });
  expect(await run({ tabId: 7, steps: [{ action: "press", key: "Escape" }] }, [fileOf("a.txt", "a")])).toMatchObject({ code: "tool_args_invalid" });
  expect(chrome.debugger.attach).not.toHaveBeenCalled();
});

it("uploads the --file files into the file input that a trusted click opens, with the browser's file dialog intercepted", async () =>
{
  const top = page("<button data-box=\"10,20,100,40\">Upload</button>");
  const { call, refs, log } = await setupDispatch({ 0: top });
  const files = [fileOf("smlouva.docx", "contract body"), fileOf("příloha.pdf", "attachment body")];
  onCommand = (method, params) =>
  {
    if (method === "Target.setAutoAttach" && !sent.at(-1)!.sessionId)
      debuggerSessions.event({ tabId: 7 }, "Target.attachedToTarget", { sessionId: "S1", targetInfo: { targetId: "T1", type: "iframe", url: "https://editor.example/doc" } });
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      top.trustedMove(params.x as number, params.y as number);
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased")
      debuggerSessions.event({ tabId: 7 }, "Page.fileChooserOpened", { frameId: "F0", mode: "selectMultiple", backendNodeId: 42 });
    if (method === "Page.createIsolatedWorld")
      return { executionContextId: 5 };
    if (method === "DOM.resolveNode")
      return { object: { objectId: "O1" } };
    if (method === "Runtime.callFunctionOn")
      return { result: { value: (params!.arguments as { value: ToolFile[] }[])[0].value.map(file => file.name) } };
    return {};
  };
  const upload = refs.find(element => element.name === "Upload")!;
  expect(await call("page.input", { tabId: 7, ref: upload.ref, action: "upload" }, files)).toMatchObject({ ok: true,
    value: { status: "uploaded", trusted: true, tabId: 7, action: "upload", frameId: 0, target: "button \"Upload\"", files: ["smlouva.docx", "příloha.pdf"] } });
  const steps = sent.filter(item => !["Page.getLayoutMetrics", "Target.setAutoAttach"].includes(item.method) && item.params?.type !== "mouseMoved");
  expect(steps.map(item => [item.method, item.sessionId, item.params?.enabled ?? item.params?.type])).toEqual([
    ["Page.enable", undefined, undefined], ["Page.enable", "S1", undefined],
    ["Page.setInterceptFileChooserDialog", undefined, true], ["Page.setInterceptFileChooserDialog", "S1", true],
    ["Input.dispatchMouseEvent", undefined, "mousePressed"], ["Input.dispatchMouseEvent", undefined, "mouseReleased"],
    ["Page.createIsolatedWorld", undefined, undefined], ["DOM.resolveNode", undefined, undefined], ["Runtime.callFunctionOn", undefined, undefined],
    ["Page.setInterceptFileChooserDialog", undefined, false], ["Page.setInterceptFileChooserDialog", "S1", false]]);
  expect(steps.find(item => item.method === "Page.createIsolatedWorld")!.params).toMatchObject({ frameId: "F0" });
  expect(steps.find(item => item.method === "DOM.resolveNode")!.params).toEqual({ backendNodeId: 42, executionContextId: 5 });
  expect(steps.find(item => item.method === "Runtime.callFunctionOn")!.params).toMatchObject({ objectId: "O1", returnByValue: true,
    arguments: [{ value: [{ ...files[0], type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }, { ...files[1], type: "application/pdf" }] }] });
  expect(JSON.stringify(await log.read())).not.toContain(files[0].data);
});

it("sets the files in a cross-origin frame through the frame's own debugger target", async () =>
{
  const top = page("<button data-box=\"10,20,100,40\">Upload</button>");
  const { call, refs } = await setupDispatch({ 0: top });
  onCommand = (method, params) =>
  {
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      top.trustedMove(params.x as number, params.y as number);
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased")
      debuggerSessions.event({ tabId: 7, sessionId: "S2" }, "Page.fileChooserOpened", { frameId: "F2", mode: "selectSingle", backendNodeId: 9 });
    if (method === "Page.createIsolatedWorld")
      return { executionContextId: 3 };
    if (method === "DOM.resolveNode")
      return { object: { objectId: "O2" } };
    return method === "Runtime.callFunctionOn" ? { result: { value: ["a.txt"] } } : {};
  };
  const upload = refs.find(element => element.name === "Upload")!;
  expect(await call("page.input", { tabId: 7, ref: upload.ref, action: "upload" }, [fileOf("a.txt", "a")])).toMatchObject({ ok: true, value: { files: ["a.txt"] } });
  expect(sent.filter(item => ["Page.createIsolatedWorld", "DOM.resolveNode", "Runtime.callFunctionOn"].includes(item.method)).map(item => item.sessionId)).toEqual(["S2", "S2", "S2"]);
});

it("refuses an upload when the click opens no file chooser, a single-file input gets several files, or the input refuses them", async () =>
{
  const top = page("<button data-box=\"10,20,100,40\">Upload</button><span data-box=\"10,100,100,40\">Label</span>");
  const { call, refs } = await setupDispatch({ 0: top });
  const next = debuggerSessions.nextEvent.bind(debuggerSessions);
  vi.spyOn(debuggerSessions, "nextEvent").mockImplementation((tabId, method) => next(tabId, method, 20));
  let chooser: Record<string, unknown> | null = null;
  onCommand = (method, params) =>
  {
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseMoved")
      top.trustedMove(params.x as number, params.y as number);
    if (method === "Input.dispatchMouseEvent" && params?.type === "mouseReleased" && chooser)
      debuggerSessions.event({ tabId: 7 }, "Page.fileChooserOpened", chooser);
    if (method === "Page.createIsolatedWorld")
      return { executionContextId: 5 };
    if (method === "DOM.resolveNode")
      return { object: { objectId: "O1" } };
    return method === "Runtime.callFunctionOn" ? { result: { type: "undefined" }, exceptionDetails: { text: "Uncaught" } } : {};
  };
  expect(await call("page.input", { tabId: 7, selector: "span", action: "upload" }, [fileOf("a.txt", "a")])).toMatchObject({ ok: false, code: "tab_not_ready",
    message: expect.stringContaining("span \"Label\" opened no file chooser") as unknown });
  expect(sent.at(-1)).toMatchObject({ method: "Page.setInterceptFileChooserDialog", params: { enabled: false } });
  chooser = { frameId: "F0", mode: "selectSingle", backendNodeId: 42 };
  sent = [];
  const upload = refs.find(element => element.name === "Upload")!;
  expect(await call("page.input", { tabId: 7, ref: upload.ref, action: "upload" }, [fileOf("a.txt", "a"), fileOf("b.txt", "b")])).toMatchObject({ ok: false,
    message: expect.stringContaining("takes one file, and 2 were passed") as unknown });
  expect(sent.some(item => item.method === "Runtime.callFunctionOn")).toBe(false);
  expect(sent.at(-1)).toMatchObject({ method: "Page.setInterceptFileChooserDialog", params: { enabled: false } });
  expect(await call("page.input", { tabId: 7, ref: upload.ref, action: "upload" }, [fileOf("a.txt", "a")])).toMatchObject({ ok: false,
    message: expect.stringContaining("did not take the files: Uncaught") as unknown });
});

it("sets the files on the input and fires input and change as a person's choice does", async () =>
{
  const p = page("<input type=\"file\" multiple>");
  class Transfer
  {
    list: File[] = [];
    items = { add: (file: File) => this.list.push(file) };
    get files() { return this.list; }
  }
  Object.assign(p.win, { DataTransfer: Transfer });
  const input = p.document.querySelector("input")!;
  let chosen: File[] = [];
  Object.defineProperty(input, "files", { get: () => chosen, set: (value: File[]) => { chosen = value; } });
  const events: string[] = [];
  for (const type of ["input", "change"])
    p.document.addEventListener(type, event => events.push(`${event.type} ${event.bubbles}`));
  const set = p.win.eval(`(${setInputFiles.toString()})`) as (this: HTMLInputElement, files: ToolFile[]) => string[];
  expect(set.call(input, [fileOf("zpráva.txt", "Dobrý den")])).toEqual(["zpráva.txt"]);
  expect(await chosen[0].text()).toBe("Dobrý den");
  expect(events).toEqual(["input true", "change true"]);
});
