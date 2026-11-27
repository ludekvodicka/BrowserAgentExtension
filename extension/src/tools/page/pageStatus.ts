import type { LiveStatus } from "../browserTool.ts";
import { debuggerSessions } from "./debuggerSessions.ts";
import type { DebuggerState } from "./debuggerSessions.ts";
import { siteAccess } from "./siteAccess.ts";

export function debuggerText(state: DebuggerState, now = Date.now()): string {
  if (!state.tabs)
    return "Not attached";
  const tabs = `Attached to ${state.tabs} ${state.tabs === 1 ? "tab" : "tabs"}`;
  return state.idleUntil === null ? `${tabs} · working` : `${tabs} · detaches in ${Math.max(0, Math.ceil((state.idleUntil - now) / 1000))} s`;
}

export async function pageStatus(): Promise<LiveStatus> {
  const approved = (await siteAccess.read()).filter(site => site.status === "approved").length;
  const attached = debuggerText(debuggerSessions.state());
  return { facts: [{ label: "Approved sites", value: String(approved) }, { label: "Debugger", value: attached }],
    switches: { "page-control-trusted": `Debugger: ${attached.toLowerCase()}` } };
}
