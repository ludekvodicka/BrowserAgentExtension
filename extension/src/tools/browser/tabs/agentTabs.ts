// Tabs an agent tool opened, so browser.tabs.close never closes a tab of the user. Session storage ends with the
// browser session, together with the tab IDs it holds; one key per tab keeps parallel tool calls from overwriting each other.
// A tab holds true, or "gmailDraft" for the compose tab of appdata.gmail.draft, whose draft only that tool may discard.
const key = (tabId: number) => `agentTab:${tabId}`;

export const agentTabs = {
  async record(tabId: number | undefined, kind?: "gmailDraft"): Promise<void>
  {
    if (tabId !== undefined)
      await chrome.storage.session.set({ [key(tabId)]: kind ?? true });
  },
  async owns(tabId: number): Promise<boolean>
  {
    return (await chrome.storage.session.get(key(tabId)))[key(tabId)] !== undefined;
  },
  async isGmailDraft(tabId: number): Promise<boolean>
  {
    return (await chrome.storage.session.get(key(tabId)))[key(tabId)] === "gmailDraft";
  },
  // chrome.tabs hides the URL of a tab on a site without host permission, for example after an agent's tab was
  // redirected to another origin. The debugger target list names it; only a tab an agent opened gets it, so no URL
  // of a tab the user opened leaves the extension.
  async url(tabId: number): Promise<string | undefined>
  {
    if (!await agentTabs.owns(tabId))
      return undefined;
    return (await chrome.debugger.getTargets()).find(target => target.type === "page" && target.tabId === tabId)?.url;
  },
  async forget(tabId: number): Promise<void>
  {
    await chrome.storage.session.remove(key(tabId));
  },
};
