import type { BrowserTool } from "../../browserTool.ts";
import { stepFailure } from "./gmailTabs.ts";
import { readUnsubscribe, unsubscribeArgs } from "./gmailUnsubscribeInfo.ts";

const postMs = 15_000;
const usage = "Use --args with account (the signed-in Gmail address) or tabId (a Gmail tab from page.tabs), and threadId (one conversation from appdata.gmail.search "
  + "that the user asked to unsubscribe from).";
const otherWays = "Call appdata.gmail.unsubscribeInfo for its mailto address and links, or ask the user whether to report it as spam with appdata.gmail.labelThreads.";

// Sends the one-click unsubscribe of RFC 8058 for a conversation's newest message: a POST of "List-Unsubscribe=One-Click" to the
// https target of its List-Unsubscribe header, without cookies or referrer. The target is read from the message itself, never taken
// from the caller, and only when the sender offers one click with a DKIM signature over both headers that Gmail verified.
export const gmailUnsubscribe: BrowserTool = {
  id: "appdata.gmail.unsubscribe",
  section: "appdata",
  group: "gmail",
  title: "Gmail: unsubscribe from a conversation's sender by one click (RFC 8058)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  async run(args = {})
  {
    const selection = unsubscribeArgs(args, usage);
    if ("ok" in selection)
      return selection;
    let step = "find the Gmail tab";
    try
    {
      const read = await readUnsubscribe(selection, name => { step = name; });
      if ("ok" in read)
        return read;
      const { info, messageId, tab } = read;
      if (!info.oneClick.offered)
        return { ok: false, code: "tool_denied", message: `The newest message of ${selection.threadId} (${messageId}) offers no one-click unsubscribe: it has `
          + `${info.listUnsubscribe ? "no https target with \"List-Unsubscribe-Post: List-Unsubscribe=One-Click\"" : "no List-Unsubscribe header"}. Nothing was sent. ${otherWays}` };
      if (!info.oneClick.signed)
        return { ok: false, code: "tool_denied", message: `The one-click unsubscribe of ${messageId} is not covered by a DKIM signature that Gmail verified, so RFC 8058 `
          + `forbids the request (a forged mail could name any address). Nothing was sent. ${otherWays}` };
      const target = new URL(info.oneClick.url!);
      step = `send the one-click unsubscribe to ${target.origin}`;
      // With site access the reply is readable; without it the request still goes out, but the browser hides the reply.
      const readable = await chrome.permissions.contains({ origins: [`${target.origin}/*`] });
      let status: number | null;
      try
      {
        const response = await fetch(target.href, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click",
          credentials: "omit", referrerPolicy: "no-referrer", mode: readable ? "cors" : "no-cors", signal: AbortSignal.timeout(postMs) });
        status = response.type === "opaque" ? null : response.status;
      }
      catch
      {
        return { ok: false, code: "extension_error", message: `${target.origin} did not answer the one-click unsubscribe within ${postMs / 1000} seconds or refused the `
          + `connection; the subscription may remain. ${otherWays}` };
      }
      return { ok: true, value: { account: tab.info.account, tabId: tab.tabId, threadId: selection.threadId, messageId, from: info.from, subject: info.subject,
        target: target.origin, signer: info.oneClick.signer, status, accepted: status === null ? null : status >= 200 && status < 300 } };
    }
    catch (error)
    {
      return stepFailure("unsubscribe", step, error);
    }
  },
};
