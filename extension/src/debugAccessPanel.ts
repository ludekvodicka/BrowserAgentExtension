import { isRecord } from "../../shared/protocol.ts";
import type { DebugState } from "./tools/debug/debugAccess.ts";
import type { PanelView } from "./pageData.ts";

export async function mountDebugAccess(document: Document, container: HTMLElement, runtime: Pick<typeof chrome.runtime, "sendMessage">,
  view: PanelView = "settings", onRender: () => void = () => {}): Promise<void>
  {
  let busy = false;
  let renderedData = "";
  const message = document.getElementById("message")!;
  async function send(action: string, fields: Record<string, unknown> = {}): Promise<DebugState>
  {
    const result: unknown = await runtime.sendMessage({ op: "debug-access", action, ...fields });
    if (!isRecord(result) || result.error)
      throw new Error(isRecord(result) && typeof result.error === "string" && result.error ? result.error : "Cannot read debug access.");
    return result as DebugState;
  }
  function button(text: string, action: () => Promise<unknown>, done: string, className = "action"): HTMLButtonElement
  {
    const node = document.createElement("button");
    node.type = "button";
    node.className = className;
    node.textContent = text;
    node.addEventListener("click", () =>
    {
      if (busy)
        return;
      busy = true;
      void action().then(() => { message.textContent = done; }).catch(error =>
      {
        message.textContent = error instanceof Error ? error.message : "Could not update debug access.";
      }).finally(() => { busy = false; void refresh(); });
    });
    return node;
  }
  function paragraph(text: string, className = ""): HTMLParagraphElement
  {
    const node = document.createElement("p");
    node.className = className;
    node.textContent = text;
    return node;
  }
  async function refresh(): Promise<void>
  {
    if (busy)
      return;
    const data = await send("read");
    if (busy)
      return;
    const serialized = JSON.stringify(data);
    if (serialized === renderedData)
      return;
    renderedData = serialized;
    const request = data.request;
    const pending = request?.status === "pending_approval" ? request : null;
    const decide = (className: string) => pending ? [
      button("Approve for 10 minutes", () => send("approve", { id: pending.id, minutes: 10 }), "Debug access approved for 10 minutes.", `${className} primary`),
      button("Approve for 1 hour", () => send("approve", { id: pending.id, minutes: 60 }), "Debug access approved for 1 hour.", className),
      button("Deny", () => send("deny", { id: pending.id }), "Debug request denied.", className)] : [];
    if (view === "waiting")
    {
      container.replaceChildren();
      if (pending)
      {
        const row = document.createElement("div");
        row.className = "waiting-row";
        row.dataset.pending = "debug";
        const text = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = "Debug access";
        text.append(title, paragraph(`${pending.caller}: ${pending.reason}`), paragraph(`Expires ${new Date(pending.expiresAt).toLocaleTimeString()}`, "muted"));
        const actions = document.createElement("div");
        actions.className = "actions";
        actions.append(...decide("compact"));
        row.append(text, actions);
        container.append(row);
      }
      onRender();
      return;
    }
    else if (view !== "settings")
      throw new Error("Unknown debug access view.");
    container.replaceChildren(paragraph("Debug access lets the agent call this profile's extension APIs (chrome.*), "
      + "except cookies and storage: it can list, open and close tabs and windows and read their URLs. "
      + "Approve only when you asked for debugging. Access ends by itself.", "muted"));
    if (pending)
    {
      const row = document.createElement("div");
      row.className = "card debug-request";
      row.dataset.pending = "debug";
      const who = document.createElement("strong");
      who.textContent = `${pending.caller} wants to debug this extension`;
      const actions = document.createElement("div");
      actions.className = "actions";
      actions.append(...decide("action"));
      row.append(who, paragraph(`Reason: ${pending.reason}`),
        paragraph(`The request expires at ${new Date(pending.expiresAt).toLocaleTimeString()}.`, "muted"), actions);
      container.append(row);
    }
    if (data.grant)
    {
      const row = document.createElement("div");
      row.className = "card debug-grant";
      const state = document.createElement("strong");
      state.className = "ok";
      state.textContent = `Debug access is on until ${new Date(data.grant.until).toLocaleTimeString()}.`;
      row.append(state, paragraph(`${data.grant.caller}: ${data.grant.reason}`, "muted"),
        button("Stop now", () => send("revoke"), "Debug access stopped."));
      container.append(row);
    }
    else if (!pending)
      container.append(paragraph(request ? `Debug access is off. Last request: ${request.status}.` : "Debug access is off."));
    onRender();
  }
  await refresh();
  const timer = document.defaultView?.setInterval(() => void refresh().catch(() => {}), 1000);
  document.defaultView?.addEventListener("pagehide", () => document.defaultView?.clearInterval(timer), { once: true });
}
