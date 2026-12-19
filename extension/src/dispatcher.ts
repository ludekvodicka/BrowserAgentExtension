import { base64ByteLength, maxFileBytes, maxMessageBytes, protocolVersion } from "../../shared/protocol.ts";
import type { ErrorCode, ProfileInfo, RelayRequest, RelayResponse } from "../../shared/protocol.ts";
import type { ProfileState, ProfileStateData } from "./profileState.ts";
import type { RequestLog } from "./requestLog.ts";
import type { BrowserTool, ToolGroup, ToolSection } from "./tools/browserTool.ts";

export type ToolCatalog = { sections: readonly ToolSection[]; groups: readonly ToolGroup[] };

export function describeProfile(state: ProfileStateData, tools: readonly BrowserTool[], extensionVersion: string): ProfileInfo
{
  return { instanceId: state.instanceId, label: state.label, agentAccess: state.agentAccess, extensionVersion, protocolVersion,
    tools: tools.map(tool => ({ id: tool.id, section: tool.section, group: tool.group, title: tool.title,
      hosts: tool.hosts, sensitive: tool.sensitive, enabled: state.enabledTools.includes(tool.id),
      ...(tool.maxTimeoutSeconds !== undefined ? { maxTimeoutSeconds: tool.maxTimeoutSeconds } : {}) })) };
}

// Names what the user turns on in the settings page: the group switch that holds the tool, else "Allow all of <group>".
export function approvalHint(tool: BrowserTool, catalog: ToolCatalog): string
{
  const group = catalog.groups.find(item => item.section === tool.section && item.id === tool.group);
  if (!group)
    return `Enable ${tool.title} in this profile's Browser Agent settings.`;
  const section = catalog.sections.find(item => item.id === group.section)?.title ?? group.section;
  const place = section === group.title ? group.title : `${section} > ${group.title}`;
  const item = group.switches?.find(entry => entry.tools.includes(tool.id));
  const choice = item ? `"${item.title}"` : `"Allow all of ${group.title}" (or only "${tool.title}")`;
  return `Turn on ${choice} in the ${place} section of this profile's Browser Agent settings.`;
}

// catalog is optional so a caller that drives tools without registry groups keeps working; such a tool is named by its title.
export function createDispatcher(state: ProfileState, log: RequestLog, tools: readonly BrowserTool[],
  permissions: Pick<typeof chrome.permissions, "contains">, action: Pick<typeof chrome.action, "setBadgeText">, version: string,
  catalog: ToolCatalog = { sections: [], groups: [] })
  {
  return async (request: RelayRequest): Promise<RelayResponse> =>
  {
    let current = await state.read();
    const profile = () => describeProfile(current, tools, version);
    const name = () => current.label || current.instanceId;
    async function finish(response: RelayResponse, quiet = false): Promise<RelayResponse>
    {
      const file = response.ok ? response.file : undefined;
      const envelope = file !== undefined && response.ok ? { id: response.id, ok: true as const, profile: response.profile, value: response.value } : response;
      const json = JSON.stringify(envelope);
      if (json.length > 900_000 || new TextEncoder().encode(json).length > maxMessageBytes)
        response = { id: request.id, ok: false, code: "result_too_large",
          message: `${name().slice(0, 128)}: Result is too large; request a smaller page (lower limit).` };
      else if (file !== undefined && base64ByteLength(file.data) > maxFileBytes)
        response = { id: request.id, ok: false, code: "result_too_large",
          message: `${name().slice(0, 128)}: File exceeds the 25 MB limit and was not written.` };
      if (request.op === "call" && (!quiet || !response.ok))
        await log.add({ at: new Date().toISOString(), tool: request.tool, caller: request.caller, outcome: response.ok ? "ok" : response.code });
      if (!response.ok)
        await action.setBadgeText({ text: "!" });
      return response;
    }
    const refuse = (code: ErrorCode, message: string) => finish({ id: request.id, ok: false, code, message: `${name()}: ${message}`, profile: profile() });
    if (request.protocolVersion !== protocolVersion)
      return refuse("protocol_mismatch", "Update the extension and browser-agent CLI together.");
    if (request.op === "describe")
      return finish({ id: request.id, ok: true, profile: profile() });
    else if (request.op === "call")
    {
      if (!current.agentAccess)
        return refuse("access_off", "Turn on Agent access in this profile's Browser Agent popup.");
      const tool = tools.find(item => item.id === request.tool);
      if (!tool)
        return refuse("tool_unknown", "This tool is not installed. Update the extension or select a listed tool.");
      if (!current.enabledTools.includes(tool.id))
        return refuse("tool_denied", approvalHint(tool, catalog));
      try
      {
        const permitted = !tool.hosts.length || await permissions.contains({ origins: tool.hosts });
        // Permission lookup yields; honor a grant revoked before the tool starts.
        current = await state.read();
        if (!current.agentAccess)
          return refuse("access_off", "Turn on Agent access in this profile's Browser Agent popup.");
        if (!current.enabledTools.includes(tool.id))
          return refuse("tool_denied", approvalHint(tool, catalog));
        if (!permitted)
          return refuse("permission_missing", `Enable ${tool.title} again and allow its site permission in Browser Agent settings.`);
        if (request.files?.length && !tool.acceptsFiles)
          return refuse("tool_args_invalid", `${tool.title} takes no files; call it without --file.`);
        const denied = await tool.checkAccess?.(request.args);
        if (denied)
          return refuse(denied.code, denied.message);
        current = await state.read();
        if (!current.agentAccess || !current.enabledTools.includes(tool.id))
          return refuse(current.agentAccess ? "tool_denied" : "access_off", "Access was revoked before the tool started.");
        const result = await tool.run(request.args, request.files ?? [], { caller: request.caller,
          ...(request.timeoutMs !== undefined ? { timeoutMs: request.timeoutMs } : {}) });
        if (result.ok)
        {
          if (result.file !== undefined && !tool.sensitive)
            return refuse("extension_error", "Only a sensitive tool may return a file body.");
          return finish({ id: request.id, ok: true, profile: profile(), value: result.value,
            ...(result.file !== undefined ? { file: result.file } : {}) }, tool.quiet);
        }
        else if (result.ok === false)
          return refuse(result.code, result.message);
        else throw new Error("Unknown tool result.");
      }
      catch
      {
        return refuse("extension_error", "The tool could not read its data. Reload the extension and try again.");
      }
    }
    else throw new Error("Unknown operation.");
  };
}
