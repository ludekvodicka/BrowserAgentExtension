import { isRecord } from "../../../../shared/protocol.ts";
import type { ToolFile } from "../../../../shared/protocol.ts";
import { typedFiles } from "../fileTypes.ts";
import type { TypedFile } from "../fileTypes.ts";
import type { BrowserTool, ToolFailure, ToolResult } from "../browserTool.ts";
import { debuggerSessions } from "./debuggerSessions.ts";
import type { ChildTarget, Send } from "./debuggerSessions.ts";
import { frameOffset } from "./frameOffsetPage.ts";
import type { FramePoint } from "./frameOffsetPage.ts";
import { pageDocument } from "./pageDocument.ts";
import type { PageCommand, PageDocumentResult, PageLocator } from "./pageDocument.ts";
import { busy, checkTab, frameIdInvalid, frameTarget, integer, invalid, locatorFrom, missing, tabBusy, tabFor, unknownArgument } from "./pageTools.ts";
import type { FrameTarget } from "./pageTools.ts";
import { siteAccess } from "./siteAccess.ts";
import { jpegSize, keyEvents, mouseButtons, pngSize, typingSteps } from "./trustedInput.ts";
import type { KeyEvent, MouseButton, Platform } from "./trustedInput.ts";

type InputAction = "click" | "hover" | "type" | "fill" | "press" | "scroll" | "upload";
type InputStep = { action: InputAction; locator?: PageLocator; frameId?: number; at?: FramePoint; text?: string; keys?: KeyEvent[];
  repeat: number; button: MouseButton; clickCount: number; x: number; y: number; files?: ToolFile[] }
  | { action: "wait"; ms: number };
type InputRequest = { activate: boolean; steps: InputStep[]; batch: boolean };
type CaptureClip = { x: number; y: number; width: number; height: number };
type Metrics = { cssLayoutViewport: { clientWidth: number; clientHeight: number }; cssVisualViewport?: { clientWidth: number; clientHeight: number } };

const platform = (): Platform => /mac/i.test(navigator.platform) ? "mac" : "other";
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const actionFields: Record<InputAction, string[]> = { click: ["button", "clickCount", "at"], hover: ["at"], type: ["text"], fill: ["text"], press: ["key", "repeat"], scroll: ["x", "y"], upload: ["at"] };
// A page opens its file chooser while it handles the click, or soon after in a menu handler.
const chooserMs = 3000;

function fillPressStep(args: Record<string, unknown>, step: Extract<InputStep, { action: InputAction }>): InputStep | ToolFailure
{
  step.keys = typeof args.key === "string" ? keyEvents(args.key, platform()) ?? undefined : undefined;
  if (!step.keys)
    return invalid("press requires a key such as Enter, Escape, Tab, F2, Control+Shift+E or Alt+ArrowDown, each modifier once.");
  if (args.repeat !== undefined && (!integer(args.repeat) || (args.repeat as number) < 1 || (args.repeat as number) > 100))
    return invalid("repeat must be an integer from 1 to 100.");
  step.repeat = (args.repeat as number | undefined) ?? 1;
  return step;
}

function fillActionStep(action: InputAction, args: Record<string, unknown>, step: Extract<InputStep, { action: InputAction }>): InputStep | ToolFailure
{
  switch (action)
  {
    case "click":
      if (args.button !== undefined && !Object.hasOwn(mouseButtons, args.button as string))
        return invalid("button is left, right or middle.");
      if (args.clickCount !== undefined && (!integer(args.clickCount) || (args.clickCount as number) < 1 || (args.clickCount as number) > 3))
        return invalid("clickCount is 1, 2 (double click) or 3.");
      step.button = (args.button as MouseButton | undefined) ?? "left";
      step.clickCount = (args.clickCount as number | undefined) ?? 1;
      break;
    case "type": case "fill":
      if (typeof args.text !== "string" || args.text.length > 100_000 || action === "type" && !args.text)
        return invalid(`${action} requires text, at most 100,000 characters${action === "type" ? ", not empty" : ""}.`);
      step.text = args.text;
      break;
    case "press":
      return fillPressStep(args, step);
    case "scroll":
      if (args.x === undefined && args.y === undefined || [args.x ?? 0, args.y ?? 0].some(value => typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > 100_000))
        return invalid("scroll requires finite x/y wheel offsets, at most 100,000 pixels.");
      step.x = (args.x as number | undefined) ?? 0;
      step.y = (args.y as number | undefined) ?? 0;
      break;
    case "hover": case "upload": break;
    default: throw new Error("Unknown input action.");
  }
  return step;
}

function stepFrom(args: Record<string, unknown>, inBatch: boolean): InputStep | ToolFailure
{
  const action = args.action as InputAction | "wait";
  if (inBatch && action === "wait")
  {
    if (Object.keys(args).some(key => key !== "action" && key !== "ms") || !integer(args.ms) || (args.ms as number) < 1 || (args.ms as number) > 10_000)
      return invalid("wait takes ms: an integer from 1 to 10000.");
    return { action: "wait", ms: args.ms as number };
  }
  if (inBatch && action === "upload")
    return invalid("upload runs as a single action with --file, not inside steps.");
  if (!Object.hasOwn(actionFields, action))
    return invalid(`Unknown action. page.input takes click, hover, type, fill, press, scroll or upload${inBatch ? ", or wait inside steps" : ""}.`);
  const baseAllowed = inBatch ? ["frameId", "ref", "selector", "role", "name", "query", "action"] : ["tabId", "frameId", "ref", "selector", "role", "name", "query", "action", "activate"];
  const refused = unknownArgument(args, [...baseAllowed, ...actionFields[action as InputAction]],
    `${action} takes ${[...(inBatch ? [] : ["tabId"]), "a locator", ...actionFields[action as InputAction]].join(", ")}.`) ?? frameIdInvalid(args);
  if (refused)
    return refused;
  const locator = locatorFrom(args);
  if (locator && "ok" in locator)
    return locator;
  if (args.at !== undefined && (locator || args.frameId !== undefined))
    return invalid("Use either a locator or at, not both.");
  if (args.at !== undefined && (!isRecord(args.at) || Object.keys(args.at).some(key => key !== "x" && key !== "y")
    || [args.at.x, args.at.y].some(value => typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100_000)))
    return invalid("at is {x, y} in CSS pixels of the visible page, 0,0 at its top left (page.capture value: viewport and scale).");
  if (!locator && args.at === undefined && ["click", "hover", "fill", "upload"].includes(action))
    return invalid(`${action} needs a ref, selector, role with name or query, or query${action === "fill" ? "" : ", or a point at"}.`);
  if (!locator && args.frameId !== undefined)
    return invalid("frameId selects the frame of a selector or role locator; type and press without a locator go to the focused element.");
  const step: Extract<InputStep, { action: InputAction }> = { action: action as InputAction, locator, frameId: args.frameId as number | undefined,
    at: args.at as FramePoint | undefined, repeat: 1, button: "left", clickCount: 1, x: 0, y: 0 };
  return fillActionStep(action as InputAction, args, step);
}

function requestFrom(args: Record<string, unknown>, files: ToolFile[]): InputRequest | ToolFailure
{
  const request = parseRequest(args);
  if ("ok" in request)
    return request;
  const step = request.steps[0];
  const upload = !request.batch && step.action === "upload";
  if (upload !== files.length > 0)
    return invalid(upload ? "upload needs the files: pass each with --file." : "Only the upload action takes files; call page.input without --file.");
  if (step.action === "upload")
    step.files = files;
  return request;
}

function parseRequest(args: Record<string, unknown>): InputRequest | ToolFailure
{
  if (args.activate !== undefined && typeof args.activate !== "boolean")
    return invalid("activate is a boolean: true brings the tab to the front of its window first.");
  if (args.steps !== undefined)
  {
    const refused = unknownArgument(args, ["tabId", "activate", "steps"], "Use either steps or a single action, not both. Batch calls take tabId, steps and optional activate.");
    if (refused)
      return refused;
    if (!Array.isArray(args.steps) || !args.steps.length || args.steps.length > 50)
      return invalid("steps must be a non-empty array of at most 50 step objects.");
    const parsed: InputStep[] = [];
    let totalWait = 0;
    for (let index = 0; index < args.steps.length; index++)
    {
      const raw: unknown = args.steps[index];
      if (!isRecord(raw))
        return invalid(`Step ${index + 1} must be an object.`);
      const step = stepFrom(raw, true);
      if ("ok" in step)
        return invalid(`Step ${index + 1}: ${step.message}`);
      if (step.action === "wait")
        totalWait += step.ms;
      parsed.push(step);
    }
    if (totalWait > 10_000)
      return invalid("Total wait time across steps may be at most 10000 ms.");
    return { activate: args.activate === true, steps: parsed, batch: true };
  }
  const step = stepFrom(args, false);
  if ("ok" in step)
    return step;
  return { activate: args.activate === true, steps: [step], batch: false };
}

async function inject<T>(target: chrome.scripting.InjectionTarget, func: (...args: never[]) => T, args: unknown[]): Promise<Awaited<T> | undefined>
{
  const [result] = await chrome.scripting.executeScript({ target, func: func, args: args as [] });
  return result?.result;
}

// Adds the offsets of every frame between the element's frame and the top page.
async function topPoint(tabId: number, documentId: string, point: FramePoint): Promise<FramePoint | ToolFailure>
{
  const nonce = crypto.randomUUID();
  const origins = await siteAccess.allowed();
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameOffset, args: [{ phase: "listen", nonce, origins }] });
  const posted = await inject({ tabId, documentIds: [documentId] }, frameOffset, [{ phase: "post", nonce, origins, point }]);
  if (!posted?.ok)
    return missing(`The element's frame could not report its position${posted ? `: ${posted.message}` : ""}.`);
  const top = await inject({ tabId, frameIds: [0] }, frameOffset, [{ phase: "result", nonce, origins }]);
  return top?.ok && top.point ? top.point : missing(top && !top.ok ? top.message : "The top page did not answer the frame position request.");
}

// Moves a point of the top page down through the frames to the document that shows it.
async function pointFrame(tabId: number, at: FramePoint): Promise<{ located: FrameTarget; point: FramePoint; origins: string[] } | ToolFailure>
{
  const nonce = crypto.randomUUID();
  const origins = await siteAccess.allowed();
  await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameOffset, args: [{ phase: "listenDown", nonce, origins }] });
  const probe = await inject({ tabId, frameIds: [0] }, frameOffset, [{ phase: "probe", nonce, origins, point: at }]);
  if (!probe?.ok)
    return missing(`The top page could not take the point${probe ? `: ${probe.message}` : ""}.`);
  for (let attempt = 0; attempt < 20; attempt++)
  {
    const results = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: frameOffset, args: [{ phase: "where", nonce, origins }] });
    const leaf = results.find(result => result.result?.ok && result.result.point);
    if (leaf)
    {
      const point = (leaf.result as { point: FramePoint }).point;
      return { point, origins, located: { frameId: leaf.frameId, documentId: leaf.documentId,
        target: leaf.frameId === 0 ? { tabId, frameIds: [0] } : { tabId, documentIds: [leaf.documentId] } } };
    }
    await wait(50);
  }
  return missing("The point lies in a frame that is not an approved site, or that frame did not answer. Approve the frame's site (page.snapshot lists frames), then retry.");
}

// A cross-origin frame is its own debugger target: input sent to it skips the browser's routing by frame position.
function frameSession(targets: ChildTarget[], url: string | undefined): string | undefined
{
  const matches = targets.filter(target => target.type === "iframe" && target.url === url);
  return matches.length === 1 ? matches[0].sessionId : undefined;
}

// A hidden tab runs no animation frames, so menus and editors that draw in them do not open or update.
const hiddenNote = "The tab is hidden (a background tab, or a minimized or covered window): menus and editors that draw in animation frames may not open. Retry with activate:true, or ask the user to show the tab.";

async function activate(tab: chrome.tabs.Tab): Promise<void>
{
  if (tab.active)
    return;
  await chrome.tabs.update(tab.id, { active: true });
  await wait(300);
}

const documentChanged = missing("The document changed during the operation. Take a new page.snapshot before trying again.");

async function typeKeySteps(send: Send, steps: ReturnType<typeof typingSteps>): Promise<void>
{
  for (const step of steps)
    if ("insert" in step)
      await send("Input.insertText", { text: step.insert });
    else for (const event of step.keys)
      await send("Input.dispatchKeyEvent", event);
}

async function performKeyboard(send: Send, located: FrameTarget | undefined, page: (extra: Partial<PageCommand>) => Promise<PageDocumentResult | undefined>,
  value: Record<string, unknown>, input: Extract<InputStep, { action: InputAction }>): Promise<ToolResult>
  {
  if (located)
  {
    const focused = await page({ prepare: input.action === "fill" ? "select" : "focus" });
    if (!focused)
      return documentChanged;
    if (!focused.ok)
      return focused;
    if (focused.hidden)
      Object.assign(value, { hidden: true, note: hiddenNote });
  }
  if (input.action === "press")
  {
    for (let count = 0; count < input.repeat; count++)
      await typeKeySteps(send, [{ keys: input.keys! }]);
  }
  else if (input.action === "fill")
  {
    const currentPlatform = platform();
    // Trusted select-all + backspace clears custom controls (Fluent UI, React) that ignore DOM selection alone.
    await typeKeySteps(send, [{ keys: keyEvents(currentPlatform === "mac" ? "Meta+a" : "Control+a", currentPlatform)! },
      { keys: keyEvents("Backspace", currentPlatform)! }]);
    if (input.text)
      await typeKeySteps(send, typingSteps(input.text, currentPlatform));
  }
  else await typeKeySteps(send, typingSteps(input.text!, platform()));
  return { ok: true, value };
}

async function performPointer(send: Send, targets: () => ChildTarget[], tabId: number, located: FrameTarget | undefined,
  page: (extra: Partial<PageCommand>) => Promise<PageDocumentResult | undefined>, value: Record<string, unknown>,
  input: Extract<InputStep, { action: InputAction }>): Promise<ToolResult>
  {
  const viewport = (await send("Page.getLayoutMetrics") as Metrics).cssLayoutViewport;
  if (input.action === "scroll" && !located)
  {
    await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseWheel", x: viewport.clientWidth / 2, y: viewport.clientHeight / 2, deltaX: input.x, deltaY: input.y });
    return { ok: true, value };
  }
  const nonce = crypto.randomUUID();
  const spot = await page({ prepare: "pointer", nonce });
  if (!spot)
    return documentChanged;
  if (!spot.ok)
    return spot;
  if (spot.hidden)
    Object.assign(value, { hidden: true, note: hiddenNote });
  const local = spot.point!;
  const sessionId = located!.frameId !== 0 ? frameSession(targets(), spot.url) : undefined;
  const mouse = (params: Record<string, unknown>) => send("Input.dispatchMouseEvent", { pointerType: "mouse", ...params }, sessionId);
  let top: FramePoint | undefined = input.at ?? (located!.frameId === 0 ? local : undefined);
  if (!top)
  {
    const lifted = await topPoint(tabId, located!.documentId!, local);
    if (!("ok" in lifted))
      top = lifted;
    else if (!sessionId)
      return lifted;
  }
  if (top && (top.x < 0 || top.y < 0 || top.x >= viewport.clientWidth || top.y >= viewport.clientHeight))
    return { ok: false, code: "element_not_actionable", message: "The point or the frame that holds the element is outside the visible page. Scroll the page with page.input scroll, then retry." };
  // Without its own target, input into a frame is routed by the frame positions of the last rendered
  // image. A hidden or covered tab renders none, so a one-pixel capture renders the current layout first.
  if (located!.frameId !== 0 && !sessionId)
    await Promise.race([send("Page.captureScreenshot", { format: "jpeg", quality: 1, clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 } }), wait(3000)]);
  const point = sessionId ? local : top!;
  // Two moves, so the page sees pointer movement even when the mouse already rests on the spot.
  await mouse({ type: "mouseMoved", x: point.x + 1, y: point.y, button: "none", buttons: 0 });
  await mouse({ type: "mouseMoved", x: point.x, y: point.y, button: "none", buttons: 0 });
  let hit: PageDocumentResult | undefined;
  for (let attempt = 0; attempt < 3 && !hit?.ok; attempt++)
  {
    if (attempt)
      await wait(50);
    hit = await page({ operation: "verify", nonce });
  }
  if (!hit)
    return documentChanged;
  if (!hit.ok)
    return hit;
  const at = { ...value, route: sessionId ? "frame" : "page", target: spot.target, ...(top ? { point: { x: Math.round(top.x), y: Math.round(top.y) } } : {}) };
  if (input.action === "click")
  {
    for (let count = 1; count <= input.clickCount; count++)
    {
      await mouse({ type: "mousePressed", x: point.x, y: point.y, button: input.button, buttons: mouseButtons[input.button], clickCount: count });
      await mouse({ type: "mouseReleased", x: point.x, y: point.y, button: input.button, buttons: 0, clickCount: count });
    }
  }
  else if (input.action === "scroll")
    await mouse({ type: "mouseWheel", x: point.x, y: point.y, deltaX: input.x, deltaY: input.y });
  else if (input.action !== "hover")
    throw new Error("Unknown pointer action.");
  return { ok: true, value: at };
}

// Runs on the chosen file input in an isolated world of its frame (Runtime.callFunctionOn), where page
// scripts cannot replace DataTransfer or File. Sets the files and fires the events of a person's choice.
export function setInputFiles(this: HTMLInputElement, files: TypedFile[]): string[]
{
  const transfer = new DataTransfer();
  for (const file of files)
  {
    const binary = atob(file.data);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++)
      bytes[index] = binary.charCodeAt(index);
    transfer.items.add(new File([bytes], file.name, { type: file.type }));
  }
  this.files = transfer.files;
  this.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  this.dispatchEvent(new Event("change", { bubbles: true }));
  return Array.from(this.files ?? [], file => file.name);
}

// A trusted click opens the page's file chooser; with interception on, the browser shows no dialog and names the
// file input instead. CDP DOM.setFileInputFiles is not used: it takes local paths and refuses an extension without file access.
async function performUpload(send: Send, targets: () => ChildTarget[], tabId: number, located: FrameTarget | undefined,
  page: (extra: Partial<PageCommand>) => Promise<PageDocumentResult | undefined>, value: Record<string, unknown>,
  input: Extract<InputStep, { action: InputAction }>): Promise<ToolResult>
  {
  const files = input.files!;
  const frames = targets().filter(target => target.type === "iframe").map(target => target.sessionId);
  const intercept = async (enabled: boolean) =>
  {
    await send("Page.setInterceptFileChooserDialog", { enabled });
    // A cross-origin frame is its own target and opens its own file chooser.
    for (const sessionId of frames)
      await send("Page.setInterceptFileChooserDialog", { enabled }, sessionId).catch(() => {});
  };
  await send("Page.enable");
  for (const sessionId of frames)
    await send("Page.enable", {}, sessionId).catch(() => {});
  await intercept(true);
  try
  {
    const opened = debuggerSessions.nextEvent(tabId, "Page.fileChooserOpened", chooserMs);
    const clicked = await performPointer(send, targets, tabId, located, page, value, { ...input, action: "click", button: "left", clickCount: 1 });
    if (!clicked.ok)
      return clicked;
    const clickValue = clicked.value as Record<string, unknown>;
    const chooser = await opened;
    if (!chooser)
      return missing(`The click on ${String(clickValue.target)} opened no file chooser: it is not a file input or an element that opens one. Nothing was uploaded. Find the page's upload button or file input in a new page.snapshot.`);
    const { frameId, mode, backendNodeId } = chooser.params as { frameId: string; mode: string; backendNodeId: number };
    if (mode === "selectSingle" && files.length > 1)
      return missing(`The file input takes one file, and ${files.length} were passed. Nothing was uploaded.`);
    const world = await send("Page.createIsolatedWorld", { frameId, worldName: "browser-agent-upload" }, chooser.sessionId) as { executionContextId: number };
    const node = await send("DOM.resolveNode", { backendNodeId, executionContextId: world.executionContextId }, chooser.sessionId) as { object: { objectId: string } };
    const set = await send("Runtime.callFunctionOn", { objectId: node.object.objectId, functionDeclaration: setInputFiles.toString(),
      arguments: [{ value: typedFiles(files) }], returnByValue: true }, chooser.sessionId) as { result: { value?: unknown }; exceptionDetails?: { text: string } };
    if (set.exceptionDetails || !Array.isArray(set.result.value))
      return missing(`The file input did not take the files${set.exceptionDetails ? `: ${set.exceptionDetails.text}` : ""}.`);
    return { ok: true, value: { ...clickValue, status: "uploaded", files: set.result.value } };
  }
  finally
  {
    await intercept(false).catch(() => {});
  }
}

async function perform(send: Send, targets: () => ChildTarget[], tabId: number, located: FrameTarget | undefined, command: PageCommand, input: Extract<InputStep, { action: InputAction }>): Promise<ToolResult>
{
  if (input.at)
  {
    const found = await pointFrame(tabId, input.at);
    if ("ok" in found)
      return found;
    located = found.located;
    command.at = found.point;
    command.origins = found.origins;
  }
  const page = (extra: Partial<PageCommand>) => inject<PageDocumentResult>(located!.target, pageDocument, [{ ...command, ...extra }]);
  const value = { status: "acted", trusted: true, tabId, action: input.action, ...(located ? { frameId: located.frameId } : {}) };
  if (input.action === "type" || input.action === "press" || input.action === "fill")
    return performKeyboard(send, located, page, value, input);
  if (input.action === "upload")
    return performUpload(send, targets, tabId, located, page, value, input);
  return performPointer(send, targets, tabId, located, page, value, input);
}

async function runInput(args: unknown, files: ToolFile[] = []): Promise<ToolResult>
{
  if (!isRecord(args))
    return invalid("Use an argument object.");
  const request = requestFrom(args, files);
  if ("ok" in request)
    return request;
  const selected = await tabFor(args);
  if ("ok" in selected)
    return selected;
  const { tab, origin } = selected;
  const tabId = tab.id!;
  if (busy.has(tabId))
    return tabBusy;
  busy.add(tabId);
  try
  {
    if (request.activate)
      await activate(tab);
    if (!request.batch)
    {
      const step = request.steps[0] as Extract<InputStep, { action: InputAction }>;
      const command: PageCommand = { operation: "locate", origins: [], generation: "", limit: 1, locator: step.locator };
      let located: FrameTarget | undefined;
      if (step.locator)
      {
        const found = await frameTarget(tab, origin, args, command);
        if ("ok" in found)
          return found;
        located = found;
      }
      return await debuggerSessions.run(tabId, (send, targets) => perform(send, targets, tabId, located, command, step));
    }
    return await debuggerSessions.run(tabId, async (send, targets): Promise<ToolResult> =>
    {
      const results: Record<string, unknown>[] = [];
      let anyHidden = false;
      for (let index = 0; index < request.steps.length; index++)
      {
        const step = request.steps[index];
        if (step.action === "wait")
        {
          await wait(step.ms);
          results.push({ action: "wait", ms: step.ms });
          continue;
        }
        const command: PageCommand = { operation: "locate", origins: [], generation: "", limit: 1, locator: step.locator ? { ...step.locator } : undefined };
        let located: FrameTarget | undefined;
        if (step.locator)
        {
          const found = await frameTarget(tab, origin, { frameId: step.frameId }, command);
          if ("ok" in found)
            return { ok: false, code: found.code, message: `Step ${index + 1}/${request.steps.length} (${step.action}) failed: ${found.message}` };
          located = found;
        }
        const outcome = await perform(send, targets, tabId, located, command, step);
        if (!outcome.ok)
          return { ok: false, code: outcome.code, message: `Step ${index + 1}/${request.steps.length} (${step.action}) failed: ${outcome.message}` };
        const value = outcome.value as Record<string, unknown>;
        if (value.hidden)
          anyHidden = true;
        const summary: Record<string, unknown> = { action: step.action };
        for (const key of ["frameId", "route", "target", "point"] as const)
          if (value[key] !== undefined)
            summary[key] = value[key];
        results.push(summary);
      }
      return { ok: true, value: { status: "acted", trusted: true, tabId, action: "steps", count: request.steps.length, results,
        ...(anyHidden ? { hidden: true, note: hiddenNote } : {}) } };
    });
  }
  catch
  {
    return missing("The page or its permission changed, or scripting is unavailable. Inspect the page before retrying an action.");
  }
  finally
  {
    busy.delete(tabId);
  }
}

function clipFrom(value: unknown): CaptureClip | ToolFailure | undefined
{
  if (value === undefined)
    return undefined;
  if (!isRecord(value) || Object.keys(value).some(key => !["x", "y", "width", "height"].includes(key)))
    return invalid("clip is {x, y, width, height} in CSS pixels of the visible page.");
  const { x, y, width, height } = value;
  if ([x, y, width, height].some(item => typeof item !== "number" || !Number.isFinite(item) || (item) > 100_000)
    || (x as number) < 0 || (y as number) < 0 || (width as number) < 1 || (height as number) < 1)
    return invalid("clip needs x >= 0, y >= 0, width >= 1 and height >= 1 in CSS pixels, at most 100000.");
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

async function runCapture(args: unknown): Promise<ToolResult>
{
  const usage = "page.capture takes tabId and optional format (jpeg or png), quality (1 to 100, jpeg only) and clip ({x, y, width, height}). Use CLI --out <file>.";
  if (!isRecord(args))
    return invalid(usage);
  const refused = unknownArgument(args, ["tabId", "quality", "format", "clip"], usage);
  if (refused)
    return refused;
  const format = (args.format ?? "jpeg") as string;
  if (format !== "jpeg" && format !== "png")
    return invalid("format must be jpeg or png.");
  if (args.quality !== undefined && (format === "png" || !integer(args.quality) || (args.quality as number) < 1 || (args.quality as number) > 100))
    return invalid(format === "png" ? "quality applies to jpeg only, not png." : "quality must be an integer from 1 to 100.");
  const clip = clipFrom(args.clip);
  if (clip && "ok" in clip)
    return clip;
  const selected = await tabFor(args);
  if ("ok" in selected)
    return selected;
  const { tab, origin } = selected;
  const tabId = tab.id!;
  if (busy.has(tabId))
    return tabBusy;
  busy.add(tabId);
  try
  {
    return await debuggerSessions.run(tabId, async (send): Promise<ToolResult> =>
    {
      const params: Record<string, unknown> = { format, captureBeyondViewport: false,
        ...(format === "jpeg" ? { quality: (args.quality) ?? 60 } : {}),
        ...(clip ? { clip: { ...clip, scale: 1 } } : {}) };
      const shot = await Promise.race([send("Page.captureScreenshot", params), wait(8000).then(() => null)]) as { data: string } | null;
      if (!shot)
        return missing("Chrome rendered no image within 8 seconds. The tab may be hidden in a minimized window or behind another tab; ask the user to show it.");
      const after = await chrome.tabs.get(tabId).catch(() => null);
      if (after?.url !== tab.url || await siteAccess.check(origin))
        return missing("The page or its grant changed during capture. The image was discarded.");
      const mimeType = format === "png" ? "image/png" : "image/jpeg";
      const dataUrl = `data:${mimeType};base64,${shot.data}`;
      if (dataUrl.length > 800_000)
        return { ok: false, code: "result_too_large", message: "The screenshot exceeds the response cap. Retry with a smaller clip, lower quality, or format:\"jpeg\"." };
      // page.input at takes CSS pixels: an image pixel divided by scale (plus clip.x/clip.y when clipped).
      const css = (await send("Page.getLayoutMetrics") as Metrics).cssVisualViewport;
      const size = format === "png" ? pngSize(shot.data) : jpegSize(shot.data);
      const viewport = css ? { width: Math.round(css.clientWidth), height: Math.round(css.clientHeight) } : undefined;
      const baseWidth = clip ? clip.width : viewport?.width;
      const scale = size && baseWidth ? Math.round(size.width / baseWidth * 1000) / 1000 : undefined;
      return { ok: true, value: { status: "captured", tabId, mimeType, dataUrl, ...(viewport ? { viewport } : {}),
        ...(clip ? { clip } : {}), ...(size ? { image: size } : {}), ...(scale ? { scale } : {}) } };
    });
  }
  catch
  {
    return missing("The page or its permission changed. Inspect the page before retrying.");
  }
  finally
  {
    busy.delete(tabId);
  }
}

const metadata = { section: "page", group: "control", hosts: [] };

export const trustedPageTools: BrowserTool[] = [
  { ...metadata, id: "page.input", title: "Trusted mouse and keyboard input", sensitive: false, acceptsFiles: true, checkAccess: checkTab, run: runInput },
  { ...metadata, id: "page.capture", title: "Capture the page without a click (file only)", sensitive: true, checkAccess: checkTab, run: runCapture },
];
