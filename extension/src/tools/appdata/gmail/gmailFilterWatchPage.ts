export type FilterWatchEvent = {
  kind: "save" | "apply" | "abuse" | "sync" | "waa" | "reauth";
  status: number;
  error?: number;
  changeStatus?: number;
  elapsedMs?: number;
  tab?: "dialog" | "other";
};
export type FilterWatchCommand = "start" | "read" | "stop";

// Runs in the isolated world only while the filter dialog submits or waits for user confirmation: reads
// PerformanceResourceTiming entries for Gmail's own /sync/u/<n>/st/s, /sync/u/<n>/i/s, /mail/u/<n>/waa and
// /mail/u/<n>/reauthchallenge requests (including HTTP responseStatus) without touching Gmail's main world or
// mutating XMLHttpRequest or fetch. No request or response body leaves the page.
export function gmailFilterWatchPage(command: FilterWatchCommand): FilterWatchEvent[]
{
  type ResourceEntry = PerformanceResourceTiming & { responseStatus?: number };
  type WatchState = { startedAt: number; events: FilterWatchEvent[]; seen: Set<string> };
  const key = "__browserAgentFilterWatch";
  const host = window as unknown as Record<string, WatchState | undefined>;

  const classify = (name: string): FilterWatchEvent["kind"] | null =>
  {
    if (/\/sync\/u\/\d+\/st\/s(?:\?|$)/.test(name))
      return "abuse";
    if (/\/sync\/u\/\d+\/i\/s(?:\?|$)/.test(name))
      return "sync";
    if (/\/mail\/u\/\d+\/waa(?:\?|$)/.test(name))
      return "waa";
    if (/\/mail\/u\/\d+\/reauthchallenge(?:\?|$)/.test(name))
      return "reauth";
    return null;
  };

  const collect = (state: WatchState): FilterWatchEvent[] =>
  {
    if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function")
      return [...state.events];
    for (const raw of performance.getEntriesByType("resource"))
    {
      const entry = raw as ResourceEntry;
      if (entry.startTime < state.startedAt)
        continue;
      const kind = classify(entry.name);
      if (!kind)
        continue;
      const token = `${entry.name}@${entry.startTime}`;
      if (state.seen.has(token))
        continue;
      state.seen.add(token);
      const status = typeof entry.responseStatus === "number" && entry.responseStatus > 0 ? entry.responseStatus : 0;
      const elapsedMs = Math.max(0, Math.round(entry.startTime - state.startedAt));
      state.events.push({ kind, status, elapsedMs });
    }
    return [...state.events];
  };

  if (command === "start")
  {
    host[key] = { startedAt: typeof performance !== "undefined" ? performance.now() : 0, events: [], seen: new Set() };
    return [];
  }
  const state = host[key];
  if (!state)
    return [];
  const result = collect(state);
  if (command === "stop")
    delete host[key];
  return result;
}
