import { isRecord } from "../../shared/protocol.ts";
import { NativeConnection } from "./connection.ts";
import { createDispatcher, describeProfile } from "./dispatcher.ts";
import { grantUnits, Grants } from "./grants.ts";
import { PageScripts } from "./pageScripts.ts";
import { ProfileState } from "./profileState.ts";
import { RequestLog } from "./requestLog.ts";
import { tools, sections, groups, statusSources } from "./tools/toolRegistry.ts";
import { siteAccess, SiteCapacityError } from "./tools/page/siteAccess.ts";
import { siteAccessMessage } from "./siteAccessMessages.ts";
import { debugAccessMessage } from "./debugAccessMessages.ts";
import { debugAccess } from "./tools/debug/debugAccess.ts";
import { forgetPageTab } from "./tools/page/pageTools.ts";
import { debuggerSessions } from "./tools/page/debuggerSessions.ts";
import { fromExtensionPage } from "./extensionPages.ts";
import type { StatusData } from "./pageData.ts";

const state = new ProfileState(chrome.storage.local);
const log = new RequestLog(chrome.storage.local);
const version = chrome.runtime.getManifest().version;
const describe = async () => describeProfile(await state.read(), tools, version);
const dispatch = createDispatcher(state, log, tools, chrome.permissions, chrome.action, version, { sections, groups });
const connection = new NativeConnection(chrome.runtime, chrome.alarms, describe, dispatch);
chrome.runtime.onMessage.addListener((request: unknown, sender, reply) =>
{
  if (!fromExtensionPage(sender, chrome.runtime) || !isRecord(request))
    return false;
  if (request.op === "site-access")
  {
    void siteAccessMessage(request).then(reply).catch(error => reply({ error: error instanceof SiteCapacityError
      ? error.message : "Cannot update site access. The request may have expired; reopen Page control." }));
    return true;
  }
  else if (request.op === "debug-access")
  {
    void debugAccessMessage(request).then(reply).catch(error => reply({ error: error instanceof Error ? error.message : "Cannot update debug access." }));
    return true;
  }
  else if (request.op === "page-data")
  {
    const previous = connection.getStatus();
    connection.connect();
    void Promise.all([describe(), log.read(), chrome.action.setBadgeText({ text: "" })])
      .then(async ([profile, entries]) =>
      {
        await siteAccess.badge();
        await debugAccess.badge();
        reply({ profile, sections, groups, log: entries,
          connection: { ...connection.getStatus(), error: connection.getStatus().error || previous.error } });
      })
      .catch(() => reply({ error: "Cannot read profile settings." }));
    return true;
  }
  else if (request.op === "status")
  {
    void Promise.all(statusSources.map(source => source())).then(parts => reply({ connection: connection.getStatus(),
      facts: parts.flatMap(part => part.facts), switches: Object.fromEntries(parts.flatMap(part => Object.entries(part.switches))) } satisfies StatusData))
      .catch(() => reply({ error: "Cannot read the status." }));
    return true;
  }
  else if (request.op === "clear-log")
  {
    void log.clear().then(() => reply({ ok: true })).catch(() => reply({ error: "Cannot clear the request log." }));
    return true;
  }
  else return false;
});
const grants = new Grants(state, tools, grantUnits(groups, tools), chrome.permissions);
const pageScripts = new PageScripts(state, tools, chrome.permissions, chrome.scripting);
chrome.permissions.onAdded.addListener(() => void Promise.all([grants.completePending().then(() => grants.sync()), siteAccess.completeApprovals()]).then(() => pageScripts.sync()));
chrome.permissions.onRemoved.addListener(() => void pageScripts.sync());
chrome.storage.onChanged.addListener((changes, area) =>
{
  if (area === "local" && "enabledTools" in changes)
    void pageScripts.sync();
});
void grants.completePending().then(() => grants.sync()).then(() => pageScripts.sync());
void siteAccess.completeApprovals();
chrome.alarms.onAlarm.addListener(() => void siteAccess.badge().then(() => debugAccess.badge()));
chrome.tabs.onRemoved.addListener(tabId => { forgetPageTab(tabId); debuggerSessions.forget(tabId); });
chrome.debugger.onDetach.addListener((source, reason) => debuggerSessions.detached(source, reason));
chrome.debugger.onEvent.addListener((source, method, params) => debuggerSessions.event(source, method, params));
chrome.runtime.onStartup.addListener(() => connection.connect());
chrome.runtime.onInstalled.addListener(() => connection.connect());
connection.start();
