import type { BrowserTool, ToolContext, ToolFailure, ToolResult } from "../../browserTool.ts";
import { gmailArgs, invalidArgs, isFailure } from "./gmailArgs.ts";
import type { GmailArgs } from "./gmailArgs.ts";
import { GmailStepError, stepFailure } from "./gmailTabs.ts";
import { AbuseCheckRefusal, actionKeys, applyBody, applyChanges, builtQuery, criteriaEntry, criteriaKeys, criteriaQueryBody, filterCreateBody,
  filterDialogMemory, filterEntry, filterRules, newFilterId, nextSortKey, parseFilter, readFilters, refusedFilterKey, resolveFilterLabel,
  sameActions, validateConfirmArgs, writeFilter } from "./gmailFilterFormat.ts";
import type { ConfirmMode, FilterCriteria, NewActions } from "./gmailFilterFormat.ts";
import { boundedUserWaitMs, formatWatchEvents, pendingFilterStore, prepareFilterDialogForUser, runFilterDialog, userConfirmFailure,
  waitForUserFilterSave } from "./gmailFilterDialog.ts";
import type { PendingUserFilter } from "./gmailFilterDialog.ts";
import { changeStatuses, listTotal, parseReply, runSync, syncTab } from "./gmailSync.ts";
import type { SyncCall } from "./gmailSyncPage.ts";

// The host answers a normal request within 30 seconds; confirm:"user"/"wait" uses maxTimeoutSeconds.
const callMs = 45_000;
const usage = "Use --args with account (the signed-in Gmail address) or tabId, at least one criterion (from, to, subject, hasWords, doesNotHave, hasAttachment, "
  + "excludeChats, larger or smaller such as \"5M\") and at least one action (label, skipInbox, markRead, star, neverSpam, neverImportant), "
  + "optionally applyToExisting, confirm (\"auto\", \"user\", \"prepare\" or \"wait\"), timeoutSeconds (5 to 600) and pendingId (with confirm:\"wait\"). "
  + "The tool never creates delete, forward, canned-response or category filters and never creates a label.";
const rules = filterRules(false);

type FilterRequest =
  | { kind: "wait"; pendingId: string; timeoutSeconds: number }
  | { kind: "create"; fields: GmailArgs; criteria: FilterCriteria; set: (key: string) => boolean; confirm: Exclude<ConfirmMode, "wait">; timeoutSeconds: number };

// The checked arguments: refused actions, unknown keys and wrong values end here, before any tab is touched.
function filterRequest(args: unknown): FilterRequest | ToolFailure
{
  const refused = refusedFilterKey(args, usage, "created");
  if (refused)
    return refused;
  const fields = gmailArgs(args, rules, usage);
  if (isFailure(fields))
    return fields;
  const confirmArgs = validateConfirmArgs(fields, usage);
  if ("ok" in confirmArgs)
    return confirmArgs;
  if (confirmArgs.confirm === "wait")
    return { kind: "wait", pendingId: confirmArgs.pendingId!, timeoutSeconds: confirmArgs.timeoutSeconds };
  if (fields.tabId === undefined && fields.account === undefined)
    return invalidArgs("\"account\" or \"tabId\" is required to name the Gmail account", usage);
  const set = (key: string) => fields[key] !== undefined && fields[key] !== false;
  if (!criteriaKeys.some(set))
    return invalidArgs("Name at least one criterion", usage);
  if (!actionKeys.some(set))
    return invalidArgs("Name at least one action", usage);
  if (set("larger") && set("smaller"))
    return invalidArgs("Use \"larger\" or \"smaller\", not both", usage);
  const criteria = Object.fromEntries(criteriaKeys.filter(set).map(key => [key, typeof fields[key] === "string" ? fields[key].trim() : fields[key]])) as FilterCriteria;
  return { kind: "create", fields, criteria, set, confirm: confirmArgs.confirm, timeoutSeconds: confirmArgs.timeoutSeconds };
}

async function finishUserCreate(pending: PendingUserFilter, waitMs: number, onStep: (step: string) => void, callDeadline?: number): Promise<ToolResult>
{
  const outcome = await waitForUserFilterSave(pending, waitMs, onStep, callDeadline);
  if (outcome.kind !== "saved")
    return userConfirmFailure(pending, outcome);
  return {
    ok: true,
    value: {
      account: pending.tab.account,
      tabId: outcome.tabId,
      created: true,
      via: "user" as const,
      buttonText: outcome.buttonText,
      userClick: outcome.userClick,
      saveStatus: outcome.saveStatus,
      watchedRequests: formatWatchEvents(outcome.events),
      filter: outcome.filter,
      matching: pending.matching,
      applied: outcome.applied,
    },
  };
}

async function applyToMatching(sync: (calls: SyncCall[]) => Promise<Awaited<ReturnType<typeof runSync>>>, query: string,
  actions: NewActions): Promise<{ ok: boolean; error?: string } | null>
{
  const changes = applyChanges(actions);
  if (!changes.add.length && !changes.remove.length)
    return null;
  const [answer] = await sync([{ endpoint: "s", body: applyBody(query, changes.add, changes.remove, Date.now()), keep: "text" }]);
  let parsed: unknown;
  try { parsed = answer.status === 200 && answer.text !== null ? JSON.parse(answer.text) : null; }
  catch { parsed = null; }
  const applyStatus = changeStatuses(parsed).get(1);
  return applyStatus === 0 ? { ok: true } : { ok: false, error: answer.status === 200 ? `Gmail refused the change (${applyStatus === undefined ? "no status" : `status ${applyStatus}`})`
    : `Gmail answered HTTP ${answer.status}` };
}

// Creates one Gmail filter through Gmail's settings request, falling back automatically to Gmail's own filter dialog when Gmail
// answers HTTP 403 (error 7, anti-abuse check), or preparing a visible dialog for user confirmation (confirm:"user"/"prepare"/"wait").
export const gmailCreateFilter: BrowserTool = {
  id: "appdata.gmail.createFilter",
  section: "appdata",
  group: "gmail",
  title: "Gmail: create a filter that labels, archives or marks mail (never deletes or forwards)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  maxTimeoutSeconds: 740,
  async run(args = {}, _files = [], context?: ToolContext)
  {
    const request = filterRequest(args);
    if ("ok" in request)
      return request;
    const callStart = Date.now();
    const callDeadline = context?.timeoutMs === undefined ? undefined : callStart + context.timeoutMs - 4_000;
    let step = "find the Gmail tab";
    try
    {
      if (request.kind === "wait")
      {
        step = `load pending filter confirmation ${request.pendingId}`;
        const pending = await pendingFilterStore.load(request.pendingId, "create");
        if (!pending)
          return invalidArgs(`No pending createFilter dialog for pendingId "${request.pendingId}"; prepare a new dialog with confirm:"prepare"`, usage);
        const waitMs = boundedUserWaitMs(request.timeoutSeconds, context?.timeoutMs, 20_000);
        return await finishUserCreate(pending, waitMs, next => { step = next; }, callDeadline);
      }

      const deadline = Date.now() + callMs;
      const { fields, criteria, set, confirm, timeoutSeconds } = request;
      const labelName = (fields.label as string | undefined)?.trim();
      const tab = await syncTab(fields.account as string | undefined, fields.tabId as number | undefined);
      if ("ok" in tab)
        return tab;
      const sync = (calls: SyncCall[]) => runSync(tab.tabId, tab.user, calls, Math.max(1_000, deadline - Date.now()));
      step = `read the filters through tab ${tab.tabId}`;
      const { definitions, filters } = await readFilters(sync);
      const label = labelName === undefined ? undefined : resolveFilterLabel(labelName, definitions, usage);
      if (label && "ok" in label)
        return label;
      const actions: NewActions = { labelId: label?.id ?? null, skipInbox: set("skipInbox"), markRead: set("markRead"), star: set("star"), neverSpam: set("neverSpam"),
        neverImportant: set("neverImportant") };
      step = `build the search query through tab ${tab.tabId}`;
      const entryCriteria = criteriaEntry(criteria);
      const [listed] = await sync([{ endpoint: "bv", body: criteriaQueryBody(entryCriteria, Date.now()), keep: "text" }]);
      const reply = parseReply(listed, "the search for the criteria");
      const query = builtQuery(reply);
      if (!query)
        throw new GmailStepError("Gmail built no search query from the criteria");
      const matching = listTotal(reply);
      const entry = filterEntry(newFilterId(Date.now(), Math.random), query, entryCriteria, actions, nextSortKey(filters.map(filter => filter.sortKey)));
      const wanted = parseFilter(entry, definitions).filter;
      const same = filters.find(({ filter }) => filter.query === query && sameActions(filter.actions, wanted.actions));
      if (same)
        return { ok: true, value: { account: tab.account, tabId: tab.tabId, created: false, filter: same.filter, matching, applied: null } };

      const dialogActions = { label: label?.name ?? null, skipInbox: actions.skipInbox, markRead: actions.markRead, star: actions.star,
        neverSpam: actions.neverSpam, neverImportant: actions.neverImportant, applyToExisting: fields.applyToExisting === true };

      if (confirm === "prepare" || confirm === "user")
      {
        const pending = await prepareFilterDialogForUser({
          tab,
          mode: "create",
          filterId: null,
          criteria,
          actions: dialogActions,
          expectedQuery: query,
          expectedActions: wanted.actions,
          beforeIds: new Set(filters.map(({ filter }) => filter.id)),
          deadline: Date.now() + 60_000,
          matching,
          onStep: next => { step = next; },
        });
        await pendingFilterStore.save(pending);
        if (confirm === "prepare")
          return {
            ok: true,
            value: {
              account: tab.account,
              tabId: pending.tabId,
              status: "waiting_for_user" as const,
              pendingId: pending.pendingId,
              buttonText: pending.buttonText,
              instruction: `Tell the user to review the filled filter dialog in tab ${pending.tabId} and click "${pending.buttonText}", then call appdata.gmail.createFilter with confirm:"wait" and pendingId:"${pending.pendingId}".`,
              matching,
            },
          };
        const waitMs = boundedUserWaitMs(timeoutSeconds, context?.timeoutMs, 30_000);
        return await finishUserCreate(pending, waitMs, next => { step = next; }, callDeadline);
      }

      const createViaDialog = async () =>
      {
        const outcome = await runFilterDialog({
          tab,
          mode: "create",
          filterId: null,
          criteria,
          actions: dialogActions,
          expectedQuery: query,
          expectedActions: wanted.actions,
          beforeIds: new Set(filters.map(({ filter }) => filter.id)),
          deadline,
          onStep: next => { step = next; },
        });
        return { ok: true as const, value: { account: tab.account, tabId: outcome.tabId, created: true, via: "dialog" as const,
          saveStatus: outcome.saveStatus, filter: outcome.filter, matching, applied: outcome.applied } };
      };

      if (await filterDialogMemory.required(tab.account))
        return await createViaDialog();

      let saveStatus: number;
      try
      {
        step = `create the filter through tab ${tab.tabId}`;
        saveStatus = await writeFilter(sync, filterCreateBody(entry), "the new filter", async () => (await readFilters(sync)).filters.some(({ filter }) => filter.id === entry[0]));
      }
      catch (error)
      {
        if (error instanceof AbuseCheckRefusal)
        {
          await filterDialogMemory.remember(tab.account);
          return await createViaDialog();
        }
        throw error;
      }

      let applied: { ok: boolean; error?: string } | null = null;
      if (fields.applyToExisting === true)
      {
        step = `apply the filter to matching conversations through tab ${tab.tabId}`;
        applied = await applyToMatching(sync, query, actions);
      }
      step = `read the new filter back through tab ${tab.tabId}`;
      const stored = (await readFilters(sync)).filters.find(({ filter }) => filter.id === entry[0]);
      if (!stored)
        throw new GmailStepError("Gmail accepted the filter but does not list it; check appdata.gmail.filters before you retry");
      return { ok: true, value: { account: tab.account, tabId: tab.tabId, created: true, via: "sync" as const, saveStatus, filter: stored.filter, matching, applied } };
    }
    catch (error)
    {
      return stepFailure("create the Gmail filter", step, error);
    }
  },
};
