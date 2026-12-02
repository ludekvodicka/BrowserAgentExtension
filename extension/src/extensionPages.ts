type Runtime = Pick<typeof chrome.runtime, "id" | "getURL">;

const pages = ["popup.html", "options.html"];

// The settings page carries its section as a hash (options.html#page-control), so the hash and query are ignored.
function samePage(url: string | undefined, page: string): boolean
{
  try
  {
    const actual = new URL(url ?? "");
    const expected = new URL(page);
    // URL.origin of a chrome-extension: URL is "null" outside Chrome, so the host is compared directly.
    return actual.protocol === expected.protocol && actual.host === expected.host && actual.pathname === expected.pathname;
  }
  catch
  {
    return false;
  }
}

export function fromExtensionPage(sender: chrome.runtime.MessageSender, runtime: Runtime): boolean
{
  return sender.id === runtime.id && pages.some(page => samePage(sender.url, runtime.getURL(page)));
}

// Focuses an open settings tab and switches its section, so the user never gets a second settings tab.
export async function openSettings(section: string, runtime: Pick<typeof chrome.runtime, "getURL" | "getContexts"> = chrome.runtime,
  tabs: Pick<typeof chrome.tabs, "create" | "update"> = chrome.tabs, windows: Pick<typeof chrome.windows, "update"> = chrome.windows): Promise<void>
  {
  const page = runtime.getURL("options.html");
  const url = `${page}#${section}`;
  const open = (await runtime.getContexts({ contextTypes: ["TAB"] })).find(context => context.tabId >= 0 && samePage(context.documentUrl, page));
  if (open)
  {
    await tabs.update(open.tabId, { active: true, url });
    if (open.windowId >= 0)
      await windows.update(open.windowId, { focused: true });
  }
  else await tabs.create({ url, active: true });
}
