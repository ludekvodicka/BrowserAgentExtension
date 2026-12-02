import type { ToolFailure } from "../browserTool.ts";

// sessionId addresses a child target, such as the process of a cross-origin frame.
export type Send = (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<unknown>;
export type ChildTarget = { sessionId: string; targetId: string; type: string; url: string };
// An event of the tab's page target (no sessionId) or of one of its child targets.
export type DebuggerEvent = { sessionId?: string; params: unknown };
type Waiter = { tabId: number; method: string; done: (event: DebuggerEvent | undefined) => void };
type TargetInfo = { targetId: string; type: string; url: string };
type Debugger = Pick<typeof chrome.debugger, "attach" | "detach" | "sendCommand">;
type Timing = { idleMs: number; settleMs: number; pollMs: number; stoppedMs: number };
type Metrics = { cssLayoutViewport?: { clientWidth: number; clientHeight: number } };
// idleUntil is when the last idle session detaches; null while a call still runs on an attached tab.
export type DebuggerState = { tabs: number; idleUntil: number | null };

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
const stoppedKey = (tabId: number) => `debuggerStopped:${tabId}`;

class DebuggerCommandError extends Error {}

// One debugger session per tab, kept for a short burst of calls and then detached, so Chrome's
// "started debugging this browser" bar shows only while an agent works.
export class DebuggerSessions
{
  private api: () => Debugger;
  private storage: () => Pick<typeof chrome.storage.session, "get" | "set">;
  private timing: Timing;
  private attached: Map<number, ReturnType<typeof setTimeout> | undefined>;
  private detachReasons: Map<number, string>;
  private children: Map<number, Map<string, ChildTarget>>;
  private idleUntil: Map<number, number>;
  private waiters: Set<Waiter>;

  constructor(api: () => Debugger, storage: () => Pick<typeof chrome.storage.session, "get" | "set">, timing: Partial<Timing> = {})
  {
    this.api = api;
    this.storage = storage;
    this.timing = { idleMs: 15_000, settleMs: 300, pollMs: 100, stoppedMs: 600_000, ...timing };
    this.attached = new Map();
    this.detachReasons = new Map();
    this.children = new Map();
    this.idleUntil = new Map();
    this.waiters = new Set();
  }

  state(): DebuggerState
  {
    const busy = [...this.attached.keys()].some(tabId => !this.idleUntil.has(tabId));
    return { tabs: this.attached.size, idleUntil: this.attached.size && !busy ? Math.max(...this.idleUntil.values()) : null };
  }

  async run<T>(tabId: number, work: (send: Send, targets: () => ChildTarget[]) => Promise<T>): Promise<T | ToolFailure>
  {
    const { [stoppedKey(tabId)]: stoppedAt } = await this.storage().get(stoppedKey(tabId));
    if (typeof stoppedAt === "number" && Date.now() - stoppedAt < this.timing.stoppedMs)
      return { ok: false, code: "tool_denied", message: `The user stopped the debugger on this tab at ${new Date(stoppedAt).toISOString()}. Ask the user before you use trusted input or capture on it again; it is refused for 10 minutes.` };
    const debuggee = { tabId };
    const fresh = !this.attached.has(tabId);
    clearTimeout(this.attached.get(tabId));
    if (fresh)
    {
      try
      {
        // A restarted service worker forgets a session that Chrome still holds for this extension; detach it first.
        await this.api().attach(debuggee, "1.3").catch(async error =>
        {
          if (!/already attached/i.test(message(error)) || !await this.api().detach(debuggee).then(() => true, () => false))
            throw error;
          await this.api().attach(debuggee, "1.3");
        });
      }
      catch (error)
      {
        const text = message(error);
        if (/no tab with/i.test(text))
          return { ok: false, code: "tab_missing", message: "The requested tab is closed. Use page.tabs again." };
        if (/already attached|another debugger/i.test(text))
          return { ok: false, code: "tool_denied", message: `Another debugger is attached to this tab (DevTools or another extension). Close it, then retry. Chrome said: ${text}` };
        return { ok: false, code: "tab_not_ready", message: `Chrome refused the debugger on this tab: ${text}` };
      }
    }
    this.attached.set(tabId, undefined);
    this.idleUntil.delete(tabId);
    this.detachReasons.delete(tabId);
    if (fresh)
      this.children.set(tabId, new Map());
    const send: Send = async (method, params, sessionId) =>
    {
      try
      {
        return await this.api().sendCommand(sessionId ? { tabId, sessionId } : debuggee, method, params);
      }
      catch (error)
      {
        throw new DebuggerCommandError(`${method}: ${message(error)}`);
      }
    };
    try
    {
      if (fresh)
      {
        // Each cross-origin frame is its own target; input sent to it needs no routing through the page.
        await send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
        await this.settle(send);
      }
      return await work(send, () => [...this.children.get(tabId)?.values() ?? []]);
    }
    catch (error)
    {
      if (!(error instanceof DebuggerCommandError))
        throw error;
      const reason = this.detachReasons.get(tabId);
      if (reason === "target_closed")
        return { ok: false, code: "tab_missing", message: "The tab closed during the operation." };
      if (reason === "canceled_by_user")
        return { ok: false, code: "tool_denied", message: "The user stopped the debugger during the operation. Ask the user before you retry." };
      return { ok: false, code: "tab_not_ready", message: `The debugger command failed (${error.message}). Inspect the page before retrying.` };
    }
    finally
    {
      if (this.attached.has(tabId))
      {
        this.attached.set(tabId, setTimeout(() => void this.detach(tabId), this.timing.idleMs));
        this.idleUntil.set(tabId, Date.now() + this.timing.idleMs);
      }
    }
  }

  // The bar that attaching shows can resize the page; coordinates are measured after it settles.
  private async settle(send: Send): Promise<void>
  {
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    await wait(this.timing.settleMs);
    let previous = "";
    for (let attempt = 0; attempt < 12; attempt++)
    {
      const viewport = (await send("Page.getLayoutMetrics") as Metrics).cssLayoutViewport;
      const size = `${viewport?.clientWidth}x${viewport?.clientHeight}`;
      if (size === previous)
        return;
      previous = size;
      await wait(this.timing.pollMs);
    }
  }

  // Resolves with the next event of method on the tab, or undefined after ms. Call it before the command that causes the event.
  nextEvent(tabId: number, method: string, ms: number): Promise<DebuggerEvent | undefined>
  {
    return new Promise(resolve =>
    {
      const waiter: Waiter = { tabId, method, done: event =>
      {
        this.waiters.delete(waiter);
        clearTimeout(timer);
        resolve(event);
      } };
      const timer = setTimeout(() => waiter.done(undefined), ms);
      this.waiters.add(waiter);
    });
  }

  // chrome.debugger.onEvent: keeps the child targets of each attached tab, also of nested frames.
  event(source: chrome.debugger.DebuggerSession, method: string, params?: unknown): void
  {
    const tabId = source.tabId;
    for (const waiter of this.waiters)
      if (waiter.tabId === tabId && waiter.method === method)
        waiter.done({ sessionId: source.sessionId, params });
    const children = tabId === undefined ? undefined : this.children.get(tabId);
    if (!children || typeof params !== "object" || params === null)
      return;
    const event = params as { sessionId?: string; targetInfo?: TargetInfo };
    if (method === "Target.attachedToTarget" && event.sessionId && event.targetInfo)
    {
      children.set(event.sessionId, { sessionId: event.sessionId, ...event.targetInfo });
      void this.api().sendCommand({ tabId, sessionId: event.sessionId }, "Target.setAutoAttach",
        { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }).catch(() => {});
    }
    else if (method === "Target.detachedFromTarget" && event.sessionId)
      children.delete(event.sessionId);
    else if (method === "Target.targetInfoChanged" && event.targetInfo)
      for (const child of children.values())
        if (child.targetId === event.targetInfo.targetId)
          child.url = event.targetInfo.url;
  }

  async detach(tabId: number): Promise<void>
  {
    clearTimeout(this.attached.get(tabId));
    this.children.delete(tabId);
    this.idleUntil.delete(tabId);
    if (!this.attached.delete(tabId))
      return;
    await this.api().detach({ tabId }).catch(() => {});
  }

  // chrome.debugger.onDetach: the tab closed, the user pressed Cancel on Chrome's bar, or DevTools took over.
  detached(source: chrome.debugger.DebuggerSession, reason: string): void
  {
    if (source.tabId === undefined)
      return;
    if (source.sessionId)
      return;
    clearTimeout(this.attached.get(source.tabId));
    this.attached.delete(source.tabId);
    this.children.delete(source.tabId);
    this.idleUntil.delete(source.tabId);
    this.detachReasons.set(source.tabId, reason);
    if (reason === "canceled_by_user")
      void this.storage().set({ [stoppedKey(source.tabId)]: Date.now() }).catch(() => {});
  }

  forget(tabId: number): void
  {
    clearTimeout(this.attached.get(tabId));
    this.attached.delete(tabId);
    this.children.delete(tabId);
    this.idleUntil.delete(tabId);
    this.detachReasons.delete(tabId);
  }
}

export const debuggerSessions = new DebuggerSessions(() => chrome.debugger, () => chrome.storage.session);
