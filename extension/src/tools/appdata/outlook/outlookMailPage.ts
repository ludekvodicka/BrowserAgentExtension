export type OutlookRequest = { method: "GET" | "POST" | "PATCH"; path: string; body?: unknown; html?: boolean };
export type OutlookMailPageResult = { kind: "hook_missing" | "not_ready" | "extension_error" }
  | { kind: "response"; status: number; body: unknown };

export async function outlookMailPage(request: OutlookRequest): Promise<OutlookMailPageResult>
{
  try
  {
    // The only writes are draft creation, draft replies, draft edits and draft attachments: /send, /reply,
    // /replyall and /forward send at once on Outlook's side and never match. Repeated here because a page function cannot import.
    const id = "(?:[A-Za-z0-9_=+-]|%3D|%2B){1,700}";
    const allowed = request.method === "GET" ? /^\/api\/v2\.0\/me\/(mailfolders|messages)[/?]/
      : request.method === "POST" ? new RegExp(`^/api/v2\\.0/me/messages(/${id}/(createreply|createreplyall|attachments))?$`)
        : request.method === "PATCH" ? new RegExp(`^/api/v2\\.0/me/messages/${id}$`) : null;
    if (location.origin !== "https://outlook.cloud.microsoft" || !allowed?.test(request.path) || (request.method === "GET") !== (request.body === undefined))
      return { kind: "extension_error" };
    const hook = (window as unknown as Record<symbol, { authorization(): string | null } | undefined>)[Symbol.for("browserAgent.outlook")];
    if (!hook)
      return { kind: "hook_missing" };
    const authorization = hook.authorization();
    if (!authorization)
      return { kind: "not_ready" };
    const headers: Record<string, string> = { Authorization: authorization, Prefer: `outlook.body-content-type="${request.html ? "html" : "text"}"` };
    if (request.body !== undefined)
      headers["Content-Type"] = "application/json";
    const response = await fetch(request.path, { method: request.method, redirect: "error", headers,
      ...request.body !== undefined && { body: JSON.stringify(request.body) } });
    if (response.status === 401)
      return { kind: "not_ready" };
    const text = await response.text();
    // Keep even an echoed credential inside the page.
    if (text.includes(authorization.slice(7)))
      return { kind: "extension_error" };
    return { kind: "response", status: response.status, body: text ? JSON.parse(text) : null };
  }
  catch
  {
    return { kind: "extension_error" };
  }
}
