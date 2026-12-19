// shape describes a page without the raw text (the count of <pre> elements and the first one's id and class) so a Gmail change can
// be diagnosed without repeating the request; it never carries mail content.
export type GmailRawPageResult = { kind: "raw"; text: string; truncated: boolean } | { kind: "http"; status: number }
  | { kind: "no_raw"; shape: { pre: number; firstPre: string } } | { kind: "timeout" } | { kind: "extension_error" };

// Runs as an isolated script: Gmail's Trusted Types policy blocks DOMParser in its main world.
// Reads one message's raw text from Gmail's "Show original" page (view=om), the text in its #raw_message_text element; when the page
// has no such element, from its "Download original" link (disp=comp). At most maxChars characters return; "timeout" after ms.
export async function gmailRawPage(user: string, ik: string, messageId: string, maxChars: number, ms: number): Promise<GmailRawPageResult>
{
  const signal = AbortSignal.timeout(ms);
  const cut = (text: string): GmailRawPageResult => ({ kind: "raw", text: text.slice(0, maxChars), truncated: text.length > maxChars });
  try
  {
    if (location.origin !== "https://mail.google.com" || !/^\d{1,3}$/.test(user) || !/^[0-9a-z]{1,40}$/i.test(ik) || !/^msg-(f:|a:r-?)\d{1,30}$/.test(messageId))
      return { kind: "extension_error" };
    const response = await fetch(`/mail/u/${user}/?ik=${ik}&view=om&permmsgid=${encodeURIComponent(messageId)}`, { credentials: "same-origin", signal });
    if (!response.ok)
      return { kind: "http", status: response.status };
    const body = await response.text();
    if (!(response.headers.get("content-type") ?? "").includes("html"))
      return cut(body);
    const page = new DOMParser().parseFromString(body, "text/html");
    const raw = page.querySelector("#raw_message_text, pre.raw_message_text");
    if (raw?.textContent)
      return cut(raw.textContent);
    const link = page.querySelector<HTMLAnchorElement>("a[href*='disp=comp']")?.getAttribute("href");
    if (link)
    {
      const original = await fetch(new URL(link, `https://mail.google.com/mail/u/${user}/`).href, { credentials: "same-origin", signal });
      if (!original.ok)
        return { kind: "http", status: original.status };
      return cut(await original.text());
    }
    const pre = [...page.querySelectorAll("pre")];
    return { kind: "no_raw", shape: { pre: pre.length, firstPre: pre[0] ? `${pre[0].id}.${pre[0].className}`.slice(0, 80) : "" } };
  }
  catch
  {
    return signal.aborted ? { kind: "timeout" } : { kind: "extension_error" };
  }
}
