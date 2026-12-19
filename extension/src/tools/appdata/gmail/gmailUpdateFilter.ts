import type { BrowserTool, ToolContext, ToolFailure, ToolResult } from "../../browserTool.ts";
import { gmailArgs, invalidArgs, isFailure } from "./gmailArgs.ts";
import type { ArgRule, GmailArgs } from "./gmailArgs.ts";
import { GmailStepError, stepFailure } from "./gmailTabs.ts";
import { actionKeys, builtQuery, criteriaEntry, criteriaKeys, criteriaQueryBody, filterEntry, filterIdPattern, filterRules, parseFilter,
  readFilters, refusedFilterKey, resolveFilterLabel, sameActions, validateConfirmArgs } from "./gmailFilterFormat.ts";
import type { ConfirmMode, Filter, FilterCriteria, NewActions } from "./gmailFilterFormat.ts";
import { boundedUserWaitMs, formatWatchEvents, pendingFilterStore, prepareFilterDialogForUser, readFreshFilters, runFilterDialog,
  userConfirmFailure, waitForUserFilterSave } from "./gmailFilterDialog.ts";
import type { PendingUserFilter } from "./gmailFilterDialog.ts";
import { listTotal, parseReply, runSync, syncTab } from "./gmailSync.ts";
import type { LabelDefinition } from "./gmailSync.ts";
import type { SyncCall } from "./gmailSyncPage.ts";

const callMs = 45_000;
const usage = "Use --args with account (the signed-in Gmail address) or tabId, id (a filter id from appdata.gmail.filters), and at least one criterion or action to change "
  + "(from, to, subject, hasWords, doesNotHave, hasAttachment, excludeChats, larger, smaller, label, skipInbox, markRead, star, neverSpam, neverImportant; pass null or false to clear a field), "
  + "optionally applyToExisting, confirm (\"auto\", \"user\", \"prepare\" or \"wait\"), timeoutSeconds (5 to 600) and pendingId (with confirm:\"wait\"). "
  + "The tool never edits delete, forward, importance, canned-response or category filters and never creates a label.";

const rules: Record<string, ArgRule> = {
  ...filterRules(true),
  id: { type: "string", expected: "a filter id from appdata.gmail.filters, such as \"z0000001796382444520*2976971903312409846\"",
    valid: value => typeof value === "string" && filterIdPattern.test(value) },
};

const changeKeys = [...criteriaKeys, ...actionKeys] as const;

type UpdateRequest =
  | { kind: "wait"; pendingId: string; timeoutSeconds: number }
  | { kind: "update"; fields: GmailArgs; id: string; confirm: Exclude<ConfirmMode, "wait">; timeoutSeconds: number };

function updateRequest(args: unknown): UpdateRequest | ToolFailure
{
  const refused = refusedFilterKey(args, usage, "edited");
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
  if (fields.id === undefined)
    return invalidArgs("\"id\" is required", usage);
  if (fields.tabId === undefined && fields.account === undefined)
    return invalidArgs("\"account\" or \"tabId\" is required to name the Gmail account", usage);
  if (!changeKeys.some(key => fields[key] !== undefined))
    return invalidArgs("Name at least one criterion or action to change", usage);
  if (typeof fields.larger === "string" && typeof fields.smaller === "string")
    return invalidArgs("Use \"larger\" or \"smaller\", not both", usage);
  return { kind: "update", fields, id: fields.id as string, confirm: confirmArgs.confirm, timeoutSeconds: confirmArgs.timeoutSeconds };
}

function unsupportedExistingReason(filter: Filter): string | null
{
  const reasons: string[] = [];
  if (filter.actions.delete)
    reasons.push("delete");
  if (filter.actions.forward)
    reasons.push("forward");
  if (filter.actions.category)
    reasons.push("category");
  if (filter.actions.alwaysImportant)
    reasons.push("alwaysImportant");
  if (filter.unknown?.length)
    reasons.push("unknown");
  return reasons.length ? reasons.join(", ") : null;
}

function mergeCriteria(existing: FilterCriteria, fields: GmailArgs): FilterCriteria | ToolFailure
{
  const next: FilterCriteria = { ...existing };
  for (const key of ["from", "to", "subject", "hasWords", "doesNotHave"] as const)
  {
    const value = fields[key];
    if (value === null)
      delete next[key];
    else if (typeof value === "string")
      next[key] = value.trim();
  }
  for (const key of ["hasAttachment", "excludeChats"] as const)
  {
    const value = fields[key];
    if (value === false)
      delete next[key];
    else if (value === true)
      next[key] = true;
  }
  if (fields.larger === null)
    delete next.larger;
  else if (typeof fields.larger === "string")
  {
    next.larger = fields.larger;
    delete next.smaller;
  }
  if (fields.smaller === null)
    delete next.smaller;
  else if (typeof fields.smaller === "string")
  {
    next.smaller = fields.smaller;
    delete next.larger;
  }
  if (!Object.keys(next).length)
    return invalidArgs("The updated filter would have no criteria", usage);
  return next;
}

function mergeActions(existing: Filter, fields: GmailArgs, definitions: LabelDefinition[]): { actions: NewActions; labelName: string | null } | ToolFailure
{
  let labelId: string | null = existing.actions.label ? existing.labelId ?? null : null;
  let labelName: string | null = existing.actions.label ?? null;
  if (fields.label === null)
  {
    labelId = null;
    labelName = null;
  }
  else if (typeof fields.label === "string")
  {
    const resolved = resolveFilterLabel(fields.label.trim(), definitions, usage);
    if ("ok" in resolved)
      return resolved;
    labelId = resolved.id;
    labelName = resolved.name;
  }
  const flag = (key: "skipInbox" | "markRead" | "star" | "neverSpam" | "neverImportant") =>
    fields[key] === undefined ? existing.actions[key] === true : fields[key] === true;
  const actions: NewActions = { labelId, skipInbox: flag("skipInbox"), markRead: flag("markRead"), star: flag("star"),
    neverSpam: flag("neverSpam"), neverImportant: flag("neverImportant") };
  if (!actions.labelId && !actions.skipInbox && !actions.markRead && !actions.star && !actions.neverSpam && !actions.neverImportant)
    return invalidArgs("The updated filter would have no actions", usage);
  return { actions, labelName };
}

async function finishUserUpdate(pending: PendingUserFilter, waitMs: number, onStep: (step: string) => void, callDeadline?: number): Promise<ToolResult>
{
  const outcome = await waitForUserFilterSave(pending, waitMs, onStep, callDeadline);
  if (outcome.kind !== "saved")
    return userConfirmFailure(pending, outcome);
  return {
    ok: true,
    value: {
      account: pending.tab.account,
      tabId: outcome.tabId,
      updated: true,
      via: "user" as const,
      buttonText: outcome.buttonText,
      userClick: outcome.userClick,
      saveStatus: outcome.saveStatus,
      watchedRequests: formatWatchEvents(outcome.events),
      previous: pending.previous,
      filter: outcome.filter,
      matching: pending.matching,
      applied: outcome.applied,
    },
  };
}

// Updates one existing Gmail filter by id through Gmail's own Edit Filter dialog, preserving untouched criteria and actions.
// Supports user-confirm mode (confirm:"user"/"prepare"/"wait"). Refuses delete, forward, category, alwaysImportant and unknown filters.
export const gmailUpdateFilter: BrowserTool = {
  id: "appdata.gmail.updateFilter",
  section: "appdata",
  group: "gmail",
  title: "Gmail: update an existing filter's criteria or actions (never deletes or forwards)",
  hosts: ["https://mail.google.com/*"],
  sensitive: false,
  maxTimeoutSeconds: 740,
  async run(args = {}, _files = [], context?: ToolContext)
  {
    const request = updateRequest(args);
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
        const pending = await pendingFilterStore.load(request.pendingId, "update");
        if (!pending)
          return invalidArgs(`No pending updateFilter dialog for pendingId "${request.pendingId}"; prepare a new dialog with confirm:"prepare"`, usage);
        const waitMs = boundedUserWaitMs(request.timeoutSeconds, context?.timeoutMs, 20_000);
        return await finishUserUpdate(pending, waitMs, next => { step = next; }, callDeadline);
      }

      const deadline = Date.now() + callMs;
      const { fields, id, confirm, timeoutSeconds } = request;
      const tab = await syncTab(fields.account as string | undefined, fields.tabId as number | undefined);
      if ("ok" in tab)
        return tab;
      const sync = (calls: SyncCall[]) => runSync(tab.tabId, tab.user, calls, Math.max(1_000, deadline - Date.now()));
      step = `read the filters through tab ${tab.tabId}`;
      let { definitions, filters } = await readFilters(sync);
      let existing = filters.find(({ filter }) => filter.id === id);
      if (!existing && Date.now() + 8_000 < deadline)
      {
        step = `read a fresh filter list for ${tab.account}`;
        ({ definitions, filters } = await readFreshFilters(tab, deadline));
        existing = filters.find(({ filter }) => filter.id === id);
      }
      if (!existing)
        return invalidArgs(`Gmail of ${tab.account} has no filter "${id}"; take the id from appdata.gmail.filters of that account`, usage);
      const unsupported = unsupportedExistingReason(existing.filter);
      if (unsupported)
        return { ok: false, code: "tool_denied", message: `Filter "${id}" has ${unsupported} actions; edit such filters only by hand in Gmail.` };

      const mergedCriteria = mergeCriteria(existing.filter.criteria, fields);
      if ("ok" in mergedCriteria)
        return mergedCriteria;
      const mergedActions = mergeActions(existing.filter, fields, definitions);
      if ("ok" in mergedActions)
        return mergedActions;

      step = `build the search query through tab ${tab.tabId}`;
      const entryCriteria = criteriaEntry(mergedCriteria);
      const [listed] = await sync([{ endpoint: "bv", body: criteriaQueryBody(entryCriteria, Date.now()), keep: "text" }]);
      const reply = parseReply(listed, "the search for the criteria");
      const query = builtQuery(reply);
      if (!query)
        throw new GmailStepError("Gmail built no search query from the criteria");
      const matching = listTotal(reply);
      const wanted = parseFilter(filterEntry(id, query, entryCriteria, mergedActions.actions, existing.sortKey), definitions).filter;
      if (existing.filter.query === query && sameActions(existing.filter.actions, wanted.actions) && fields.applyToExisting !== true)
        return { ok: true, value: { account: tab.account, tabId: tab.tabId, updated: false, previous: existing.filter, filter: existing.filter, matching, applied: null } };

      const dialogActions = { label: mergedActions.labelName, skipInbox: mergedActions.actions.skipInbox, markRead: mergedActions.actions.markRead,
        star: mergedActions.actions.star, neverSpam: mergedActions.actions.neverSpam, neverImportant: mergedActions.actions.neverImportant,
        applyToExisting: fields.applyToExisting === true };

      if (confirm === "prepare" || confirm === "user")
      {
        const pending = await prepareFilterDialogForUser({
          tab,
          mode: "update",
          filterId: id,
          criteria: mergedCriteria,
          actions: dialogActions,
          expectedQuery: query,
          expectedActions: wanted.actions,
          beforeIds: new Set(filters.map(({ filter }) => filter.id)),
          deadline: Date.now() + 60_000,
          matching,
          previous: existing.filter,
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
              instruction: `Tell the user to review the filled filter dialog in tab ${pending.tabId} and click "${pending.buttonText}", then call appdata.gmail.updateFilter with confirm:"wait" and pendingId:"${pending.pendingId}".`,
              previous: existing.filter,
              matching,
            },
          };
        const waitMs = boundedUserWaitMs(timeoutSeconds, context?.timeoutMs, 30_000);
        return await finishUserUpdate(pending, waitMs, next => { step = next; }, callDeadline);
      }

      const outcome = await runFilterDialog({
        tab,
        mode: "update",
        filterId: id,
        criteria: mergedCriteria,
        actions: dialogActions,
        expectedQuery: query,
        expectedActions: wanted.actions,
        beforeIds: new Set(filters.map(({ filter }) => filter.id)),
        previous: existing.filter,
        deadline,
        onStep: next => { step = next; },
      });
      return { ok: true, value: { account: tab.account, tabId: outcome.tabId, updated: true, via: "dialog" as const,
        saveStatus: outcome.saveStatus, previous: existing.filter, filter: outcome.filter, matching, applied: outcome.applied } };
    }
    catch (error)
    {
      return stepFailure("update the Gmail filter", step, error);
    }
  },
};
