import { outcomeElement, renderConnection, sectionId } from "./pageData.ts";
import type { PageData, PanelMount, StatusData } from "./pageData.ts";
import { ProfileState } from "./profileState.ts";
import type { RequestLogEntry } from "./requestLog.ts";

export const recentRequests = 5;

function renderStatus(document: Document, status: StatusData): void
{
  renderConnection(document, status.connection);
  const facts = document.getElementById("facts")!;
  facts.querySelectorAll("[data-live]").forEach(node => node.remove());
  for (const fact of status.facts)
  {
    const label = document.createElement("dt");
    const value = document.createElement("dd");
    label.dataset.live = value.dataset.live = "";
    label.textContent = fact.label;
    value.textContent = fact.value;
    facts.append(label, value);
  }
}

function renderRequests(document: Document, log: RequestLogEntry[]): void
{
  const requests = document.getElementById("requests")!;
  requests.replaceChildren();
  for (const entry of log.slice(-recentRequests).reverse())
  {
    const item = document.createElement("li");
    const time = new Date(entry.at);
    const when = document.createElement("span");
    when.className = "muted";
    when.textContent = Number.isNaN(time.getTime()) ? entry.at : time.toLocaleTimeString();
    const what = document.createElement("span");
    what.textContent = `${entry.tool} · ${entry.caller}`;
    item.append(when, what, outcomeElement(document, entry.outcome));
    requests.append(item);
  }
  if (!log.length)
  {
    const empty = document.createElement("li");
    empty.textContent = "No requests yet.";
    requests.append(empty);
  }
}

export async function mountPopup(document: Document, runtime: Pick<typeof chrome.runtime, "sendMessage">,
  storage: Pick<typeof chrome.storage.local, "get" | "set">, registrationCommand: string, openSettings: (section: string) => Promise<void>,
  panels: Record<string, PanelMount> = {}): Promise<void>
  {
  const data: PageData = await runtime.sendMessage({ op: "page-data" });
  if (!data?.profile)
    throw new Error("Cannot read the profile. Reload the extension.");
  const state = new ProfileState(storage);
  const access = document.getElementById("agent-access") as HTMLInputElement;
  const message = document.getElementById("message")!;
  document.getElementById("header-label")!.textContent = data.profile.label ?? "";
  access.checked = data.profile.agentAccess;
  renderConnection(document, data.connection);
  document.getElementById("registration-command")!.textContent = registrationCommand;
  const enabled = data.profile.tools.filter(tool => tool.enabled).length;
  document.getElementById("fact-tools")!.textContent = `${enabled} of ${data.profile.tools.length}`;
  renderRequests(document, data.log);
  const status = () => runtime.sendMessage({ op: "status" }).then((status: StatusData) => renderStatus(document, status));
  await status().catch(() => {});
  const window = document.defaultView;
  if (window)
  {
    const timer = window.setInterval(() => void status().catch(() => {}), 1000);
    window.addEventListener("pagehide", () => window.clearInterval(timer), { once: true });
  }
  access.addEventListener("change", () =>
  {
    access.disabled = true;
    void state.setAgentAccess(access.checked).then(() => { message.textContent = access.checked ? "Agent access is on." : "Agent access is off."; })
      .catch(() => { access.checked = !access.checked; message.textContent = "Could not save agent access."; })
      .finally(() => access.disabled = false);
  });
  const open = (section: string) => void openSettings(section).catch(() => { message.textContent = "Could not open the settings page."; });
  document.getElementById("open-log")!.addEventListener("click", () => open("log"));
  document.getElementById("open-settings")!.addEventListener("click", () => void storage.get("settingsSection")
    .then(({ settingsSection }) => open(typeof settingsSection === "string" ? settingsSection : "profile")));
  const waiting = document.getElementById("waiting")!;
  const waitingPanels = document.getElementById("waiting-panels")!;
  const showWaiting = () =>
  {
    const pending = waitingPanels.querySelectorAll("[data-pending]").length;
    const title = document.getElementById("waiting-title")!;
    title.hidden = !pending;
    title.textContent = `Waiting for you · ${pending}`;
    waiting.hidden = !waitingPanels.querySelector(".waiting-row");
  };
  for (const group of data.groups.filter(group => group.panel))
  {
    const mount = panels[group.panel!];
    if (!mount)
      throw new Error("No renderer registered for this tool group's panel.");
    const container = document.createElement("div");
    container.dataset.panel = sectionId(group);
    waitingPanels.append(container);
    await mount(container, showWaiting);
  }
  showWaiting();
}
