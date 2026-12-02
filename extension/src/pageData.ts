import type { ProfileInfo } from "../../shared/protocol.ts";
import type { ConnectionStatus } from "./connection.ts";
import type { RequestLogEntry } from "./requestLog.ts";
import type { GroupSwitch, LiveStatus, ToolGroup, ToolSection } from "./tools/browserTool.ts";

// The background's answers to the popup and the settings page: "page-data" once when a page opens, "status" every second.
export type PageData = { profile: ProfileInfo; sections: ToolSection[]; groups: ToolGroup[]; connection: ConnectionStatus; log: RequestLogEntry[] };
export type StatusData = { connection: ConnectionStatus } & LiveStatus;

export const sectionId = (group: ToolGroup) => `${group.section}-${group.id}`;
export const switchKey = (group: ToolGroup, item: GroupSwitch) => `${sectionId(group)}-${item.id}`;

export function formatTime(at: string): string
{
  const time = new Date(at);
  return Number.isNaN(time.getTime()) ? at : time.toLocaleString();
}

export function connectionText(status: ConnectionStatus): string
{
  if (status.state === "connected")
    return "Connected";
  else if (status.state === "connecting")
    return "Connecting…";
  else if (status.state === "disconnected")
    return "Not connected";
  else throw new Error("Unknown connection state.");
}

// Invalid arguments are the agent's own mistake, not a refusal by the user's settings, so the log neither colors nor counts them as refused.
export type OutcomeKind = "ok" | "agent-error" | "refused";
export const outcomeKind = (outcome: RequestLogEntry["outcome"]): OutcomeKind => outcome === "ok" ? "ok" : outcome === "tool_args_invalid" ? "agent-error" : "refused";

export function outcomeElement(document: Document, outcome: RequestLogEntry["outcome"]): HTMLSpanElement
{
  const node = document.createElement("span");
  const kind = outcomeKind(outcome);
  node.className = kind;
  node.textContent = kind === "agent-error" ? `${outcome} (agent error)` : outcome;
  return node;
}

// "waiting" is the popup part of a group panel (only what waits for the user); "settings" is its whole settings page section.
export type PanelView = "waiting" | "settings";

// A panel renderer gets its container and calls onRender after each render, so the page can count the [data-pending] rows.
export type PanelMount = (container: HTMLElement, onRender: () => void) => Promise<void>;

export function renderConnection(document: Document, status: ConnectionStatus): void
{
  document.getElementById("header-text")!.textContent = connectionText(status);
  document.getElementById("header-dot")!.classList.toggle("on", status.state === "connected");
  const error = document.getElementById("error")!;
  error.hidden = !status.error;
  error.textContent = status.error;
  document.getElementById("registration")!.hidden = status.state === "connected";
}
