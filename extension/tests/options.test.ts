import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { mountSettings } from "../src/options.ts";
import type { PageData, PanelMount, StatusData } from "../src/pageData.ts";

const windows: JSDOM[] = [];
afterEach(() => windows.splice(0).forEach(dom => dom.window.close()));

type Listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;

async function setup(options: { hash?: string; panels?: Record<string, PanelMount>; granted?: boolean } = {})
{
  const dom = new JSDOM(readFileSync(new URL("../options.html", import.meta.url), "utf8"), { url: `https://settings.test/options.html${options.hash ?? ""}` });
  windows.push(dom);
  const document = dom.window.document;
  const tool = (id: string, section: string, group: string, enabled: boolean, hosts: string[] = []) =>
    ({ id, title: `${id} tool`, section, group, hosts, enabled, sensitive: false });
  const profile = { instanceId: "00000000-0000-4000-8000-000000000000", label: null, agentAccess: false, extensionVersion: "0.7.0", protocolVersion: 1,
    tools: [tool("slack.api", "appdata", "slack", true, ["https://*.slack.com/*"]), tool("slack.cookies", "appdata", "slack", false, ["https://*.slack.com/*"]),
      tool("page.read", "page", "control", true), tool("page.act", "page", "control", false), tool("page.input", "page", "control", false)] };
  const data: PageData = { profile, sections: [{ id: "appdata", title: "App data" }, { id: "page", title: "Page control" }, { id: "empty", title: "Empty" }],
    groups: [{ section: "appdata", id: "slack", title: "Slack" },
      { section: "page", id: "control", title: "Page control", panel: "siteAccess", permissionNote: "Only on approved sites.",
        switches: [{ id: "page", title: "Allow page control", tools: ["page.read", "page.act"] },
          { id: "trusted", title: "Allow trusted input", tools: ["page.input"], note: "Debugger bar." }] }],
    connection: { state: "connected", error: "" },
    log: [{ at: "2026-01-01T10:00:00Z", tool: "page.read", caller: "claude", outcome: "ok" }, { at: "2026-01-01T10:00:01Z", tool: "page.input", caller: "claude", outcome: "tool_denied" },
      { at: "2026-01-01T10:00:02Z", tool: "slack.api", caller: "slack-sync", outcome: "ok" }, { at: "2026-01-01T10:00:03Z", tool: "page.act", caller: "claude", outcome: "tool_args_invalid" }] };
  const status: StatusData = { connection: data.connection, facts: [], switches: { "page-control-trusted": "Debugger: attached to 1 tab · working" } };
  const saved: Record<string, unknown> = { instanceId: profile.instanceId, enabledTools: ["slack.api", "page.read"] };
  const storage = { get: vi.fn(() => Promise.resolve(structuredClone(saved))), set: vi.fn((value: Record<string, unknown>) => { Object.assign(saved, value); return Promise.resolve(); }) };
  const listeners: Listener[] = [];
  const changes = { addListener: vi.fn((listener: Listener) => listeners.push(listener)) } as unknown as Pick<typeof chrome.storage.onChanged, "addListener">;
  const runtime = { sendMessage: vi.fn((request: { op?: string }) => Promise.resolve(request.op === "status" ? status : request.op === "clear-log" ? { ok: true } : data)) } as unknown as
    Pick<typeof chrome.runtime, "sendMessage">;
  const permissions = { request: vi.fn(() => Promise.resolve(options.granted ?? false)), remove: vi.fn(() => Promise.resolve(true)), contains: vi.fn(() => Promise.resolve(true)) };
  await mountSettings(document, runtime, storage, changes, permissions, "register", options.panels ?? { siteAccess: () => Promise.resolve() });
  const visible = () => [...document.querySelectorAll<HTMLElement>("#sections > section")].filter(section => !section.hidden).map(section => section.id);
  const emit = (changed: Record<string, chrome.storage.StorageChange>) => listeners.forEach(listener => listener(changed, "local"));
  return { dom, document, saved, runtime, permissions, status, visible, emit };
}

it("builds the sidebar from the registry sections and groups, with enabled counts, and no tab bar", async () =>
{
  const { document } = await setup();
  expect(document.querySelector("[role=tab]")).toBeNull();
  const links = [...document.querySelectorAll<HTMLAnchorElement>("#nav-links a")];
  expect(links.map(link => link.getAttribute("href"))).toEqual(["#profile", "#appdata-slack", "#page-control", "#log"]);
  expect(links.map(link => link.querySelector(".name")!.textContent)).toEqual(["Profile and access", "Slack", "Page control", "Activity log"]);
  expect([...document.querySelectorAll("#nav-links h2")].map(node => node.textContent)).toEqual(["Overview", "App data", "Page control", "Activity"]);
  expect(links[1].querySelector(".count")!.textContent).toBe("1/2");
  // Page control counts its two switch cards, and a partly enabled switch does not count.
  expect(links[2].querySelector(".count")!.textContent).toBe("0/2");
  // The tool_args_invalid entry is an agent error and does not count as refused.
  expect(links[3].querySelector(".badge")!.textContent).toBe("1 refused");
  expect([...document.querySelectorAll<HTMLOptionElement>("#nav-select option")].map(option => option.value)).toEqual(["profile", "appdata-slack", "page-control", "log"]);
  expect(document.getElementById("header-version")!.textContent).toBe(" · v0.7.0");
});

it("shows one section per hash, remembers it for the popup, and falls back to the profile", async () =>
{
  const { dom, document, saved, visible } = await setup({ hash: "#page-control" });
  expect(visible()).toEqual(["section-page-control"]);
  expect(document.querySelector("a[href=\"#page-control\"]")!.getAttribute("aria-current")).toBe("page");
  await vi.waitFor(() => expect(saved.settingsSection).toBe("page-control"));
  dom.window.location.hash = "#log";
  await vi.waitFor(() => expect(visible()).toEqual(["section-log"]));
  expect(saved.settingsSection).toBe("log");
  dom.window.location.hash = "#unknown";
  await vi.waitFor(() => expect(visible()).toEqual(["section-profile"]));
  const select = document.getElementById("nav-select") as HTMLSelectElement;
  select.value = "appdata-slack";
  select.dispatchEvent(new dom.window.Event("change"));
  await vi.waitFor(() => expect(visible()).toEqual(["section-appdata-slack"]));
});

it("saves a per-tool choice and a group switch, and keeps a tool off when its site permission is declined", async () =>
{
  const { document, saved, permissions } = await setup({ hash: "#appdata-slack" });
  const cookies = document.querySelector<HTMLInputElement>("[data-tool=\"slack.cookies\"]")!;
  expect(document.getElementById("section-appdata-slack")!.textContent).toContain("https://*.slack.com/*");
  cookies.click();
  expect(permissions.request).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(document.getElementById("message")!.textContent).toContain("declined"));
  expect(cookies.checked).toBe(false);
  const page = document.querySelector<HTMLInputElement>("[data-switch=page]")!;
  expect(page.indeterminate).toBe(true);
  page.click();
  await vi.waitFor(() => expect(saved.enabledTools).toEqual(["slack.api", "page.read", "page.act"]));
  await vi.waitFor(() => expect(page.disabled).toBe(false));
  expect(page.checked).toBe(true);
  expect(document.querySelector("a[href=\"#page-control\"] .count")!.textContent).toBe("1/2");
});

it("allows a whole group with one switch and one site prompt, and redraws the rows, cards and count", async () =>
{
  const { document, saved, permissions } = await setup({ hash: "#appdata-slack", granted: true });
  const slack = document.querySelector<HTMLInputElement>("[data-all=appdata-slack]")!;
  expect(slack.indeterminate).toBe(true);
  expect(slack.closest(".card")!.textContent).toContain("Sites: https://*.slack.com/*");
  slack.click();
  expect(permissions.request).toHaveBeenCalledExactlyOnceWith({ origins: ["https://*.slack.com/*"] });
  await vi.waitFor(() => expect(saved.grantedUnits).toEqual(["appdata-slack"]));
  await vi.waitFor(() => expect(slack.disabled).toBe(false));
  expect(saved.enabledTools).toEqual(["slack.api", "page.read", "slack.cookies"]);
  expect(slack.checked).toBe(true);
  expect(document.querySelector<HTMLInputElement>("[data-tool=\"slack.cookies\"]")!.checked).toBe(true);
  expect(document.querySelector("a[href=\"#appdata-slack\"] .count")!.textContent).toBe("2/2");
  const page = document.querySelector<HTMLInputElement>("[data-all=page-control]")!;
  page.click();
  await vi.waitFor(() => expect(saved.grantedUnits).toEqual(["appdata-slack", "page-control-page", "page-control-trusted"]));
  await vi.waitFor(() => expect(page.disabled).toBe(false));
  expect([...document.querySelectorAll<HTMLInputElement>("[data-switch]")].map(toggle => toggle.checked)).toEqual([true, true]);
  expect(document.querySelector("a[href=\"#page-control\"] .count")!.textContent).toBe("2/2");
});

it("renders switch cards with their tools as chips and the live line the status gives for a switch", async () =>
{
  const { document } = await setup({ hash: "#page-control" });
  const cards = [...document.querySelectorAll("#section-page-control .card:not(.all)")];
  expect(cards).toHaveLength(2);
  expect([...cards[0].querySelectorAll(".chip")].map(chip => chip.textContent)).toEqual(["page.read tool", "page.act tool"]);
  expect(cards[0].textContent).toContain("Only on approved sites.");
  expect(cards[0].querySelector<HTMLElement>("[data-live]")!.hidden).toBe(true);
  expect(cards[1].textContent).toContain("Debugger bar.");
  const live = cards[1].querySelector<HTMLElement>("[data-live]")!;
  expect(live.dataset.live).toBe("page-control-trusted");
  expect(live.hidden).toBe(false);
  expect(live.textContent).toBe("Debugger: attached to 1 tab · working");
});

it("mounts the group's panel inside its section and badges pending rows in the sidebar", async () =>
{
  const panels: Record<string, PanelMount> = { siteAccess: (container, onRender) =>
  {
    container.innerHTML = "<table><tr data-pending=\"site\"><td>https://support.example</td></tr></table>";
    onRender();
    return Promise.resolve();
  } };
  const { document } = await setup({ panels });
  expect(document.querySelector("#section-page-control [data-panel=siteAccess]")!.textContent).toContain("https://support.example");
  const badge = document.querySelector<HTMLElement>("a[href=\"#page-control\"] .badge")!;
  expect(badge.hidden).toBe(false);
  expect(badge.textContent).toBe("1");
});

it("filters the activity log by tool, caller and result, follows storage changes and clears it", async () =>
{
  const { dom, document, runtime, emit } = await setup({ hash: "#log" });
  const rows = () => [...document.querySelectorAll("#log-rows tr")].map(row => [...row.querySelectorAll("td")].slice(1).map(cell => cell.textContent).join(" "));
  expect(rows()).toEqual(["page.act claude tool_args_invalid (agent error)", "slack.api slack-sync ok", "page.input claude tool_denied", "page.read claude ok"]);
  expect(document.querySelector("#log-rows .agent-error")!.textContent).toBe("tool_args_invalid (agent error)");
  expect(document.getElementById("log-count")!.textContent).toBe("4 shown · 4 of 200 kept");
  const tool = document.getElementById("log-tool") as HTMLSelectElement;
  expect([...tool.options].map(option => option.textContent)).toEqual(["Tool: all", "Tool: page.act", "Tool: page.input", "Tool: page.read", "Tool: slack.api"]);
  const caller = document.getElementById("log-caller") as HTMLSelectElement;
  caller.value = "claude";
  caller.dispatchEvent(new dom.window.Event("change"));
  expect(rows()).toEqual(["page.act claude tool_args_invalid (agent error)", "page.input claude tool_denied", "page.read claude ok"]);
  document.querySelector<HTMLButtonElement>("[data-outcome=\"agent-error\"]")!.click();
  expect(rows()).toEqual(["page.act claude tool_args_invalid (agent error)"]);
  document.querySelector<HTMLButtonElement>("[data-outcome=\"refused\"]")!.click();
  expect(rows()).toEqual(["page.input claude tool_denied"]);
  expect(document.querySelector("[data-outcome=\"refused\"]")!.getAttribute("aria-pressed")).toBe("true");
  emit({ requestLog: { newValue: [{ at: "2026-01-01T11:00:00Z", tool: "page.act", caller: "claude", outcome: "permission_missing" }] } });
  expect(rows()).toEqual(["page.act claude permission_missing"]);
  expect(document.getElementById("log-count")!.textContent).toBe("1 shown · 1 of 200 kept");
  emit({ requestLog: { newValue: [{ at: "2026-01-01T12:00:00Z", tool: "slack.api", caller: "slack-sync", outcome: "ok" }] } });
  expect(caller.value).toBe("");
  expect(document.getElementById("log-rows")!.textContent).toBe("No request matches the filters.");
  document.querySelector<HTMLButtonElement>("[data-outcome=\"all\"]")!.click();
  expect(rows()).toEqual(["slack.api slack-sync ok"]);
  document.getElementById("log-clear")!.click();
  await vi.waitFor(() => expect(document.getElementById("message")!.textContent).toBe("Request log cleared."));
  expect(runtime.sendMessage).toHaveBeenCalledWith({ op: "clear-log" });
  expect(document.getElementById("log-rows")!.textContent).toBe("No requests yet.");
});

it("saves the profile label and Agent access, and follows an Agent access change made in the popup", async () =>
{
  const { dom, document, saved, emit } = await setup();
  const label = document.getElementById("profile-label") as HTMLInputElement;
  label.value = " work ";
  document.getElementById("label-form")!.dispatchEvent(new dom.window.Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(saved.label).toBe("work"));
  await vi.waitFor(() => expect(document.getElementById("header-label")!.textContent).toBe("work"));
  const access = document.getElementById("agent-access") as HTMLInputElement;
  access.click();
  await vi.waitFor(() => expect(saved.agentAccess).toBe(true));
  emit({ agentAccess: { newValue: false } });
  expect(access.checked).toBe(false);
  expect(document.getElementById("connection")!.textContent).toBe("Agent channel: connected");
  expect(document.getElementById("registration")!.hidden).toBe(true);
});
