import { mountSettings } from "./options.ts";
import { mountSiteAccess } from "./siteAccessPanel.ts";
import { mountDebugAccess } from "./debugAccessPanel.ts";

declare const REGISTRATION_COMMAND: string;
void mountSettings(document, chrome.runtime, chrome.storage.local, chrome.storage.onChanged, chrome.permissions, REGISTRATION_COMMAND,
  { siteAccess: (container, onRender) => mountSiteAccess(document, container, chrome.runtime, chrome.permissions, "settings", onRender),
    debugAccess: (container, onRender) => mountDebugAccess(document, container, chrome.runtime, "settings", onRender) })
  .catch(() => { document.getElementById("message")!.textContent = "Cannot read this profile. Reload Browser Agent in this browser."; });
