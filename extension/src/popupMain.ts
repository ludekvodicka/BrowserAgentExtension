import { mountPopup } from "./popup.ts";
import { openSettings } from "./extensionPages.ts";
import { mountSiteAccess } from "./siteAccessPanel.ts";
import { mountDebugAccess } from "./debugAccessPanel.ts";

declare const REGISTRATION_COMMAND: string;
void mountPopup(document, chrome.runtime, chrome.storage.local, REGISTRATION_COMMAND, section => openSettings(section),
  { siteAccess: (container, onRender) => mountSiteAccess(document, container, chrome.runtime, chrome.permissions, "waiting", onRender),
    debugAccess: (container, onRender) => mountDebugAccess(document, container, chrome.runtime, "waiting", onRender) })
  .catch(() => { document.getElementById("message")!.textContent = "Cannot read this profile. Reload Browser Agent in this browser."; });
