import type { ResponseFile, ToolFile } from "../../../shared/protocol.ts";

export type ToolResult = { ok: true; value: unknown; file?: ResponseFile }
  | { ok: false; code: "not_signed_in" | "extension_error" | "tab_missing" | "tab_not_ready" | "tool_args_invalid" | "result_too_large" | "permission_missing" | "tool_denied"
    | "locator_not_found" | "locator_ambiguous" | "stale_ref" | "element_not_actionable" | "tab_busy" | "wait_timeout"; message: string };

export type ToolFailure = Extract<ToolResult, { ok: false }>;
export type ToolContext = { caller: string; timeoutMs?: number };

// A script the tool needs in its site's main world from document_start, registered only while the tool is enabled and permitted.
export type PageScript = { id: string; file: string; matches: string[] };

export interface BrowserTool {
  readonly id: string;
  readonly section: string;
  readonly group: string;
  readonly title: string;
  readonly hosts: string[];
  readonly sensitive: boolean;
  readonly quiet?: boolean;
  readonly pageScripts?: PageScript[];
  // Only such a tool receives the files a caller passes with --file; the dispatcher refuses them for any other.
  readonly acceptsFiles?: boolean;
  // Upper request timeout in seconds for tools that may wait for user interaction (e.g. confirm: "user").
  readonly maxTimeoutSeconds?: number;
  checkAccess?(args: unknown): Promise<ToolFailure | void>;
  run(args: unknown, files?: ToolFile[], context?: ToolContext): Promise<ToolResult>;
}

export type ToolSection = { id: string; title: string };
// One settings page switch that turns several tools of a group on or off together; note replaces the group's permissionNote.
export type GroupSwitch = { id: string; title: string; tools: string[]; note?: string };
export type ToolGroup = { section: string; id: string; title: string; panel?: string; permissionNote?: string; switches?: GroupSwitch[] };
// Live state a tool group shows as plain text: facts in the popup, and one line per switch card keyed `<section>-<group>-<switch>`.
export type LiveStatus = { facts: { label: string; value: string }[]; switches: Record<string, string> };
