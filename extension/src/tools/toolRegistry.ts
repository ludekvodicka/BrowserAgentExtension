import type { BrowserTool, LiveStatus, ToolGroup, ToolSection } from "./browserTool.ts";
import { slackCookies } from "./appdata/slack/slackCookies.ts";
import { slackApi } from "./appdata/slack/slackApi.ts";
import { outlookMail } from "./appdata/outlook/outlookMail.ts";
import { outlookDraft } from "./appdata/outlook/outlookDraft.ts";
import { outlookReply } from "./appdata/outlook/outlookReply.ts";
import { outlookAttachment } from "./appdata/outlook/outlookAttachment.ts";
import { gmailThread } from "./appdata/gmail/gmailThread.ts";
import { gmailAttachments } from "./appdata/gmail/gmailAttachments.ts";
import { gmailDraft } from "./appdata/gmail/gmailDraft.ts";
import { gmailReply } from "./appdata/gmail/gmailReply.ts";
import { gmailSearch } from "./appdata/gmail/gmailSearch.ts";
import { gmailLabels } from "./appdata/gmail/gmailLabels.ts";
import { gmailLabelThreads } from "./appdata/gmail/gmailLabelThreads.ts";
import { gmailFilters } from "./appdata/gmail/gmailFilters.ts";
import { gmailCreateFilter } from "./appdata/gmail/gmailCreateFilter.ts";
import { gmailUpdateFilter } from "./appdata/gmail/gmailUpdateFilter.ts";
import { gmailDeleteFilter } from "./appdata/gmail/gmailDeleteFilter.ts";
import { gmailUnsubscribeInfo } from "./appdata/gmail/gmailUnsubscribeInfo.ts";
import { gmailUnsubscribe } from "./appdata/gmail/gmailUnsubscribe.ts";
import { tabsOpen } from "./browser/tabs/tabsOpen.ts";
import { tabsClose } from "./browser/tabs/tabsClose.ts";
import { extensionReload } from "./browser/extension/extensionReload.ts";
import { googleMeet, zoom, teams } from "./meetings/web/meetingTools.ts";
import { pageTools } from "./page/pageTools.ts";
import { trustedPageTools } from "./page/trustedTools.ts";
import { pageDownload } from "./page/pageDownload.ts";
import { debugTools } from "./debug/debugTools.ts";
import { pageStatus } from "./page/pageStatus.ts";

export const sections: ToolSection[] = [{ id: "appdata", title: "App data" }, { id: "browser", title: "Browser" }, { id: "meetings", title: "Meetings" }, { id: "page", title: "Page control" }, { id: "debug", title: "Debug" }];
export const groups: ToolGroup[] = [{ section: "appdata", id: "slack", title: "Slack" }, { section: "appdata", id: "outlook", title: "Outlook" },
  { section: "appdata", id: "gmail", title: "Gmail" }, { section: "browser", id: "tabs", title: "Tabs" }, { section: "browser", id: "extension", title: "Extension" }, { section: "meetings", id: "web", title: "Meetings" },
  { section: "page", id: "control", title: "Page control", panel: "siteAccess", permissionNote: "Only on the approved sites above.",
    switches: [{ id: "page", title: "Allow page control on approved sites", tools: pageTools.map(tool => tool.id) },
      { id: "trusted", title: "Allow real mouse, keyboard and screenshots on approved sites", tools: trustedPageTools.map(tool => tool.id),
        note: "Only on the approved sites above, through the browser's debugger: the browser shows a \"debugging this browser\" bar while the agent works, and Cancel there stops it." },
      { id: "download", title: "Allow file downloads from approved sites", tools: [pageDownload.id],
        note: "Only from the approved sites above, into the agent's output file (up to 25 MB), without opening the browser's Save dialog." }] },
  { section: "debug", id: "console", title: "Debug", panel: "debugAccess", permissionNote: "Only while a time-limited approval above is active." }];
export const tools: BrowserTool[] = [slackCookies, slackApi, outlookMail, outlookDraft, outlookReply, outlookAttachment, gmailSearch, gmailLabels, gmailLabelThreads, gmailFilters, gmailCreateFilter, gmailUpdateFilter, gmailDeleteFilter, gmailUnsubscribeInfo, gmailUnsubscribe, gmailThread, gmailAttachments, gmailDraft, gmailReply, tabsOpen, tabsClose, extensionReload, googleMeet, zoom, teams, ...pageTools, ...trustedPageTools, pageDownload, ...debugTools];
// Polled every second while the popup or the settings page is open.
export const statusSources: (() => Promise<LiveStatus>)[] = [pageStatus];
