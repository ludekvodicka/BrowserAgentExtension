import type { ToolFile } from "../../../../../shared/protocol.ts";
import type { BrowserTool, ToolFailure, ToolResult } from "../../browserTool.ts";
import { agentTabs } from "../../browser/tabs/agentTabs.ts";
import { accountRule, gmailArgs, invalidArgs, isAddress, isFailure, tabIdRule } from "./gmailArgs.ts";
import type { ArgRule, GmailArgs } from "./gmailArgs.ts";
import { accountTabs, closeAgentTab, discardDraftTab, fillCompose, GmailStepError, stepFailure } from "./gmailTabs.ts";
import type { GmailAccountTab } from "./gmailTabs.ts";

const recipientFields = ["to", "cc", "bcc"] as const;
// Gmail reads the compose fields from the URL; a longer one fails on Google's side.
const maxUrlLength = 8_000;
const usage = "Use --args with optional account, to, cc, bcc (arrays of bare addresses), subject (one line), body (plain text) and replaceDraft "
  + "(the tabId of a draft this tool opened, to discard it first), or only discardDraft (that tabId, to discard the draft and close its tab).";
const recipients: ArgRule = { type: "array", expected: "a list of up to 50 bare addresses such as [\"x@y.cz\"], without display names",
  valid: value => Array.isArray(value) && value.length <= 50 && value.every(isAddress) };
const rules: Record<string, ArgRule> = {
  account: accountRule, to: recipients, cc: recipients, bcc: recipients,
  subject: { type: "string", expected: "one line of up to 500 characters", valid: value => typeof value === "string" && value.length <= 500 && !/[\r\n]/.test(value) },
  body: { type: "string", expected: "plain text with \\n line breaks", valid: value => typeof value === "string" },
  replaceDraft: { ...tabIdRule, expected: "the tabId an earlier appdata.gmail.draft value returned" },
  discardDraft: { ...tabIdRule, expected: "the tabId an earlier appdata.gmail.draft value returned" },
};

type Progress = { step: string };
type DraftFill = { attached: { name: string; shown: boolean }[]; bodyVerified: boolean | null };

const loaded = async (tabId: number) =>
{
  for (const end = Date.now() + 8000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 200)))
    if ((await chrome.tabs.get(tabId)).status === "complete")
      return true;
  return false;
};

function composeUrl(fields: GmailArgs, body: string | null, user: string): string
{
  const query = new URLSearchParams({ view: "cm", fs: "1" });
  for (const field of recipientFields)
    if ((fields[field] as string[] | undefined)?.length)
      query.set(field, (fields[field] as string[]).join(","));
  if (fields.subject)
    query.set("su", fields.subject as string);
  if (body)
    query.set("body", body);
  return `https://mail.google.com/mail/u/${user}/?${query.toString().replaceAll("+", "%20")}`;
}

async function discardOnly(tabId: number, progress: Progress): Promise<ToolResult>
{
  progress.step = `discard the draft in tab ${tabId}`;
  const discarded = await discardDraftTab(tabId);
  if (discarded !== true)
    return discarded;
  progress.step = `close tab ${tabId}`;
  await closeAgentTab(tabId);
  return { ok: true, value: { tabId, discarded: true, closed: true } };
}

// The tab of the new draft: the replaced draft's tab, unless Gmail closed it with the discarded draft, else a new one beside the
// account's Gmail tab. Either is recorded as a draft tab of this tool.
async function composeTab(beside: GmailAccountTab, url: string, replaced: number | undefined, progress: Progress): Promise<number>
{
  progress.step = replaced === undefined ? "open the compose tab" : `open the new draft in tab ${replaced}`;
  const reused = replaced === undefined ? null : await chrome.tabs.update(replaced, { url, active: true }).catch(() => null);
  if (replaced !== undefined && !reused)
    await agentTabs.forget(replaced);
  const compose = reused ?? await chrome.tabs.create({ windowId: beside.windowId, index: beside.index + 1, url, active: true });
  if (compose?.id === undefined)
    throw new GmailStepError("the browser returned no id for the compose tab");
  await agentTabs.record(compose.id, "gmailDraft");
  return compose.id;
}

// Attaches the files and reads the body back. Only the files make a refusal: a body that could not be read back is reported unverified.
async function fillDraft(tabId: number, body: string | null, files: ToolFile[], progress: Progress): Promise<DraftFill | ToolFailure>
{
  if (!files.length && !body)
    return { attached: [], bodyVerified: null };
  progress.step = `wait for the compose tab ${tabId} to load`;
  if (!await loaded(tabId))
    return files.length ? { ok: false, code: "extension_error", message: `The draft tab ${tabId} did not finish loading; attach the files by hand.` } : { attached: [], bodyVerified: false };
  progress.step = files.length ? `attach the files in tab ${tabId}` : `read the body back in tab ${tabId}`;
  const result = await fillCompose(tabId, { reply: null, body, typeBody: false, files, from: null, replaceDraft: false });
  if (!("failure" in result))
    return { attached: result.attached, bodyVerified: result.bodyVerified };
  return files.length ? result.failure : { attached: [], bodyVerified: false };
}

// Opens Gmail's own compose page with the fields filled in; Gmail saves it as a draft. Files go through the compose
// window's file input; nothing here presses a key or the send button. Its tab identifies the draft: replaceDraft and
// discardDraft press Gmail's discard button only in such a tab.
export const gmailDraft: BrowserTool = {
  id: "appdata.gmail.draft",
  section: "appdata",
  group: "gmail",
  title: "Gmail: open a new draft (never sends)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  acceptsFiles: true,
  async run(args = {}, files = [])
  {
    const fields = gmailArgs(args, rules, usage);
    if (isFailure(fields))
      return fields;
    if (fields.discardDraft !== undefined && (Object.keys(fields).length > 1 || files.length))
      return invalidArgs("\"discardDraft\" goes alone: it only discards that draft. To discard it and open a new one, pass its tabId as \"replaceDraft\" with the new fields", usage);
    const replaced = fields.replaceDraft as number | undefined;
    const body = (fields.body as string | undefined) || null;
    const progress: Progress = { step: "find the Gmail tab" };
    try
    {
      if (fields.discardDraft !== undefined)
        return await discardOnly(fields.discardDraft as number, progress);
      const tabs = await accountTabs(fields.account as string | undefined);
      if ("ok" in tabs)
        return tabs;
      const [tab] = tabs;
      const url = composeUrl(fields, body, tab.info.user);
      if (url.length > maxUrlLength)
        return { ok: false, code: "tool_args_invalid", message: `The draft is too long for Gmail's compose link (${url.length} of ${maxUrlLength} URL characters); shorten the body.` };
      if (replaced !== undefined)
      {
        progress.step = `discard the draft in tab ${replaced}`;
        const discarded = await discardDraftTab(replaced);
        if (discarded !== true)
          return discarded;
      }
      const tabId = await composeTab(tab, url, replaced, progress);
      const filled = await fillDraft(tabId, body, files, progress);
      if ("ok" in filled)
        return filled;
      return { ok: true, value: { account: tab.info.account, tabId, ...replaced !== undefined && { replaced }, to: fields.to ?? [], cc: fields.cc ?? [], bcc: fields.bcc ?? [],
        subject: fields.subject ?? "", bodyLength: body?.length ?? 0, ...filled } };
    }
    catch (error)
    {
      return stepFailure("open the Gmail draft", progress.step, error);
    }
  },
};
