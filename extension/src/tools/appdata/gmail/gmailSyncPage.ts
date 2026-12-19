// keep "text" returns the reply; "messages" returns only the id and label ids of each message, so a whole conversation with its
// bodies never leaves the page. filters: true declares the client feature that makes a state ("s") reply carry the filters.
export type SyncCall = { endpoint: "bv" | "s" | "fd"; body: string; keep: "text" | "messages"; filters?: boolean };
// error is Gmail's own error number from a refused reply's body ["er", ..., HTTP status, ..., number]; the body's text stays in the page.
export type SyncReply = { status: number; text: string | null; messages: { id: string; labels: string[] }[] | null; error?: number };
export type GmailSyncPageResult = { kind: "replies"; replies: SyncReply[] } | { kind: "no_client" };

// Runs in Gmail's main world: the requests carry Gmail's request key, client build and version (GLOBALS 9, 3 and 2) as the
// X-Gmail-BTAI header and the page's XSRF token from its _GM_setData("w43KIf") script, as Gmail's own client does. Position 2 of
// that header lists the client's features; feature 21 asks for the filter definitions.
// Status 0 means no answer within ms. At most six requests run at once.
export async function gmailSyncPage(user: string, calls: SyncCall[], ms: number): Promise<GmailSyncPageResult>
{
  const globals = (window as unknown as { GLOBALS?: unknown }).GLOBALS;
  const field = (index: number) => Array.isArray(globals) ? globals[index] as unknown : undefined;
  const [ik, build, version] = [field(9), field(3), field(2)];
  let xsrf: unknown = null;
  const script = [...document.scripts].map(element => element.text).find(source => source.includes("\"w43KIf\""));
  try
  {
    if (script)
      xsrf = (JSON.parse(script.slice(script.indexOf("{"), script.lastIndexOf("}") + 1)) as { w43KIf?: unknown[] }).w43KIf?.[1];
  }
  catch { xsrf = null; }
  if (location.origin !== "https://mail.google.com" || !/^\d{1,3}$/.test(user) || typeof ik !== "string" || typeof build !== "string" || typeof version !== "number" || typeof xsrf !== "string")
    return { kind: "no_client" };
  const headers = (filters: boolean) => ({ "Content-Type": "application/json", "X-Framework-Xsrf-Token": xsrf, "X-Google-BTD": "1",
    "X-Gmail-BTAI": JSON.stringify([null, null, filters ? [...new Array<null>(21).fill(null), 1] : [], null, ik, null, 25, build, 1, 5, "", null, null, null, null, version]) });
  const isMessage = (value: unknown) => typeof value === "string" && /^msg-(f:|a:r-?)\d{1,30}$/.test(value);
  const labelsIn = (node: unknown): string[] | null =>
  {
    if (!Array.isArray(node))
      return null;
    // Spam and trash are outside All Mail, so their messages may lack "^all".
    if (node.includes("^all") || node.includes("^s") || node.includes("^k"))
      return node.filter(item => typeof item === "string");
    for (const child of node)
    {
      const found = Array.isArray(child) && !isMessage(child[0]) ? labelsIn(child) : null;
      if (found)
        return found;
    }
    return null;
  };
  const messagesOf = (reply: unknown) =>
  {
    const found = new Map<string, string[]>();
    const walk = (node: unknown) =>
    {
      if (!Array.isArray(node))
        return;
      const labels = isMessage(node[0]) ? labelsIn(node.slice(1)) : null;
      if (labels)
        found.set(node[0] as string, labels);
      else
        node.forEach(walk);
    };
    walk(reply);
    return [...found].map(([id, labels]) => ({ id, labels }));
  };
  const errorOf = (status: number, body: string) =>
  {
    try
    {
      const parsed: unknown = JSON.parse(body);
      const numbers = Array.isArray(parsed) && parsed[0] === "er" ? parsed.filter(item => typeof item === "number" && item !== status) as number[] : [];
      return numbers.length ? { error: numbers[numbers.length - 1] } : {};
    }
    catch { return {}; }
  };
  const deadline = Date.now() + ms;
  const run = async (call: SyncCall): Promise<SyncReply> =>
  {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
    try
    {
      const response = await fetch(`/sync/u/${user}/i/${call.endpoint}?hl=en&c=0&rt=r&pt=ji`, { method: "POST", headers: headers(call.filters === true), body: call.body, credentials: "same-origin",
        cache: "no-store", redirect: "error", signal: controller.signal });
      const body = await response.text();
      if (!response.ok)
        return { status: response.status, text: null, messages: null, ...errorOf(response.status, body) };
      return call.keep === "text" ? { status: response.status, text: body, messages: null } : { status: response.status, text: null, messages: messagesOf(JSON.parse(body)) };
    }
    catch
    {
      return { status: controller.signal.aborted ? 0 : -1, text: null, messages: null };
    }
    finally
    {
      clearTimeout(timer);
    }
  };
  const replies = new Array<SyncReply>(calls.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(6, calls.length) }, async () =>
  {
    for (let index = next++; index < calls.length; index = next++)
      replies[index] = await run(calls[index]);
  }));
  return { kind: "replies", replies };
}
