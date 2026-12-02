import { expect, it, vi } from "vitest";
import { grantUnits, Grants } from "../src/grants.ts";
import { ProfileState } from "../src/profileState.ts";
import type { ToolInfo } from "../../shared/protocol.ts";

function setup()
{
  const data: Record<string, unknown> = {};
  const storage = { get: vi.fn(() => Promise.resolve(structuredClone(data))), set: vi.fn((value: Record<string, unknown>) => { Object.assign(data, value); return Promise.resolve(); }) };
  const state = new ProfileState(storage);
  const tools: ToolInfo[] = ["one", "two"].map(id => ({ id, section: "test", group: "test", title: id, hosts: ["https://example.com/*"], sensitive: true, enabled: false }));
  const permissions = { request: vi.fn(() => Promise.resolve(true)), remove: vi.fn(() => Promise.resolve(true)), contains: vi.fn(() => Promise.resolve(true)) };
  return { state, tools, storage, permissions, grants: new Grants(state, tools, [], permissions) };
}

it("requests permission during the user gesture and leaves a refused tool disabled", async () =>
{
  const s = setup();
  s.permissions.request.mockResolvedValue(false);
  const pending = s.grants.setEnabled("one", true);
  expect(s.permissions.request).toHaveBeenCalledExactlyOnceWith({ origins: ["https://example.com/*"] });
  expect(s.storage.get).not.toHaveBeenCalled();
  expect(await pending).toBe(false);
  expect((await s.state.read()).enabledTools).toEqual([]);
});

it("keeps shared origins until the last enabled tool is disabled", async () =>
{
  const s = setup();
  await s.grants.setEnabled("one", true);
  await s.grants.setEnabled("two", true);
  await s.grants.setEnabled("one", false);
  expect(s.permissions.remove).not.toHaveBeenCalled();
  expect((await s.state.read()).enabledTools).toEqual(["two"]);
  await s.grants.setEnabled("two", false);
  expect(s.permissions.remove).toHaveBeenCalledExactlyOnceWith({ origins: ["https://example.com/*"] });
  expect((await s.state.read()).enabledTools).toEqual([]);
});

it("trims labels, stores empty as null and keeps tool choices on master off", async () =>
{
  const s = setup();
  await s.state.setLabel("  work  ");
  expect((await s.state.read()).label).toBe("work");
  await s.state.setLabel("  ");
  expect((await s.state.read()).label).toBeNull();
  await s.grants.setEnabled("one", true);
  await s.state.setAgentAccess(true);
  await s.state.setAgentAccess(false);
  expect(await s.state.read()).toMatchObject({ agentAccess: false, enabledTools: ["one"] });
});

it("finishes an enable in the background when the popup closed during the permission prompt", async () =>
{
  const s = setup();
  s.permissions.request.mockReturnValue(new Promise(() => {}));
  void s.grants.setEnabled("one", true);
  await vi.waitFor(async () => expect((await s.state.read()).pendingTool).toBe("one"));
  expect((await s.state.read()).enabledTools).toEqual([]);
  await new Grants(s.state, s.tools, [], s.permissions).completePending();
  expect(await s.state.read()).toMatchObject({ enabledTools: ["one"], pendingTool: null });
});

it("keeps a pending tool disabled while its site permission is missing", async () =>
{
  const s = setup();
  await s.state.setPendingTool("one");
  s.permissions.contains.mockResolvedValue(false);
  await s.grants.completePending();
  expect(await s.state.read()).toMatchObject({ enabledTools: [], pendingTool: "one" });
});

it("clears the pending mark when the permission is declined", async () =>
{
  const s = setup();
  s.permissions.request.mockResolvedValue(false);
  expect(await s.grants.setEnabled("one", true)).toBe(false);
  expect((await s.state.read()).pendingTool).toBeNull();
});

function unitSetup()
{
  const s = setup();
  const local = ["read", "act", "input"].map(id => ({ id: `page.${id}`, section: "page", group: "control", title: id, hosts: [], sensitive: false, enabled: false }));
  const tools = [...s.tools, ...local];
  const groups = [{ section: "test", id: "test", title: "Test" }, { section: "page", id: "control", title: "Page",
    switches: [{ id: "page", title: "Page", tools: ["page.read", "page.act"] }, { id: "trusted", title: "Trusted", tools: ["page.input"] }] }];
  return { ...s, tools, groups, grants: new Grants(s.state, tools, grantUnits(groups, tools), s.permissions) };
}

it("builds one unit per switch, else one per group", () =>
{
  const { tools, groups } = unitSetup();
  expect(grantUnits(groups, tools)).toEqual([{ key: "test-test", tools: ["one", "two"] },
    { key: "page-control-page", tools: ["page.read", "page.act"] }, { key: "page-control-trusted", tools: ["page.input"] }]);
});

it("grants several units in one write with one site prompt for all their hosts", async () =>
{
  const s = unitSetup();
  expect(await s.grants.setUnitsEnabled(["test-test", "page-control-page"], true)).toBe(true);
  expect(s.permissions.request).toHaveBeenCalledExactlyOnceWith({ origins: ["https://example.com/*"] });
  expect(await s.state.read()).toMatchObject({ enabledTools: ["one", "two", "page.read", "page.act"], grantedUnits: ["test-test", "page-control-page"] });
  await s.grants.setUnitsEnabled(["test-test"], false);
  expect(s.permissions.remove).toHaveBeenCalledExactlyOnceWith({ origins: ["https://example.com/*"] });
  expect(await s.state.read()).toMatchObject({ enabledTools: ["page.read", "page.act"], grantedUnits: ["page-control-page"] });
});

it("leaves the units off when their site prompt is declined, and asks nothing for units without hosts", async () =>
{
  const s = unitSetup();
  s.permissions.request.mockResolvedValue(false);
  expect(await s.grants.setUnitsEnabled(["test-test"], true)).toBe(false);
  expect(await s.state.read()).toMatchObject({ enabledTools: [], grantedUnits: null });
  expect(await s.grants.setUnitsEnabled(["page-control-trusted"], true)).toBe(true);
  expect(s.permissions.request).toHaveBeenCalledOnce();
});

it("drops the unit when one of its tools is turned off, and grants it again when the last tool is turned on", async () =>
{
  const s = unitSetup();
  await s.grants.setUnitsEnabled(["page-control-page"], true);
  await s.grants.setEnabled("page.act", false);
  expect(await s.state.read()).toMatchObject({ enabledTools: ["page.read"], grantedUnits: [] });
  await s.grants.setEnabled("page.act", true);
  expect(await s.state.read()).toMatchObject({ enabledTools: ["page.read", "page.act"], grantedUnits: ["page-control-page"] });
});

it("enables a tool a new version added to a granted unit, once its site is permitted", async () =>
{
  const s = unitSetup();
  await s.state.setGrants(["page.read"], ["page-control-page", "test-test"]);
  s.permissions.contains.mockResolvedValue(false);
  await s.grants.sync();
  expect((await s.state.read()).enabledTools).toEqual(["page.read", "page.act"]);
  s.permissions.contains.mockResolvedValue(true);
  await s.grants.sync();
  expect((await s.state.read()).enabledTools).toEqual(["page.read", "page.act", "one", "two"]);
});

it("migrates a profile from before units: a unit is granted when all its tools are enabled", async () =>
{
  const s = unitSetup();
  await s.state.setGrants(["page.read", "page.input", "one"]);
  await s.grants.sync();
  expect(await s.state.read()).toMatchObject({ enabledTools: ["page.read", "page.input", "one"], grantedUnits: ["page-control-trusted"] });
});
