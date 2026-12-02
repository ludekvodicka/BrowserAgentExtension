import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { mountPopup } from "../src/popup.ts";
import type { PageData, PanelMount, StatusData } from "../src/pageData.ts";

const windows: JSDOM[] = [];
afterEach(() => windows.splice(0).forEach(dom => dom.window.close()));

async function setup(options: { panels?: Record<string, PanelMount>; saved?: Record<string, unknown>; log?: PageData["log"] } = {})
{
  const dom = new JSDOM(readFileSync(new URL("../popup.html", import.meta.url), "utf8"));
  windows.push(dom);
  const document = dom.window.document;
  const profile = { instanceId: "00000000-0000-4000-8000-000000000000", label: "work", agentAccess: true, extensionVersion: "0.1.0", protocolVersion: 1,
    tools: ["first", "second", "third"].map((id, index) => ({ id, title: `${id} tool`, section: "page", group: "control", hosts: [], enabled: index < 2, sensitive: false })) };
  const data: PageData = { profile, sections: [{ id: "page", title: "Page control" }, { id: "debug", title: "Debug" }],
    groups: [{ section: "page", id: "control", title: "Page control", panel: "siteAccess" }, { section: "debug", id: "console", title: "Debug", panel: "debugAccess" }],
    connection: { state: "disconnected", error: "Specified native messaging host not found." },
    log: options.log ?? Array.from({ length: 7 }, (_, index) => ({ at: `2026-01-01T10:00:0${index}Z`, tool: `tool.${index}`, caller: "cli", outcome: index === 6 ? "tool_denied" : "ok" })) };
  const status: StatusData = { connection: data.connection, facts: [{ label: "Approved sites", value: "4" }, { label: "Debugger", value: "Attached to 1 tab · detaches in 12 s" }],
    switches: { "page-control-trusted": "Debugger: attached" } };
  const saved: Record<string, unknown> = { instanceId: profile.instanceId, ...options.saved };
  const storage = { get: vi.fn(() => Promise.resolve(structuredClone(saved))), set: vi.fn((value: Record<string, unknown>) => { Object.assign(saved, value); return Promise.resolve(); }) };
  const runtime = { sendMessage: vi.fn((request: { op?: string }) => Promise.resolve(request.op === "status" ? status : data)) } as unknown as Pick<typeof chrome.runtime, "sendMessage">;
  const openSettings = vi.fn(() => Promise.resolve());
  const panels = options.panels ?? { siteAccess: () => Promise.resolve(), debugAccess: () => Promise.resolve() };
  await mountPopup(document, runtime, storage, "node /fixture/cli/browserAgent.ts register", openSettings, panels);
  return { dom, document, saved, runtime, openSettings };
}

it("has no tab bar and no tool settings: only state, Agent access, facts, recent requests and two buttons", async () =>
{
  const { document } = await setup();
  expect(document.querySelector("[role=tab], [role=tablist], nav")).toBeNull();
  expect(document.querySelectorAll("[data-tool], [data-switch]")).toHaveLength(0);
  expect(document.getElementById("header-label")!.textContent).toBe("work");
  expect(document.getElementById("header-text")!.textContent).toBe("Not connected");
  expect(document.getElementById("error")!.textContent).toContain("host not found");
  expect(document.getElementById("registration")!.hidden).toBe(false);
  expect(document.getElementById("registration-command")!.textContent).toBe("node /fixture/cli/browserAgent.ts register");
  expect((document.getElementById("agent-access") as HTMLInputElement).checked).toBe(true);
  expect([...document.querySelectorAll("#facts dt, #facts dd")].map(node => node.textContent))
    .toEqual(["Enabled tools", "2 of 3", "Approved sites", "4", "Debugger", "Attached to 1 tab · detaches in 12 s"]);
  expect([...document.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Open full log", "Settings ↗"]);
});

it("lists the newest 5 requests first, marks a refusal and shows invalid arguments as an agent error", async () =>
{
  const { document } = await setup();
  const rows = [...document.querySelectorAll("#requests li")];
  expect(rows).toHaveLength(5);
  expect(rows[0].textContent).toContain("tool.6 · cli");
  expect(rows[0].querySelector(".refused")!.textContent).toBe("tool_denied");
  expect(rows[4].textContent).toContain("tool.2 · cli");
  const invalid = await setup({ log: [{ at: "2026-01-01T10:00:00Z", tool: "page.act", caller: "cli", outcome: "tool_args_invalid" }] });
  const agentError = invalid.document.querySelector("#requests li .agent-error")!;
  expect(agentError.textContent).toBe("tool_args_invalid (agent error)");
  expect(invalid.document.querySelector("#requests .refused")).toBeNull();
  const empty = await setup({ log: [] });
  expect(empty.document.getElementById("requests")!.textContent).toBe("No requests yet.");
});

it("saves Agent access from the popup", async () =>
{
  const { document, saved } = await setup();
  const access = document.getElementById("agent-access") as HTMLInputElement;
  access.click();
  await vi.waitFor(() => expect(saved.agentAccess).toBe(false));
  await vi.waitFor(() => expect(document.getElementById("message")!.textContent).toBe("Agent access is off."));
});

it("opens the settings page at the log, and at the last used section", async () =>
{
  const { document, openSettings } = await setup({ saved: { settingsSection: "page-control" } });
  document.getElementById("open-log")!.click();
  expect(openSettings).toHaveBeenLastCalledWith("log");
  document.getElementById("open-settings")!.click();
  await vi.waitFor(() => expect(openSettings).toHaveBeenLastCalledWith("page-control"));
  const first = await setup();
  first.document.getElementById("open-settings")!.click();
  await vi.waitFor(() => expect(first.openSettings).toHaveBeenLastCalledWith("profile"));
});

it("shows the Waiting card only while a panel renders a row, and counts the pending ones", async () =>
{
  let site: (rows: string[]) => void = () => {};
  const panels: Record<string, PanelMount> = {
    siteAccess: (container, onRender) =>
    {
      site = rows =>
      {
        container.innerHTML = rows.join("");
        onRender();
      };
      return Promise.resolve();
    },
    debugAccess: (container, onRender) =>
    {
      container.innerHTML = "<div class=\"waiting-row\" data-pending=\"debug\">Debug access</div>";
      onRender();
      return Promise.resolve();
    },
  };
  const { document } = await setup({ panels });
  const waiting = document.getElementById("waiting")!;
  const title = document.getElementById("waiting-title")!;
  expect(waiting.hidden).toBe(false);
  expect(title.textContent).toBe("Waiting for you · 1");
  expect([...document.querySelectorAll("#waiting-panels > [data-panel]")].map(node => (node as HTMLElement).dataset.panel)).toEqual(["page-control", "debug-console"]);
  site(["<div class=\"waiting-row\" data-pending=\"site\">Site access</div>"]);
  expect(title.textContent).toBe("Waiting for you · 2");
  document.querySelector("[data-panel=debug-console]")!.replaceChildren();
  site(["<div class=\"waiting-row\">This tab</div>"]);
  expect(waiting.hidden).toBe(false);
  expect(title.hidden).toBe(true);
  site([]);
  expect(waiting.hidden).toBe(true);
});

it("refuses a tool group panel that no renderer was registered for", async () =>
{
  await expect(setup({ panels: { siteAccess: () => Promise.resolve() } })).rejects.toThrow("No renderer registered");
});
