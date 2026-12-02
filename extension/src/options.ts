import { isRecord } from "../../shared/protocol.ts";
import type { ProfileInfo } from "../../shared/protocol.ts";
import { grantUnits, Grants } from "./grants.ts";
import { connectionText, formatTime, outcomeElement, renderConnection, sectionId, switchKey } from "./pageData.ts";
import type { PageData, PanelMount, StatusData } from "./pageData.ts";
import { ProfileState } from "./profileState.ts";
import { requestLogLimit } from "./requestLog.ts";
import type { RequestLogEntry } from "./requestLog.ts";
import type { GroupSwitch, ToolGroup } from "./tools/browserTool.ts";

type Tools = ProfileInfo["tools"];
// refresh redraws every tool choice after any of them changed: a switch or "Allow all" changes the rows and cards of its group.
type Context = { document: Document; grants: Grants; message: HTMLElement; refresh: (() => void)[]; changed: () => void };

function element<K extends keyof HTMLElementTagNameMap>(document: Document, tag: K, text = "", className = ""): HTMLElementTagNameMap[K]
{
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function checkbox(document: Document, tools: Tools): { toggle: HTMLInputElement; show: () => void }
{
  const toggle = element(document, "input");
  toggle.type = "checkbox";
  const show = () =>
  {
    toggle.checked = tools.every(tool => tool.enabled);
    toggle.indeterminate = !toggle.checked && tools.some(tool => tool.enabled);
  };
  show();
  return { toggle, show };
}

// Saves one tool choice; every choice is locked while it runs, because the stored grants of a group change together.
function choose(context: Context, toggle: HTMLInputElement, tools: Tools, save: (desired: boolean) => Promise<boolean>): void
{
  const { document, message } = context;
  toggle.addEventListener("change", () =>
  {
    const desired = toggle.checked;
    const controls = document.querySelectorAll<HTMLInputElement>("[data-tool], [data-switch], [data-all]");
    controls.forEach(control => control.disabled = true);
    void save(desired).then(enabled =>
    {
      tools.forEach(tool => tool.enabled = enabled);
      message.textContent = desired && !enabled ? "Site permission was declined. The tools remain off." : "Tool choice saved.";
    }).catch(() => message.textContent = "Could not save the tool choice. Reload the settings page to check the saved state.")
      .finally(() =>
      {
        controls.forEach(control => control.disabled = false);
        context.changed();
      });
  });
}

function renderToolRow(context: Context, panel: HTMLElement, group: ToolGroup, tool: Tools[number]): void
{
  const { document, grants } = context;
  const row = element(document, "div", "", "tool");
  const label = element(document, "label");
  const { toggle, show } = checkbox(document, [tool]);
  toggle.dataset.tool = tool.id;
  label.append(toggle, document.createTextNode(tool.title));
  row.append(label, element(document, "p", tool.hosts.join(", ") || group.permissionNote || "No website permission required", "hosts muted"));
  panel.append(row);
  context.refresh.push(show);
  choose(context, toggle, [tool], desired => grants.setEnabled(tool.id, desired));
}

function renderCard(context: Context, panel: HTMLElement, title: string, note: string, tools: Tools, keys: string[], className = "card"):
  { toggle: HTMLInputElement; text: HTMLElement }
{
  const { document, grants } = context;
  const card = element(document, "div", "", className);
  const label = element(document, "label");
  const { toggle, show } = checkbox(document, tools);
  const text = element(document, "span");
  text.append(element(document, "strong", title), element(document, "span", note, "muted"));
  label.append(toggle, text);
  card.append(label);
  panel.append(card);
  context.refresh.push(show);
  choose(context, toggle, tools, desired => grants.setUnitsEnabled(keys, desired));
  return { toggle, text };
}

function renderSwitchCard(context: Context, panel: HTMLElement, group: ToolGroup, item: GroupSwitch, tools: Tools): void
{
  const { document } = context;
  const { toggle, text } = renderCard(context, panel, item.title, item.note ?? group.permissionNote ?? "No website permission required", tools, [switchKey(group, item)]);
  toggle.dataset.switch = item.id;
  const chips = element(document, "span", "", "chips");
  chips.append(...tools.map(tool => element(document, "span", tool.title, "chip")));
  const live = element(document, "div", "", "live");
  live.dataset.live = switchKey(group, item);
  live.hidden = true;
  text.append(chips, live);
}

// The group's one choice for everything in it; the switches or rows below stay for exceptions.
function renderAllCard(context: Context, panel: HTMLElement, group: ToolGroup, tools: Tools): void
{
  const hosts = [...new Set(tools.flatMap(tool => tool.hosts))];
  const keys = group.switches ? group.switches.map(item => switchKey(group, item)) : [sectionId(group)];
  const sites = hosts.length ? `Sites: ${hosts.join(", ")}. ` : "";
  const { toggle } = renderCard(context, panel, `Allow all of ${group.title}`,
    `${sites}Also covers tools a later version adds here. Turn one off below to keep it as an exception.`, tools, keys, "card all");
  toggle.dataset.all = sectionId(group);
}

// One section and one sidebar entry per tool group of the registry data; a new group needs no change here.
function renderGroupSections(context: Context, data: PageData, before: HTMLElement, panels: Record<string, PanelMount>,
  navigation: HTMLElement, select: HTMLSelectElement): { mounts: (() => Promise<void>)[]; counts: () => void }
  {
  const { document } = context;
  const mounts: (() => Promise<void>)[] = [];
  const counters: (() => void)[] = [];
  for (const section of data.sections)
  {
    const sectionGroups = data.groups.filter(group => group.section === section.id);
    if (!sectionGroups.length)
      continue;
    navigation.append(element(document, "h2", section.title));
    const optgroup = element(document, "optgroup");
    optgroup.label = section.title;
    select.append(optgroup);
    for (const group of sectionGroups)
    {
      const id = sectionId(group);
      const tools = data.profile.tools.filter(tool => tool.section === section.id && tool.group === group.id);
      const link = element(document, "a");
      link.href = `#${id}`;
      const count = element(document, "span", "", "count");
      const badge = element(document, "span", "", "badge");
      badge.hidden = true;
      link.append(element(document, "span", group.title, "name"), badge, count);
      navigation.append(link);
      const option = element(document, "option", group.title);
      option.value = id;
      optgroup.append(option);
      const panel = element(document, "section");
      panel.id = `section-${id}`;
      panel.hidden = true;
      panel.append(element(document, "h1", group.title));
      if (section.title !== group.title)
        panel.append(element(document, "p", section.title, "lead"));
      if (group.panel)
      {
        const mount = panels[group.panel];
        if (!mount)
          throw new Error("No renderer registered for this tool group's panel.");
        const custom = element(document, "div");
        custom.dataset.panel = group.panel;
        panel.append(custom);
        const pending = () =>
        {
          const waiting = custom.querySelectorAll("[data-pending]").length;
          badge.hidden = !waiting;
          badge.textContent = String(waiting);
        };
        mounts.push(() => mount(custom, pending));
      }
      panel.append(element(document, "h2", group.switches ? "Switches" : "Tools"));
      if (tools.length)
        renderAllCard(context, panel, group, tools);
      // The count is of the switches or rows the section shows: a switch counts when all its tools are on.
      const items = group.switches ? group.switches.map(item => tools.filter(tool => item.tools.includes(tool.id))) : tools.map(tool => [tool]);
      if (group.switches)
        group.switches.forEach((item, index) => renderSwitchCard(context, panel, group, item, items[index]));
      else for (const tool of tools)
        renderToolRow(context, panel, group, tool);
      counters.push(() => { count.textContent = `${items.filter(item => item.every(tool => tool.enabled)).length}/${items.length}`; });
      before.before(panel);
    }
  }
  return { mounts, counts: () => counters.forEach(counter => counter()) };
}

function renderLog(document: Document, log: RequestLogEntry[], filter: { tool: string; caller: string; outcome: string }): void
{
  const fill = (select: HTMLSelectElement, values: string[], label: string, selected: string) =>
  {
    select.replaceChildren(...["", ...new Set(values)].map(value =>
    {
      const option = element(document, "option", value ? `${label}: ${value}` : `${label}: all`);
      option.value = value;
      return option;
    }));
    select.value = values.includes(selected) ? selected : "";
    return select.value;
  };
  // A filter value that left the log (rotation, Clear log) falls back to "all" in the select and in the filter.
  filter.tool = fill(document.getElementById("log-tool") as HTMLSelectElement, log.map(entry => entry.tool).sort(), "Tool", filter.tool);
  filter.caller = fill(document.getElementById("log-caller") as HTMLSelectElement, log.map(entry => entry.caller).sort(), "Caller", filter.caller);
  const outcome = filter.outcome;
  const shown = [...log].reverse().filter(entry => (!filter.tool || entry.tool === filter.tool) && (!filter.caller || entry.caller === filter.caller)
    && (outcome === "all" || outcome === "ok" && entry.outcome === "ok" || outcome === "refused" && entry.outcome !== "ok"));
  const rows = document.getElementById("log-rows") as HTMLTableSectionElement;
  rows.replaceChildren();
  for (const entry of shown)
  {
    const row = rows.insertRow();
    row.insertCell().textContent = formatTime(entry.at);
    row.insertCell().textContent = entry.tool;
    row.insertCell().textContent = entry.caller;
    row.insertCell().append(outcomeElement(document, entry.outcome));
  }
  if (!shown.length)
  {
    const empty = rows.insertRow().insertCell();
    empty.colSpan = 4;
    empty.textContent = log.length ? "No request matches the filters." : "No requests yet.";
  }
  document.getElementById("log-count")!.textContent = `${shown.length} shown · ${log.length} of ${requestLogLimit} kept`;
}

export async function mountSettings(document: Document, runtime: Pick<typeof chrome.runtime, "sendMessage">,
  storage: Pick<typeof chrome.storage.local, "get" | "set">, changes: Pick<typeof chrome.storage.onChanged, "addListener">,
  permissions: Pick<typeof chrome.permissions, "request" | "remove" | "contains">, registrationCommand: string,
  panels: Record<string, PanelMount> = {}): Promise<void>
  {
  const data: PageData = await runtime.sendMessage({ op: "page-data" });
  if (!data?.profile)
    throw new Error("Cannot read the profile. Reload the extension.");
  const window = document.defaultView!;
  const state = new ProfileState(storage);
  const label = document.getElementById("profile-label") as HTMLInputElement;
  const access = document.getElementById("agent-access") as HTMLInputElement;
  const message = document.getElementById("message")!;
  const navigation = document.getElementById("nav-links")!;
  const select = document.getElementById("nav-select") as HTMLSelectElement;
  label.value = data.profile.label || "";
  access.checked = data.profile.agentAccess;
  document.getElementById("header-label")!.textContent = data.profile.label || "No label";
  document.getElementById("header-version")!.textContent = ` · v${data.profile.extensionVersion}`;
  document.getElementById("instance")!.textContent = `Instance: ${data.profile.instanceId}`;
  document.getElementById("registration-command")!.textContent = registrationCommand;

  const link = (id: string, title: string) =>
  {
    const node = element(document, "a");
    node.href = `#${id}`;
    node.append(element(document, "span", title, "name"));
    const option = element(document, "option", title);
    option.value = id;
    return { node, option };
  };
  const profile = link("profile", "Profile and access");
  navigation.append(element(document, "h2", "Overview"), profile.node);
  select.append(profile.option);
  let counts = () => {};
  const grants = new Grants(state, data.profile.tools, grantUnits(data.groups, data.profile.tools), permissions);
  const context: Context = { document, grants, message, refresh: [], changed: () => { context.refresh.forEach(show => show()); counts(); } };
  const rendered = renderGroupSections(context, data, document.getElementById("section-log")!, panels, navigation, select);
  counts = rendered.counts;
  counts();
  const log = link("log", "Activity log");
  const refused = element(document, "span", "", "badge refused");
  log.node.append(refused);
  navigation.append(element(document, "h2", "Activity"), log.node);
  select.append(log.option);

  let entries = data.log;
  const filter = { tool: "", caller: "", outcome: "all" };
  const showLog = () =>
  {
    renderLog(document, entries, filter);
    const count = entries.filter(entry => entry.outcome !== "ok").length;
    refused.hidden = !count;
    refused.textContent = `${count} refused`;
  };
  showLog();
  document.getElementById("log-tool")!.addEventListener("change", event => { filter.tool = (event.target as HTMLSelectElement).value; showLog(); });
  document.getElementById("log-caller")!.addEventListener("change", event => { filter.caller = (event.target as HTMLSelectElement).value; showLog(); });
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-outcome]"))
    button.addEventListener("click", () =>
    {
      filter.outcome = button.dataset.outcome!;
      document.querySelectorAll("[data-outcome]").forEach(item => item.setAttribute("aria-pressed", String(item === button)));
      showLog();
    });
  changes.addListener((changed, area) =>
  {
    if (area === "local" && changed.requestLog)
    {
      entries = Array.isArray(changed.requestLog.newValue) ? (changed.requestLog.newValue as RequestLogEntry[]) : [];
      showLog();
    }
  });
  document.getElementById("log-clear")!.addEventListener("click", () => void runtime.sendMessage({ op: "clear-log" }).then((result: unknown) =>
  {
    if (isRecord(result) && result.error)
      throw new Error(typeof result.error === "string" ? result.error : "Could not clear the request log.");
    entries = [];
    showLog();
    message.textContent = "Request log cleared.";
  }).catch(() => message.textContent = "Could not clear the request log."));

  const route = () =>
  {
    const wanted = window.location.hash.slice(1);
    const id = document.getElementById(`section-${wanted}`) ? wanted : "profile";
    for (const section of document.querySelectorAll<HTMLElement>("#sections > section"))
      section.hidden = section.id !== `section-${id}`;
    for (const node of navigation.querySelectorAll("a"))
      if (node.getAttribute("href") === `#${id}`)
        node.setAttribute("aria-current", "page");
      else node.removeAttribute("aria-current");
    select.value = id;
    void storage.set({ settingsSection: id }).catch(() => {});
  };
  window.addEventListener("hashchange", route);
  select.addEventListener("change", () => { window.location.hash = select.value; });
  route();

  const status = (status: StatusData) =>
  {
    renderConnection(document, status.connection);
    document.getElementById("connection")!.textContent = `Agent channel: ${connectionText(status.connection).toLowerCase()}`;
    for (const live of document.querySelectorAll<HTMLElement>("[data-live]"))
    {
      live.textContent = status.switches[live.dataset.live!] ?? "";
      live.hidden = !live.textContent;
    }
  };
  await runtime.sendMessage({ op: "status" }).then(status).catch(() => {});
  const timer = window.setInterval(() => void runtime.sendMessage({ op: "status" }).then(status).catch(() => {}), 1000);
  window.addEventListener("pagehide", () => window.clearInterval(timer), { once: true });

  document.getElementById("label-form")!.addEventListener("submit", event =>
  {
    event.preventDefault();
    void state.setLabel(label.value).then(() =>
    {
      label.value = label.value.trim();
      document.getElementById("header-label")!.textContent = label.value || "No label";
      message.textContent = "Profile label saved.";
    }).catch(() => message.textContent = "Could not save the profile label.");
  });
  access.addEventListener("change", () =>
  {
    access.disabled = true;
    void state.setAgentAccess(access.checked).then(() => { message.textContent = access.checked ? "Agent access is on." : "Agent access is off."; })
      .catch(() => { access.checked = !access.checked; message.textContent = "Could not save agent access."; })
      .finally(() => access.disabled = false);
  });
  changes.addListener((changed, area) =>
  {
    if (area === "local" && changed.agentAccess)
      access.checked = changed.agentAccess.newValue === true;
  });
  for (const mount of rendered.mounts)
    await mount();
}
