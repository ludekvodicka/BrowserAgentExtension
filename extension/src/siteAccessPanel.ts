import { isRecord } from "../../shared/protocol.ts";
import { hostPattern, webOrigin } from "./tools/page/siteAccess.ts";
import type { SiteRequest } from "./tools/page/siteAccess.ts";
import type { PanelView } from "./pageData.ts";

const statusText: Record<SiteRequest["status"], string> = { pending_approval: "pending", approved: "approved", denied: "denied", expired: "expired" };

function since(at: number): string
{
  const time = new Date(at);
  return time.toDateString() === new Date().toDateString()
    ? time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : time.toLocaleDateString();
}

export async function mountSiteAccess(document: Document, container: HTMLElement,
  runtime: Pick<typeof chrome.runtime, "sendMessage">, permissions: Pick<typeof chrome.permissions, "request">,
  view: PanelView = "settings", onRender: () => void = () => {}): Promise<void>
  {
  let busy = false;
  let renderedData = "";
  const message = document.getElementById("message")!;
  async function send(action: string, fields: Record<string, unknown> = {})
  {
    const result: unknown = await runtime.sendMessage({ op: "site-access", action, ...fields });
    if (!isRecord(result) || result.error)
      throw new Error(isRecord(result) && typeof result.error === "string" && result.error ? result.error : "Cannot read site access.");
    return result as { sites: SiteRequest[]; currentOrigin: string | null };
  }
  function run(action: () => Promise<unknown>): void
  {
    if (busy)
      return;
    busy = true;
    // Invoke before the first await to retain the browser's permission-request gesture.
    void action().then(() => { message.textContent = "Site access saved."; }).catch(error =>
    {
      message.textContent = error instanceof Error ? error.message : "Could not update site access.";
    }).finally(() => { busy = false; void refresh(); });
  }
  function button(text: string, action: () => Promise<unknown>, className = "action"): HTMLButtonElement
  {
    const node = document.createElement("button");
    node.type = "button";
    node.className = className;
    node.textContent = text;
    node.addEventListener("click", () => run(action));
    return node;
  }
  function element<K extends keyof HTMLElementTagNameMap>(tag: K, text = "", className = ""): HTMLElementTagNameMap[K]
  {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
  }
  async function approve(origin: string, id: string | null): Promise<void>
  {
    const requested = permissions.request({ origins: [hostPattern(origin)] });
    const started = send("approve-start", { origin, id });
    const granted = await requested;
    const result = await started;
    if (granted)
      await send("approve-finish");
    else
    {
      const site = result.sites.find(site => site.origin === origin);
      if (site)
        await send("deny", { origin, id: site.id });
      throw new Error("Browser site permission was declined.");
    }
  }
  const decide = (site: SiteRequest) => [button("Deny", () => send("deny", { origin: site.origin, id: site.id }), "compact"),
    button("Approve", () => approve(site.origin, site.id), "compact primary")];

  function renderWaiting(data: { sites: SiteRequest[]; currentOrigin: string | null }): void
  {
    container.replaceChildren();
    for (const site of data.sites.filter(site => site.status === "pending_approval"))
    {
      const row = element("div", "", "waiting-row");
      row.dataset.pending = "site";
      const text = element("div");
      text.append(element("strong", "Site access"), element("div", site.origin), element("div", `Asked by ${site.caller} · expires ${new Date(site.expiresAt).toLocaleTimeString()}`, "muted"));
      const actions = element("div", "", "actions");
      actions.append(...decide(site));
      row.append(text, actions);
      container.append(row);
    }
    const current = data.currentOrigin;
    if (current && !data.sites.some(site => site.origin === current && (site.status === "approved" || site.status === "pending_approval")))
    {
      const row = element("div", "", "waiting-row");
      const text = element("div");
      text.append(element("strong", "This tab"), element("div", current, "muted"));
      row.append(text, button("Allow this site", () => approve(current, null), "compact"));
      container.append(row);
    }
  }

  const table = element("table", "", "sites");
  const counter = element("h2");
  const filter = element("input");
  function renderTable(sites: SiteRequest[]): void
  {
    counter.textContent = `Sites · ${sites.length} of 100`;
    const text = filter.value.trim().toLowerCase();
    // A pending request stays visible under any filter, so a new agent request is never hidden.
    const shown = sites.filter(site => site.status === "pending_approval" || !text || site.origin.toLowerCase().includes(text) || site.caller.toLowerCase().includes(text))
      .sort((a, b) => Number(b.status === "pending_approval") - Number(a.status === "pending_approval"));
    table.replaceChildren();
    const head = table.createTHead().insertRow();
    for (const title of ["Origin", "Status", "Asked by", "Since", ""])
      head.append(element("th", title));
    const body = table.createTBody();
    for (const site of shown)
    {
      const row = body.insertRow();
      if (site.status === "pending_approval")
      {
        row.className = "pending";
        row.dataset.pending = "site";
      }
      row.insertCell().textContent = site.origin;
      row.insertCell().append(element("span", statusText[site.status], `pill ${site.status}`));
      row.insertCell().textContent = site.caller;
      row.insertCell().textContent = since(site.requestedAt);
      const actions = row.insertCell();
      actions.className = "actions";
      if (site.status === "pending_approval")
        actions.append(...decide(site));
      else actions.append(button("Remove", () => send("remove", { origin: site.origin }), "compact"));
    }
    if (!shown.length)
    {
      const empty = body.insertRow().insertCell();
      empty.colSpan = 5;
      empty.textContent = sites.length ? "No site matches the filter." : "No sites approved.";
    }
  }
  let sites: SiteRequest[] = [];
  if (view === "settings")
  {
    const info = element("p", "The switches below choose what the agent may do, and it may do it only on the approved sites listed here. "
      + "It can press buttons that open or switch things; the final Send stays with you.", "muted");
    const toolbar = element("div", "", "toolbar");
    filter.type = "search";
    filter.placeholder = "Filter sites…";
    filter.setAttribute("aria-label", "Filter sites");
    filter.addEventListener("input", () => renderTable(sites));
    const add = element("form", "", "row");
    const origin = element("input");
    origin.type = "text";
    origin.placeholder = "https://example.com";
    origin.setAttribute("aria-label", "Site to approve");
    const submit = element("button", "+ Add", "action");
    submit.type = "submit";
    add.append(origin, submit);
    add.addEventListener("submit", event =>
    {
      event.preventDefault();
      const typed = webOrigin(origin.value.trim()) ?? webOrigin(`https://${origin.value.trim()}`);
      if (!typed)
      {
        message.textContent = "Type a web address such as https://example.com.";
        return;
      }
      run(() => approve(typed, null).then(() => { origin.value = ""; }));
    });
    toolbar.append(filter, add);
    const note = element("p", "Approval is exact: https://support.example does not cover another subdomain or port. A frame from another site needs its own row.", "muted");
    container.replaceChildren(info, counter, toolbar, table, note);
  }

  async function refresh(): Promise<void>
  {
    if (busy)
      return;
    const data = await send("read");
    if (busy)
      return;
    const serialized = JSON.stringify(data);
    if (serialized === renderedData)
      return;
    renderedData = serialized;
    sites = data.sites;
    if (view === "waiting")
      renderWaiting(data);
    else if (view === "settings")
      renderTable(data.sites);
    else throw new Error("Unknown site access view.");
    onRender();
  }
  await refresh();
  const timer = document.defaultView?.setInterval(() => void refresh().catch(() => {}), 1000);
  document.defaultView?.addEventListener("pagehide", () => document.defaultView?.clearInterval(timer), { once: true });
}
