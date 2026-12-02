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
  async function approve(items: { origin: string; id: string | null }[]): Promise<void>
  {
    const requested = permissions.request({ origins: [...new Set(items.map(item => hostPattern(item.origin)))] });
    const started = send("approve-start", { items });
    const granted = await requested;
    const result = await started;
    if (granted)
      await send("approve-finish");
    else
    {
      const declined = result.sites.filter(site => items.some(item => item.origin === site.origin) && site.status === "pending_approval");
      if (declined.length)
        await send("deny", { items: declined.map(site => ({ origin: site.origin, id: site.id })) });
      throw new Error("Browser site permission was declined.");
    }
  }
  const itemsOf = (sites: SiteRequest[]) => sites.map(site => ({ origin: site.origin, id: site.id }));
  const groupOf = (site: SiteRequest, all: SiteRequest[]) => site.group
    ? all.filter(item => item.group === site.group && item.status === "pending_approval") : [site];
  const approveButton = (sites: SiteRequest[]) =>
    button(sites.length > 1 ? `Approve all ${sites.length}` : "Approve", () => approve(itemsOf(sites)), "compact primary");
  const decide = (sites: SiteRequest[]) => [button("Deny", () => send("deny", { items: itemsOf(sites) }), "compact"), approveButton(sites)];

  function renderWaiting(data: { sites: SiteRequest[]; currentOrigin: string | null }): void
  {
    container.replaceChildren();
    const shown = new Set<SiteRequest>();
    for (const site of data.sites.filter(site => site.status === "pending_approval"))
    {
      if (shown.has(site))
        continue;
      const group = groupOf(site, data.sites);
      group.forEach(item => shown.add(item));
      const row = element("div", "", "waiting-row");
      row.dataset.pending = "site";
      const text = element("div");
      text.append(element("strong", group.length > 1 ? `Site access · ${group.length} sites` : "Site access"));
      // Each site of a group can be refused on its own: a page's markup chooses the frame origins an agent asks for.
      for (const item of group)
      {
        const line = element("div", item.origin);
        if (group.length > 1)
          line.append(" ", button("Deny", () => send("deny", { items: itemsOf([item]) }), "compact"));
        text.append(line);
      }
      const expires = Math.min(...group.map(item => item.expiresAt));
      text.append(element("div", `Asked by ${[...new Set(group.map(item => item.caller))].join(", ")} · expires ${new Date(expires).toLocaleTimeString()}`, "muted"));
      const actions = element("div", "", "actions");
      actions.append(...decide(group));
      row.append(text, actions);
      container.append(row);
    }
    const current = data.currentOrigin;
    if (current && !data.sites.some(site => site.origin === current && (site.status === "approved" || site.status === "pending_approval")))
    {
      const row = element("div", "", "waiting-row");
      const text = element("div");
      text.append(element("strong", "This tab"), element("div", current, "muted"));
      row.append(text, button("Allow this site", () => approve([{ origin: current, id: null }]), "compact"));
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
      const group = groupOf(site, sites);
      const originCell = row.insertCell();
      originCell.textContent = site.origin;
      if (site.status === "pending_approval" && group.length > 1)
        originCell.append(element("div", `Asked together with ${group.filter(item => item !== site).map(item => item.origin).join(", ")}`, "muted"));
      row.insertCell().append(element("span", statusText[site.status], `pill ${site.status}`));
      row.insertCell().textContent = site.caller;
      row.insertCell().textContent = since(site.requestedAt);
      const actions = row.insertCell();
      actions.className = "actions";
      if (site.status === "pending_approval")
        actions.append(...decide([site]), ...group.length > 1 ? [approveButton(group)] : []);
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
      run(() => approve([{ origin: typed, id: null }]).then(() => { origin.value = ""; }));
    });
    toolbar.append(filter, add);
    const note = element("p", "Approval is exact: https://support.example does not cover another subdomain or port. A frame from another site needs its own row; "
      + "when the agent asks for a page and its frames together, Approve all approves them in one step.", "muted");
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
