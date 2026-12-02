import type { ToolInfo } from "../../shared/protocol.ts";
import { sectionId, switchKey } from "./pageData.ts";
import type { ProfileState } from "./profileState.ts";
import type { ToolGroup } from "./tools/browserTool.ts";

type GrantTool = Pick<ToolInfo, "id" | "hosts">;

// What the user approves as one choice: a group switch, else a whole group. A granted unit also covers tools a later version adds to it.
export type GrantUnit = { key: string; tools: string[] };

export function grantUnits(groups: readonly ToolGroup[], tools: readonly Pick<ToolInfo, "id" | "section" | "group">[]): GrantUnit[]
{
  return groups.flatMap(group =>
  {
    const own = tools.filter(tool => tool.section === group.section && tool.group === group.id).map(tool => tool.id);
    return group.switches ? group.switches.map(item => ({ key: switchKey(group, item), tools: own.filter(id => item.tools.includes(id)) }))
      : [{ key: sectionId(group), tools: own }];
  });
}

export class Grants
{
  private state: ProfileState;
  private tools: readonly GrantTool[];
  private units: readonly GrantUnit[];
  private permissions: Pick<typeof chrome.permissions, "request" | "remove" | "contains">;

  constructor(state: ProfileState, tools: readonly GrantTool[], units: readonly GrantUnit[], permissions: Pick<typeof chrome.permissions, "request" | "remove" | "contains">)
  {
    this.state = state;
    this.tools = tools;
    this.units = units;
    this.permissions = permissions;
  }

  async setEnabled(id: string, enabled: boolean): Promise<boolean>
  {
    const tool = this.tools.find(item => item.id === id);
    if (!tool)
      throw new Error("Unknown tool. Reload the settings page.");
    if (enabled)
    {
      // The permission request must happen synchronously in the click handler's user gesture.
      const granted = tool.hosts.length ? this.permissions.request({ origins: tool.hosts }) : Promise.resolve(true);
      // Brave's permission prompt can close the popup before the request resolves;
      // completePending in the background then finishes the grant.
      const marked = this.state.setPendingTool(id);
      if (!await granted)
      {
        await marked;
        await this.state.setPendingTool(null);
        return false;
      }
      await marked;
      await this.enable([id]);
      await this.state.setPendingTool(null);
      return true;
    }
    else if (enabled === false)
    {
      await this.disable([id], this.units.filter(unit => unit.tools.includes(id)).map(unit => unit.key));
      return false;
    }
    else throw new Error("Unknown grant state.");
  }

  // One choice for several units, such as a switch card or a group's "Allow all": one site prompt for all their hosts.
  async setUnitsEnabled(keys: readonly string[], enabled: boolean): Promise<boolean>
  {
    const units = keys.map(key => this.units.find(unit => unit.key === key));
    if (units.some(unit => !unit))
      throw new Error("Unknown tool group. Reload the settings page.");
    const ids = units.flatMap(unit => unit!.tools);
    if (enabled)
    {
      const hosts = [...new Set(this.tools.filter(tool => ids.includes(tool.id)).flatMap(tool => tool.hosts))];
      // Synchronous in the click handler, like setEnabled; the settings page is a tab, so the prompt cannot close it.
      if (hosts.length && !await this.permissions.request({ origins: hosts }))
        return false;
      const current = await this.state.read();
      await this.state.setGrants([...new Set([...current.enabledTools, ...ids])], [...new Set([...current.grantedUnits ?? [], ...keys])]);
      return true;
    }
    else if (enabled === false)
    {
      await this.disable(ids, keys);
      return false;
    }
    else throw new Error("Unknown grant state.");
  }

  async completePending(): Promise<void>
  {
    const { pendingTool } = await this.state.read();
    if (!pendingTool)
      return;
    const tool = this.tools.find(item => item.id === pendingTool);
    if (!tool)
      await this.state.setPendingTool(null);
    else if (await this.permissions.contains({ origins: tool.hosts }))
    {
      await this.enable([tool.id]);
      await this.state.setPendingTool(null);
    }
  }

  // Enables the tools a new version added to a granted unit, once their sites are permitted.
  // A profile from before units counts a unit as granted when all its tools are enabled.
  async sync(): Promise<void>
  {
    const current = await this.state.read();
    const granted = current.grantedUnits ?? this.units.filter(unit => unit.tools.every(id => current.enabledTools.includes(id))).map(unit => unit.key);
    const added: string[] = [];
    for (const id of this.units.filter(unit => granted.includes(unit.key)).flatMap(unit => unit.tools))
    {
      const tool = this.tools.find(item => item.id === id)!;
      if (!current.enabledTools.includes(id) && !added.includes(id) && (!tool.hosts.length || await this.permissions.contains({ origins: tool.hosts })))
        added.push(id);
    }
    if (added.length || !current.grantedUnits)
      await this.state.setGrants([...current.enabledTools, ...added], granted);
  }

  private async enable(ids: readonly string[]): Promise<void>
  {
    const current = await this.state.read();
    const enabled = [...new Set([...current.enabledTools, ...ids])];
    const complete = this.units.filter(unit => unit.tools.length && unit.tools.every(id => enabled.includes(id))).map(unit => unit.key);
    await this.state.setGrants(enabled, [...new Set([...current.grantedUnits ?? [], ...complete])]);
  }

  private async disable(ids: readonly string[], keys: readonly string[]): Promise<void>
  {
    const current = await this.state.read();
    const remaining = current.enabledTools.filter(item => !ids.includes(item));
    await this.state.setGrants(remaining, (current.grantedUnits ?? []).filter(key => !keys.includes(key)));
    const needed = new Set(this.tools.filter(item => remaining.includes(item.id)).flatMap(item => item.hosts));
    const unused = [...new Set(this.tools.filter(item => ids.includes(item.id)).flatMap(item => item.hosts))].filter(host => !needed.has(host));
    if (unused.length)
      await this.permissions.remove({ origins: unused });
  }
}
