import { isRecord } from "../../shared/protocol.ts";
import { siteAccess, webOrigin } from "./tools/page/siteAccess.ts";

function itemsOf(request: Record<string, unknown>, idRequired: boolean): { origin: string; id: string | null }[]
{
  const items = request.items;
  if (!Array.isArray(items) || !items.length || items.length > 100 || !items.every(item => isRecord(item) && webOrigin(item.origin) === item.origin
    && (typeof item.id === "string" || !idRequired && item.id === null)))
    throw new Error("Invalid site decision.");
  return items as { origin: string; id: string | null }[];
}

export async function siteAccessMessage(request: unknown)
{
  if (!isRecord(request))
    throw new Error("Invalid site access request.");
  const origin = webOrigin(request.origin);
  switch (request.action)
  {
    case "read": break;
    case "approve-start":
      for (const item of itemsOf(request, false))
        await siteAccess.markApproval(item.origin, item.id);
      break;
    case "approve-finish": await siteAccess.completeApprovals(); break;
    case "deny":
      for (const item of itemsOf(request, true))
        await siteAccess.deny(item.origin, item.id!);
      break;
    case "remove":
      if (!origin)
        throw new Error("Invalid site origin.");
      await siteAccess.remove(origin);
      break;
    default: throw new Error("Unknown site access operation.");
  }
  const [sites, tabs] = await Promise.all([siteAccess.read(), chrome.tabs.query({ active: true, lastFocusedWindow: true })]);
  await siteAccess.badge(sites);
  return { sites, currentOrigin: webOrigin(tabs[0]?.url) };
}
