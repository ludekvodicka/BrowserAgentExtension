import { base64ByteLength } from "../../../../../shared/protocol.ts";
import type { ToolFile } from "../../../../../shared/protocol.ts";
import type { ToolFailure } from "../../browserTool.ts";
import { isFailure, ok, outlookIn, outlookAddress } from "./outlookTabs.ts";
import type { OutlookResponse } from "./outlookTabs.ts";

// Outlook takes an attachment in one request only up to about 4 MB of JSON; larger files need its upload sessions.
export const maxAttachmentBytes = 3 * 1024 * 1024;
export type Draft = { Id: string; Subject?: string; WebLink?: string; ToRecipients?: Recipient[]; CcRecipients?: Recipient[]; Body?: { ContentType?: string; Content?: string } };
type Recipient = { EmailAddress?: { Address?: string } };
type Tab = Parameters<typeof outlookIn>[0];

export const isRecipients = (value: unknown) => value === undefined || Array.isArray(value) && value.length <= 50
  && value.every(address => typeof address === "string" && outlookAddress.test(address));
export const isBody = (value: unknown) => value === undefined || typeof value === "string" && value.length <= 100_000;
export const recipients = (addresses: unknown) => ((addresses as string[] | undefined) ?? []).map(address => ({ EmailAddress: { Address: address } }));
export const addresses = (list: Recipient[] | undefined) => (list ?? []).map(item => item.EmailAddress?.Address ?? "");

export function filesProblem(files: ToolFile[]): string | null
{
  const large = files.filter(file => base64ByteLength(file.data) > maxAttachmentBytes).map(file => file.name);
  return large.length ? `Outlook drafts take files up to 3 MB each through this tool; attach ${large.join(", ")} by hand in Outlook.` : null;
}

export const draftOf = (response: OutlookResponse): Draft | null =>
  ok(response) && response.body && typeof response.body === "object" && typeof (response.body as Draft).Id === "string" ? response.body as Draft : null;

// After Outlook created the draft, a failed step must not invite a retry that would create a second draft.
const unfinished = (draft: Draft, step: string): ToolFailure => ({ ok: false, code: "extension_error",
  message: `Outlook created the draft (id ${draft.Id}) but could not ${step}. Finish it in Outlook's Drafts folder; do not repeat the call, it would create a second draft.` });

export async function attachAll(tab: Tab, draft: Draft, files: ToolFile[]): Promise<string[] | ToolFailure>
{
  const attached: string[] = [];
  for (const file of files)
  {
    const response = await outlookIn(tab, { method: "POST", path: `/api/v2.0/me/messages/${encodeURIComponent(draft.Id)}/attachments`,
      body: { "@odata.type": "#Microsoft.OutlookServices.FileAttachment", Name: file.name, ContentBytes: file.data } });
    if (isFailure(response) || !ok(response))
      return unfinished(draft, `attach ${file.name}`);
    attached.push(file.name);
  }
  return attached;
}

export async function setBody(tab: Tab, draft: Draft, html: string): Promise<ToolFailure | void>
{
  const response = await outlookIn(tab, { method: "PATCH", path: `/api/v2.0/me/messages/${encodeURIComponent(draft.Id)}`, body: { Body: { ContentType: "HTML", Content: html } } });
  if (isFailure(response) || !ok(response))
    return unfinished(draft, "write the reply text");
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const textHtml = (text: string) => text.split(/\r?\n/).map(line => `<div>${line ? escape(line) : "<br>"}</div>`).join("");

// Puts the plain-text reply above the quoted message Outlook placed in the reply draft.
export function withReplyText(html: string, text: string): string
{
  const block = `${textHtml(text)}<div><br></div>`;
  const body = /<body[^>]*>/i.exec(html);
  return body ? html.slice(0, body.index + body[0].length) + block + html.slice(body.index + body[0].length) : block + html;
}
