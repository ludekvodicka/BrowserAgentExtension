import type { ToolFailure } from "../../browserTool.ts";
import { agentTabs } from "../../browser/tabs/agentTabs.ts";
import { debuggerSessions } from "../../page/debuggerSessions.ts";
import type { Send } from "../../page/debuggerSessions.ts";
import { keyEvents, typingSteps } from "../../page/trustedInput.ts";
import type { Platform } from "../../page/trustedInput.ts";
import { closeAgentTab, GmailStepError } from "./gmailTabs.ts";
import { gmailTabPage } from "./gmailTabPage.ts";
import { readFilters, sameActions, sizeParts } from "./gmailFilterFormat.ts";
import type { Filter, FilterActions, FilterCriteria, RawFilter } from "./gmailFilterFormat.ts";
import { gmailFilterDialogPage } from "./gmailFilterDialogPage.ts";
import type { FilterDialogActions, FilterDialogCommand, FilterDialogCriteria, FilterDialogStepResult, UserClickInfo } from "./gmailFilterDialogPage.ts";
import { gmailFilterWatchPage } from "./gmailFilterWatchPage.ts";
import type { FilterWatchCommand, FilterWatchEvent } from "./gmailFilterWatchPage.ts";
import { runSync } from "./gmailSync.ts";
import type { LabelDefinition, SyncTab } from "./gmailSync.ts";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const platform = (): Platform => /mac/i.test(globalThis.navigator?.userAgent ?? "") ? "mac" : "other";

const dialogReasonMessages: Record<string, string> = {
  filter_not_in_table: "Gmail's settings page does not list that filter",
  ambiguous_filter_links: "Gmail's settings page showed an unexpected number of action links for that filter",
  no_create_filter_link: "Gmail's settings page showed no Create a new filter link",
  no_criteria_dialog: "Gmail did not open the filter criteria dialog",
  missing_size_controls: "Gmail's filter dialog showed no size controls",
  has_attachment_failed: "Gmail's filter dialog did not accept the Has attachment checkbox",
  no_exclude_chats_control: "Gmail's filter dialog has no \"Don't include chats\" control",
  exclude_chats_failed: "Gmail's filter dialog did not accept the Don't include chats checkbox",
  continue_button_disabled: "Gmail kept the dialog's Create/Continue button disabled for those criteria",
  no_actions_dialog: "Gmail did not open the filter actions dialog",
  actions_layout_changed: "Gmail's filter actions dialog layout was not recognized; nothing was saved",
  forbidden_action_checked: "a delete, forward, importance, template or category action was checked in the dialog; nothing was saved",
  no_submit_button: "Gmail's filter dialog showed no enabled Create/Update button",
};

function describeDialogFailure(reason: string): string
{
  if (Object.hasOwn(dialogReasonMessages, reason))
    return dialogReasonMessages[reason];
  if (reason.startsWith("label:option_not_found:"))
    return `Gmail's label menu did not list "${reason.slice("label:option_not_found:".length)}"`;
  if (reason.startsWith("label:dropdown_did_not_open"))
    return "Gmail's label menu in the filter dialog did not open";
  if (reason.startsWith("label_not_selected:"))
    return `Gmail's filter dialog did not keep label "${reason.slice("label_not_selected:".length)}" selected`;
  if (reason.startsWith("checkbox_failed:"))
    return `Gmail's filter dialog did not accept the "${reason.slice("checkbox_failed:".length)}" checkbox`;
  if (reason.startsWith("missing_field:"))
    return `Gmail's filter dialog was missing input ${reason.slice("missing_field:".length)}`;
  if (reason.startsWith("field_not_filled:"))
    return `Gmail's filter dialog did not accept the "${reason.slice("field_not_filled:".length)}" criterion`;
  return `Gmail's filter dialog step failed (${reason})`;
}

export function dialogCriteria(criteria: FilterCriteria): FilterDialogCriteria
{
  const sizeText = criteria.larger ?? criteria.smaller;
  const parsed = sizeText === undefined ? null : sizeParts(sizeText);
  return {
    from: criteria.from ?? "",
    to: criteria.to ?? "",
    subject: criteria.subject ?? "",
    hasWords: criteria.hasWords ?? "",
    doesNotHave: criteria.doesNotHave ?? "",
    hasAttachment: criteria.hasAttachment === true,
    excludeChats: criteria.excludeChats === true,
    size: parsed ? { amount: parsed.amount, operator: criteria.larger !== undefined ? "larger" : "smaller", unitIndex: parsed.unitIndex } : null,
  };
}

async function tabSignedInAs(tabId: number, account: string): Promise<boolean>
{
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func: gmailTabPage }).catch(() => []);
  const info = injection?.result;
  return Boolean(info?.account && info.ik && info.user && info.account.toLowerCase() === account.toLowerCase());
}

// Opens a fresh Gmail tab beside `sourceTab` (or restores/focuses its window for user-confirm mode, or opens an unfocused
// window when `sourceTab`'s window is minimized for automatic mode) and records it as an agent tab. When `waitSignedIn` is
// false, skips main-world `GLOBALS` polling so callers that only need the page DOM leave Gmail's main world untouched.
export async function openFreshGmailTab(sourceTab: SyncTab, hash: string, deadline: number, active = false, focusWindow = false, waitSignedIn = true): Promise<number>
{
  const url = `https://mail.google.com/mail/u/${sourceTab.user}/${hash}`;
  const beside = await chrome.tabs.get(sourceTab.tabId).catch(() => null);
  const win = active && beside && typeof chrome.windows?.get === "function" ? await chrome.windows.get(beside.windowId).catch(() => null) : null;
  let tabId: number | undefined;
  if (active && focusWindow && beside && win?.state === "minimized" && typeof chrome.windows?.update === "function")
  {
    await chrome.windows.update(beside.windowId, { state: "normal", focused: true }).catch(() => {});
    const opened = await chrome.tabs.create({ windowId: beside.windowId, index: beside.index + 1, active: true, url });
    tabId = opened.id;
  }
  else if (active && !focusWindow && win?.state === "minimized" && typeof chrome.windows?.create === "function")
  {
    const created = await chrome.windows.create({ url, focused: false, width: 1280, height: 900, type: "normal" });
    tabId = created?.tabs?.[0]?.id;
  }
  else if (beside)
  {
    const opened = await chrome.tabs.create({ windowId: beside.windowId, index: beside.index + 1, active, url });
    tabId = opened.id;
    if (focusWindow && typeof chrome.windows?.update === "function")
      await chrome.windows.update(beside.windowId, { focused: true }).catch(() => {});
  }
  else
  {
    const opened = await chrome.tabs.create({ active, url });
    tabId = opened.id;
  }
  if (tabId === undefined)
    throw new GmailStepError("the browser returned no id for the new tab");
  await agentTabs.record(tabId);
  if (!waitSignedIn)
    return tabId;
  const waitUntil = Math.min(deadline, Date.now() + 20_000);
  while (Date.now() < waitUntil)
  {
    if (await tabSignedInAs(tabId, sourceTab.account))
      return tabId;
    await sleep(300);
  }
  await closeAgentTab(tabId);
  throw new GmailStepError(`Gmail of ${sourceTab.account} did not finish loading in the fresh tab in time`);
}

// Reads filters from a tab, retrying briefly if a freshly opened tab's XSRF script is not parsed yet.
export async function readFiltersReady(tabId: number, user: string, deadline: number): Promise<{ definitions: LabelDefinition[]; filters: RawFilter[]; historyId: number | null }>
{
  const sync = (calls: Parameters<typeof runSync>[2]) => runSync(tabId, user, calls, Math.max(1_000, deadline - Date.now()));
  for (let attempt = 1; ; attempt++)
  {
    try
    {
      return await readFilters(sync);
    }
    catch (error)
    {
      const retrying = error instanceof GmailStepError && error.message.includes("shows no client data") && attempt < 8 && Date.now() + 500 < deadline;
      if (!retrying)
        throw error;
      await sleep(300);
    }
  }
}

export async function readFreshFilters(sourceTab: SyncTab, deadline: number): Promise<{ tabId: number; definitions: LabelDefinition[]; filters: RawFilter[]; historyId: number | null }>
{
  const tabId = await openFreshGmailTab(sourceTab, "#settings/filters", deadline);
  try
  {
    const result = await readFiltersReady(tabId, sourceTab.user, deadline);
    return { tabId, ...result };
  }
  finally
  {
    await closeAgentTab(tabId);
  }
}

async function runDialogStep(tabId: number, command: FilterDialogCommand): Promise<FilterDialogStepResult>
{
  const [injection] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, func: gmailFilterDialogPage, args: [command] });
  const result = injection?.result;
  if (!result)
    throw new GmailStepError(`the filter dialog script in tab ${tabId} returned no result; the tab navigated or reloaded`);
  return result;
}

// Isolated world reads the same PerformanceResourceTiming entries as the page without writing to Gmail's main-world window.
async function runWatch(tabId: number, command: FilterWatchCommand): Promise<FilterWatchEvent[]>
{
  const injections = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: gmailFilterWatchPage, args: [command] }).catch(() => []);
  return injections.flatMap(injection => Array.isArray(injection?.result) ? injection.result : []);
}

function assertDialogOk(result: FilterDialogStepResult): void
{
  if (result.kind === "failed")
    throw new GmailStepError(describeDialogFailure(result.reason));
  if (result.kind !== "ok")
    throw new GmailStepError("the filter dialog script returned an unexpected result");
}

function assertPoint(result: FilterDialogStepResult, fallback: string): { x: number; y: number }
{
  if (result.kind === "failed")
    throw new GmailStepError(describeDialogFailure(result.reason));
  if (result.kind !== "point")
    throw new GmailStepError(fallback);
  return { x: result.x, y: result.y };
}

export function findSavedFilter(filters: RawFilter[], mode: "create" | "update", filterId: string | null, expectedQuery: string, expectedActions: FilterActions,
  beforeIds: Set<string>, previous?: Filter): RawFilter | undefined
{
  if (mode === "update" && filterId !== null)
  {
    const kept = filters.find(({ filter }) => filter.id === filterId && filter.query === expectedQuery && sameActions(filter.actions, expectedActions));
    if (kept)
      return kept;
    const replaced = filters.find(({ filter }) => !beforeIds.has(filter.id) && filter.query === expectedQuery && sameActions(filter.actions, expectedActions));
    if (replaced)
      return replaced;
    // Fallback only if the filter on the server actually differs from its previous state (in case Gmail normalized the query differently).
    return filters.find(({ filter }) => filter.id === filterId && sameActions(filter.actions, expectedActions)
      && (!previous || filter.query !== previous.query || !sameActions(filter.actions, previous.actions)));
  }
  const created = filters.find(({ filter }) => !beforeIds.has(filter.id) && filter.query === expectedQuery && sameActions(filter.actions, expectedActions));
  if (created)
    return created;
  return filters.find(({ filter }) => !beforeIds.has(filter.id) && sameActions(filter.actions, expectedActions));
}

export type ReadBackDiagnostics = {
  attempts: number;
  retries: number;
  lastFetchedAt: string | null;
  lastFilterCount: number | null;
  closestCandidate: Filter | null;
};

const normalizedFrom = (value: string | undefined) => value?.trim().toLowerCase() ?? "";

// Picks the most informative filter from the last read-back list when matching fails, preferring the updated id,
// a new filter with the same `from`, any filter with the same `from`, exact query match, or the newest added filter.
export function findClosestCandidate(filters: RawFilter[], mode: "create" | "update", filterId: string | null, expectedQuery: string,
  expectedCriteria: FilterCriteria | undefined, beforeIds: Set<string>): Filter | null
{
  const list = filters.map(entry => entry.filter);
  if (mode === "update" && filterId !== null)
  {
    const current = list.find(filter => filter.id === filterId);
    if (current)
      return current;
  }
  const expectedFrom = normalizedFrom(expectedCriteria?.from);
  if (expectedFrom)
  {
    const sameFrom = list.filter(filter => normalizedFrom(filter.criteria.from) === expectedFrom);
    const addedSameFrom = sameFrom.filter(filter => !beforeIds.has(filter.id));
    if (addedSameFrom.length)
      return addedSameFrom.at(-1)!;
    const exactQuerySameFrom = sameFrom.filter(filter => filter.query === expectedQuery);
    if (exactQuerySameFrom.length)
      return exactQuerySameFrom.at(-1)!;
    if (sameFrom.length)
      return sameFrom.at(-1)!;
  }
  const added = list.filter(filter => !beforeIds.has(filter.id));
  const addedQuery = added.filter(filter => filter.query === expectedQuery);
  if (addedQuery.length)
    return addedQuery.at(-1)!;
  const sameQuery = list.filter(filter => filter.query === expectedQuery);
  if (sameQuery.length)
    return sameQuery.at(-1)!;
  return added.at(-1) ?? null;
}

function formatCandidateFilter(filter: Filter): string
{
  const fromPart = filter.criteria.from ? ` from="${filter.criteria.from}"` : "";
  const labelIdPart = filter.labelId ? ` labelId=${filter.labelId}` : "";
  return `${filter.id} query="${filter.query}"${fromPart} actions=${JSON.stringify(filter.actions)}${labelIdPart}`;
}

export function formatReadBackDiagnostics(diagnostics: ReadBackDiagnostics): string
{
  const { attempts, retries, lastFetchedAt, lastFilterCount, closestCandidate } = diagnostics;
  const retryText = `${retries} ${retries === 1 ? "retry" : "retries"}`;
  const countText = lastFilterCount === null ? "none" : String(lastFilterCount);
  const candidateText = closestCandidate ? formatCandidateFilter(closestCandidate) : "none";
  return `read-back: ${attempts} ${attempts === 1 ? "attempt" : "attempts"} (${retryText}), last fetchedAt=${lastFetchedAt ?? "none"}, filters=${countText}, closest candidate=${candidateText}`;
}

export type FilterDialogRun = {
  tab: SyncTab;
  mode: "create" | "update";
  filterId: string | null;
  criteria: FilterCriteria;
  actions: FilterDialogActions;
  expectedQuery: string;
  expectedActions: FilterActions;
  beforeIds: Set<string>;
  previous?: Filter;
  deadline: number;
  onStep?: (step: string) => void;
};

export type FilterDialogOutcome = {
  filter: Filter;
  saveStatus: number | null;
  applied: { ok: boolean; error?: string } | null;
  tabId: number;
};

export type PendingUserFilter = {
  pendingId: string;
  mode: "create" | "update";
  tab: SyncTab;
  tabId: number;
  reuse: boolean;
  previousActive: number | null;
  filterId: string | null;
  expectedCriteria?: FilterCriteria;
  expectedQuery: string;
  expectedActions: FilterActions;
  beforeIds: string[];
  applyToExisting: boolean;
  matching: { total: number; exact: boolean } | null;
  previous?: Filter;
  buttonText: string;
  createdAt: number;
};

export type UserConfirmOutcome =
  | { kind: "saved"; filter: Filter; saveStatus: number | null; applied: { ok: boolean; error?: string } | null; events: FilterWatchEvent[]; userClick: UserClickInfo | null; tabId: number; buttonText: string }
  | { kind: "timeout"; tabId: number; buttonText: string; waitedSeconds: number }
  | { kind: "user_cancelled"; tabId: number; buttonText: string; closeReason: "tab_closed" | "navigated"; events: FilterWatchEvent[] }
  | { kind: "dialog_closed_without_click"; tabId: number; buttonText: string; events: FilterWatchEvent[]; untrustedClick: UserClickInfo | null; gmailActivity: boolean }
  | { kind: "gmail_not_saved"; tabId: number; buttonText: string; events: FilterWatchEvent[]; userClick: UserClickInfo; reason: string };

const pendingPrefix = "gmailFilterPending:";
const pendingMaxAgeMs = 30 * 60_000;

export const pendingFilterStore = {
  async save(pending: PendingUserFilter): Promise<void>
  {
    await chrome.storage.session.set({ [`${pendingPrefix}${pending.pendingId}`]: pending });
  },
  async load(pendingId: string, mode: "create" | "update"): Promise<PendingUserFilter | null>
  {
    const key = `${pendingPrefix}${pendingId}`;
    const stored: Record<string, unknown> = await chrome.storage.session.get(key).catch(() => ({}));
    const entry = stored[key] as PendingUserFilter | undefined;
    if (!entry || entry.mode !== mode || Date.now() - entry.createdAt > pendingMaxAgeMs)
      return null;
    return entry;
  },
  async remove(pendingId: string): Promise<void>
  {
    await chrome.storage.session.remove(`${pendingPrefix}${pendingId}`).catch(() => {});
  },
};

export function formatWatchEvents(events: FilterWatchEvent[]): string[]
{
  return events.map(event => `${event.kind}:${event.status}${event.elapsedMs === undefined ? "" : `@${event.elapsedMs}ms`}${event.tab === "other" ? "(other)" : ""}`);
}

async function waitForFiltersPage(tabId: number, mode: "create" | "update", filterId: string | null, deadline: number): Promise<void>
{
  const readyEnd = Math.min(deadline - 4_000, Date.now() + 20_000);
  let ready: FilterDialogStepResult = { kind: "waiting" };
  for (;;)
  {
    ready = await runDialogStep(tabId, { step: "waitReady", filterId }).catch(() => ({ kind: "waiting" as const }));
    if (ready.kind === "ready" || Date.now() >= readyEnd)
      break;
    await sleep(250);
  }
  if (ready.kind !== "ready")
    throw new GmailStepError("Gmail's Filters settings page did not finish rendering in time");
  if (mode === "update" && !ready.filterFound)
    throw new GmailStepError(`Gmail's settings page does not list filter "${filterId ?? ""}"`);
}

async function cdpClick(send: Send, x: number, y: number): Promise<void>
{
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseMoved", x: Math.max(0, x - 2), y, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await sleep(40);
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await sleep(45);
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

// Moves the pointer along an eased curve to the Save button, pauses briefly, and holds the button for ~95 ms.
async function cdpHumanClick(send: Send, x: number, y: number): Promise<void>
{
  const startX = Math.max(20, x - 190);
  const startY = Math.max(20, y - 120);
  const steps = 14;
  for (let i = 1; i <= steps; i++)
  {
    const t = i / steps;
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    const arc = Math.sin(t * Math.PI) * 18;
    const px = Math.round(startX + (x - startX) * ease);
    const py = Math.round(startY + (y - startY) * ease - arc);
    await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseMoved", x: px, y: py, button: "none", buttons: 0 });
    await sleep(18);
  }
  await sleep(110);
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseMoved", x: Math.max(0, x - 1), y, button: "none", buttons: 0 });
  await sleep(55);
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseMoved", x, y, button: "none", buttons: 0 });
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await sleep(95);
  await send("Input.dispatchMouseEvent", { pointerType: "mouse", type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

async function cdpTypeSteps(send: Send, steps: ReturnType<typeof typingSteps>): Promise<void>
{
  for (const step of steps)
    if ("insert" in step)
      await send("Input.insertText", { text: step.insert });
    else for (const event of step.keys)
      await send("Input.dispatchKeyEvent", event);
}

async function cdpPickMenu(send: Send, tabId: number, trigger: { x: number; y: number }, target: { name: string } | { index: number }, prefix: string): Promise<void>
{
  await cdpClick(send, trigger.x, trigger.y);
  await sleep(700);
  const option = assertPoint(await runDialogStep(tabId, { step: "menuOptionPoint", target, prefix }), `the filter dialog script returned no ${prefix} option point`);
  await cdpClick(send, option.x, option.y);
  await sleep(700);
}

async function fillCriteriaTrusted(send: Send, tabId: number, criteria: FilterDialogCriteria): Promise<void>
{
  const plan = await runDialogStep(tabId, { step: "criteriaPlan", criteria });
  if (plan.kind === "failed")
    throw new GmailStepError(describeDialogFailure(plan.reason));
  if (plan.kind !== "criteriaPlan")
    throw new GmailStepError("the filter dialog script returned no criteria plan");
  const currentPlatform = platform();
  const selectAll = keyEvents(currentPlatform === "mac" ? "Meta+a" : "Control+a", currentPlatform)!;
  const backspace = keyEvents("Backspace", currentPlatform)!;
  for (const field of plan.fields)
  {
    assertDialogOk(await runDialogStep(tabId, { step: "focusCriteriaField", selector: field.selector }));
    await sleep(100);
    // Match page.input fill: always clear with trusted select-all + backspace before inserting text.
    await cdpTypeSteps(send, [{ keys: selectAll }, { keys: backspace }]);
    if (field.value)
      await cdpTypeSteps(send, typingSteps(field.value, currentPlatform));
    await sleep(120);
  }
  if (plan.sizeOperator)
    await cdpPickMenu(send, tabId, plan.sizeOperator, { index: plan.sizeOperator.index }, "size_operator");
  if (plan.sizeUnit)
    await cdpPickMenu(send, tabId, plan.sizeUnit, { index: plan.sizeUnit.index }, "size_unit");
  for (const item of plan.clicks)
  {
    await cdpClick(send, item.x, item.y);
    await sleep(250);
  }
  const next = assertPoint(await runDialogStep(tabId, { step: "criteriaContinuePoint", criteria }), "the filter dialog script returned no Continue button point");
  await sleep(150);
  await cdpClick(send, next.x, next.y);
  assertDialogOk(await runDialogStep(tabId, { step: "waitDialog", which: "actions", ms: 12_000 }));
}

async function fillActionsTrusted(send: Send, tabId: number, actions: FilterDialogActions): Promise<void>
{
  const plan = await runDialogStep(tabId, { step: "actionPlan", actions });
  if (plan.kind === "failed")
    throw new GmailStepError(describeDialogFailure(plan.reason));
  if (plan.kind !== "actionPlan")
    throw new GmailStepError("the filter dialog script returned no action plan");
  for (const item of plan.clicks)
  {
    await cdpClick(send, item.x, item.y);
    await sleep(300);
  }
  if (plan.labelDropdown && actions.label)
    await cdpPickMenu(send, tabId, plan.labelDropdown, { name: actions.label }, "label");
  let verified = await runDialogStep(tabId, { step: "verifyActions", actions });
  if (verified.kind === "failed" && verified.reason === "checkbox_failed:label")
  {
    const retry = await runDialogStep(tabId, { step: "actionPlan", actions });
    if (retry.kind === "actionPlan")
      for (const item of retry.clicks)
      {
        await cdpClick(send, item.x, item.y);
        await sleep(300);
      }
    verified = await runDialogStep(tabId, { step: "verifyActions", actions });
  }
  assertDialogOk(verified);
}

// Drives the filter create/edit dialog through trusted CDP input without Network.enable, uses a human-like pointer path
// and press hold on Save, detaches chrome.debugger immediately after mouseReleased, and observes Gmail's save requests
// through read-only PerformanceResourceTiming.
async function runDialogTrusted(tabId: number, otherTabId: number, filterId: string | null, criteria: FilterDialogCriteria, actions: FilterDialogActions,
  deadline: number, onStep?: (step: string) => void): Promise<{ events: FilterWatchEvent[]; focusNote: string }>
{
  let metricsOverridden = false;
  let focusNote = "";
  try
  {
    const run = await debuggerSessions.run(tabId, async send =>
    {
      // Narrow or minimized windows clip the dialog; give it a desktop layout viewport while driving it.
      const layout = await send("Page.getLayoutMetrics").catch(() => null) as { cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } } | null;
      const width = layout?.cssLayoutViewport?.clientWidth ?? 0;
      const height = layout?.cssLayoutViewport?.clientHeight ?? 0;
      if (width < 900 || height < 700)
      {
        await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
        metricsOverridden = true;
        await sleep(150);
      }
      try
      {
        onStep?.(`open the filter dialog in tab ${tabId}`);
        const openPt = await runDialogStep(tabId, { step: "openPoint", filterId });
        let opened = false;
        if (openPt.kind === "point")
        {
          await cdpClick(send, openPt.x, openPt.y);
          const waited = await runDialogStep(tabId, { step: "waitDialog", which: "criteria", ms: 2_500 });
          opened = waited.kind === "ok";
        }
        if (!opened)
          assertDialogOk(await runDialogStep(tabId, { step: "open", filterId }));

        onStep?.(`fill the filter criteria in tab ${tabId}`);
        await fillCriteriaTrusted(send, tabId, criteria);
        await sleep(800);

        onStep?.(`fill the filter actions in tab ${tabId}`);
        await fillActionsTrusted(send, tabId, actions);

        onStep?.(`submit the filter dialog in tab ${tabId}`);
        await focusTabAndWindow(tabId);
        await sleep(150);
        const focus = await runDialogStep(tabId, { step: "focusState" }).catch(() => null);
        if (focus?.kind === "focusState")
          focusNote = `vis=${focus.visibility},focus=${String(focus.hasFocus)}`;
        await runWatch(tabId, "start");
        if (otherTabId !== tabId)
          await runWatch(otherTabId, "start");
        const submitPt = assertPoint(await runDialogStep(tabId, { step: "submitPoint" }), "the filter dialog script returned no submit point");
        await cdpHumanClick(send, submitPt.x, submitPt.y);
        await sleep(30);
        return true;
      }
      finally
      {
        if (metricsOverridden)
          await send("Emulation.clearDeviceMetricsOverride").catch(() => {});
      }
    });
    if (typeof run === "object" && run !== null && "ok" in run)
      throw new GmailStepError(run.message);
  }
  finally
  {
    // Detach immediately after mouseReleased, before Gmail's BotGuard / st/s check finishes.
    await debuggerSessions.detach(tabId);
  }

  let events: FilterWatchEvent[] = [];
  try
  {
    const saveEnd = Math.min(deadline - 4_000, Date.now() + 7_500);
    let firstAbuseAt = 0;
    while (Date.now() < saveEnd)
    {
      await sleep(250);
      events = await readWatchedPair(tabId, otherTabId, "read", true);
      if (events.some(event => (event.kind === "save" || event.kind === "sync") && event.status > 0))
      {
        await sleep(300);
        break;
      }
      if (events.some(event => event.kind === "abuse" && event.status > 0 && event.status !== 200))
        break;
      if (!firstAbuseAt && events.some(event => event.kind === "abuse" && event.status === 200))
        firstAbuseAt = Date.now();
      if (firstAbuseAt && Date.now() - firstAbuseAt >= 3_000)
        break;
    }
  }
  finally
  {
    const stopped = await readWatchedPair(tabId, otherTabId, "stop", true);
    if (stopped.length >= events.length)
      events = stopped;
  }
  return { events, focusNote };
}

// DOM-event fallback used when chrome.debugger is unavailable (e.g. unit tests).
async function runDialogDom(tabId: number, filterId: string | null, criteria: FilterDialogCriteria, actions: FilterDialogActions,
  deadline: number, onStep?: (step: string) => void): Promise<FilterWatchEvent[]>
{
  onStep?.(`open the filter dialog in tab ${tabId}`);
  assertDialogOk(await runDialogStep(tabId, { step: "open", filterId }));
  onStep?.(`fill the filter criteria in tab ${tabId}`);
  assertDialogOk(await runDialogStep(tabId, { step: "fillCriteria", criteria }));
  onStep?.(`fill the filter actions in tab ${tabId}`);
  assertDialogOk(await runDialogStep(tabId, { step: "fillActions", actions }));
  onStep?.(`submit the filter dialog in tab ${tabId}`);
  await runWatch(tabId, "start");
  let events: FilterWatchEvent[] = [];
  try
  {
    assertDialogOk(await runDialogStep(tabId, { step: "submit" }));
    const saveEnd = Math.min(deadline - 2_000, Date.now() + 9_000);
    while (Date.now() < saveEnd)
    {
      await sleep(200);
      events = await runWatch(tabId, "read");
      const hasSave = events.some(event => event.kind === "save" || event.kind === "sync");
      const hasApply = !actions.applyToExisting || events.some(event => event.kind === "apply");
      if (hasSave && hasApply)
        break;
    }
  }
  finally
  {
    const stopped = await runWatch(tabId, "stop");
    if (stopped.length >= events.length)
      events = stopped;
  }
  return events;
}

function checkWatchEvents(events: FilterWatchEvent[], applyToExisting: boolean): { saveStatus: number | null; applied: { ok: boolean; error?: string } | null }
{
  const saveEvent = [...events].reverse().find(event => event.kind === "save") ?? [...events].reverse().find(event => event.kind === "sync");
  const abuseEvent = [...events].reverse().find(event => event.kind === "abuse");
  const applyEvent = [...events].reverse().find(event => event.kind === "apply");
  if (saveEvent && saveEvent.status > 0 && saveEvent.status !== 200)
    throw new GmailStepError(`Gmail's filter dialog save failed with HTTP ${saveEvent.status}${saveEvent.error === undefined ? "" : ` (error ${saveEvent.error})`}`);
  if (saveEvent && saveEvent.changeStatus !== undefined && saveEvent.changeStatus !== 0)
    throw new GmailStepError(`Gmail refused the filter dialog save (status ${saveEvent.changeStatus})`);
  if (!saveEvent && abuseEvent && abuseEvent.status > 0 && abuseEvent.status !== 200)
    throw new GmailStepError(`Gmail's anti-abuse check in the filter dialog failed with HTTP ${abuseEvent.status}${abuseEvent.error === undefined ? "" : ` (error ${abuseEvent.error})`}`);
  const statusSource = saveEvent && saveEvent.status > 0 ? saveEvent : abuseEvent && abuseEvent.status > 0 ? abuseEvent : null;
  const saveStatus = statusSource ? statusSource.status : null;
  if (!applyToExisting)
    return { saveStatus, applied: null };
  if (!applyEvent || applyEvent.status === 200 && (applyEvent.changeStatus === undefined || applyEvent.changeStatus === 0))
    return { saveStatus, applied: { ok: true } };
  const error = applyEvent.status === 200
    ? `Gmail refused applying to existing conversations (status ${applyEvent.changeStatus ?? "unknown"})`
    : `Gmail answered HTTP ${applyEvent.status}`;
  return { saveStatus, applied: { ok: false, error } };
}

async function readBackSaved(tabId: number, options: FilterDialogRun, events: FilterWatchEvent[], focusNote = ""): Promise<Filter>
{
  const { tab, mode, filterId, expectedQuery, expectedActions, beforeIds, previous, deadline } = options;
  for (let attempt = 1; attempt <= 4; attempt++)
  {
    const fresh = await readFiltersReady(tabId, tab.user, deadline);
    const stored = findSavedFilter(fresh.filters, mode, filterId, expectedQuery, expectedActions, beforeIds, previous);
    if (stored)
      return stored.filter;
    if (attempt === 4 || Date.now() + 1_000 >= deadline)
      break;
    await sleep(900);
  }
  const seen = formatWatchEvents(events).join(", ") || "none";
  const detail = focusNote ? `${seen}; ${focusNote}` : seen;
  throw new GmailStepError(`Gmail's filter dialog finished (requests: ${detail}), but a fresh filter list does not show the saved filter. `
    + "Gmail likely rejected the automated save click; retry with confirm:\"user\" (or confirm:\"prepare\" + confirm:\"wait\") so the user clicks the save button");
}

// Creates or updates one filter by driving Gmail's own filter dialog in a #settings/filters tab (reusing the given tab if
// it already shows #settings/filters, otherwise opening and closing a fresh tab), watching Gmail's save request to capture
// its HTTP status, then verifying the saved filter with a fresh sync read.
export async function runFilterDialog(options: FilterDialogRun): Promise<FilterDialogOutcome>
{
  const { tab, mode, filterId, criteria, actions, deadline, onStep } = options;
  const sourceInfo = await chrome.tabs.get(tab.tabId).catch(() => null);
  const reuse = Boolean(sourceInfo?.url?.includes("#settings/filters"));
  const previousActive = !reuse && sourceInfo && typeof chrome.tabs.query === "function"
    ? (await chrome.tabs.query({ windowId: sourceInfo.windowId, active: true }).catch(() => []))[0]?.id
    : undefined;
  let tabId = tab.tabId;
  if (!reuse)
  {
    onStep?.("open a fresh Gmail settings tab");
    tabId = await openFreshGmailTab(tab, "#settings/filters", deadline, true, true);
  }
  try
  {
    onStep?.(`wait for the filters page in tab ${tabId}`);
    await waitForFiltersPage(tabId, mode, filterId, deadline);
    const builtCriteria = dialogCriteria(criteria);
    const { events, focusNote } = typeof chrome.debugger?.attach === "function"
      ? await runDialogTrusted(tabId, tab.tabId, filterId, builtCriteria, actions, deadline, onStep)
      : { events: await runDialogDom(tabId, filterId, builtCriteria, actions, deadline, onStep), focusNote: "" };
    const { saveStatus, applied } = checkWatchEvents(events, actions.applyToExisting);
    onStep?.(`read the saved filter back through tab ${tabId}`);
    const filter = await readBackSaved(tabId, options, events, focusNote);
    return { filter, saveStatus, applied, tabId };
  }
  finally
  {
    if (!reuse)
    {
      await closeAgentTab(tabId);
      if (previousActive !== undefined && typeof chrome.tabs.update === "function")
        await chrome.tabs.update(previousActive, { active: true }).catch(() => {});
    }
  }
}

async function focusTabAndWindow(tabId: number): Promise<void>
{
  const info = await chrome.tabs.get(tabId).catch(() => null);
  if (!info)
    return;
  if (typeof chrome.tabs.update === "function")
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  if (typeof chrome.windows?.update === "function")
    await chrome.windows.update(info.windowId, { focused: true }).catch(() => {});
}

async function fillDialogWithoutSubmit(tabId: number, filterId: string | null, criteria: FilterDialogCriteria, actions: FilterDialogActions,
  onStep?: (step: string) => void): Promise<void>
{
  if (typeof chrome.debugger?.attach === "function")
  {
    // Match tools/gmail-create-filter.sh: open the criteria dialog via an isolated-world DOM click before attaching the
    // debugger, let the dialog and Step 2 search results settle, drive Step 1 and Step 2 via trusted CDP input without
    // overriding viewport metrics, and detach cleanly before handing off to the user.
    onStep?.(`open the filter dialog in tab ${tabId}`);
    assertDialogOk(await runDialogStep(tabId, { step: "open", filterId }));
    await sleep(1_500);
    try
    {
      const run = await debuggerSessions.run(tabId, async send =>
      {
        onStep?.(`fill the filter criteria in tab ${tabId}`);
        await fillCriteriaTrusted(send, tabId, criteria);
        await sleep(2_500);

        onStep?.(`fill the filter actions in tab ${tabId}`);
        await fillActionsTrusted(send, tabId, actions);
        await sleep(500);
        return true;
      });
      if (typeof run === "object" && run !== null && "ok" in run)
        throw new GmailStepError(run.message);
    }
    finally
    {
      await debuggerSessions.detach(tabId);
    }
  }
  else
  {
    onStep?.(`open the filter dialog in tab ${tabId}`);
    assertDialogOk(await runDialogStep(tabId, { step: "open", filterId }));
    onStep?.(`fill the filter criteria in tab ${tabId}`);
    assertDialogOk(await runDialogStep(tabId, { step: "fillCriteria", criteria }));
    onStep?.(`fill the filter actions in tab ${tabId}`);
    assertDialogOk(await runDialogStep(tabId, { step: "fillActions", actions }));
  }
}

// Always opens a fresh visible, active #settings/filters tab (never reuses an existing settings tab and never runs main-world
// scripts in it), opens the dialog via DOM click, fills both steps via trusted input with settle pauses, detaches the debugger,
// starts isolated-world resource and click watching, and returns the pending confirmation state.
export async function prepareFilterDialogForUser(options: FilterDialogRun & { matching: { total: number; exact: boolean } | null; previous?: Filter }): Promise<PendingUserFilter>
{
  const { tab, mode, filterId, criteria, actions, expectedQuery, expectedActions, beforeIds, deadline, onStep, matching, previous } = options;
  const sourceInfo = await chrome.tabs.get(tab.tabId).catch(() => null);
  const previousActive = sourceInfo && typeof chrome.tabs.query === "function"
    ? (await chrome.tabs.query({ windowId: sourceInfo.windowId, active: true }).catch(() => []))[0]?.id ?? null
    : null;
  onStep?.("open a visible Gmail settings tab");
  const tabId = await openFreshGmailTab(tab, "#settings/filters", deadline, true, true, false);
  const trusted = typeof chrome.debugger?.attach === "function";
  try
  {
    if (trusted)
      await sleep(2_000);
    onStep?.(`wait for the filters page in tab ${tabId}`);
    await waitForFiltersPage(tabId, mode, filterId, deadline);
    if (trusted)
      await sleep(1_000);
    await fillDialogWithoutSubmit(tabId, filterId, dialogCriteria(criteria), actions, onStep);

    onStep?.(`read the save button label in tab ${tabId}`);
    const button = await runDialogStep(tabId, { step: "submitButtonInfo" });
    if (button.kind === "failed")
      throw new GmailStepError(describeDialogFailure(button.reason));
    if (button.kind !== "button")
      throw new GmailStepError("the filter dialog script returned no save button label");

    await runWatch(tabId, "start");
    if (tab.tabId !== tabId)
      await runWatch(tab.tabId, "start");
    await runDialogStep(tabId, { step: "userClickWatch", action: "start" });
    return {
      pendingId: crypto.randomUUID(),
      mode,
      tab,
      tabId,
      reuse: false,
      previousActive,
      filterId,
      expectedCriteria: criteria,
      expectedQuery,
      expectedActions,
      beforeIds: [...beforeIds],
      applyToExisting: actions.applyToExisting,
      matching,
      ...(previous ? { previous } : {}),
      buttonText: button.label,
      createdAt: Date.now(),
    };
  }
  catch (error)
  {
    await closeAgentTab(tabId);
    if (previousActive !== null && typeof chrome.tabs.update === "function")
      await chrome.tabs.update(previousActive, { active: true }).catch(() => {});
    throw error;
  }
}

async function readWatchedPair(dialogTabId: number, otherTabId: number, command: FilterWatchCommand, dialogAlive: boolean): Promise<FilterWatchEvent[]>
{
  const dialogEvents = dialogAlive ? (await runWatch(dialogTabId, command)).map(event => ({ ...event, tab: "dialog" as const })) : [];
  const otherEvents = otherTabId !== dialogTabId ? (await runWatch(otherTabId, command)).map(event => ({ ...event, tab: "other" as const })) : [];
  return [...dialogEvents, ...otherEvents];
}

type UserPollResult =
  | { kind: "trusted_click"; click: UserClickInfo }
  | { kind: "sync_seen"; untrustedClick: UserClickInfo | null }
  | { kind: "dialog_closed_without_click"; untrustedClick: UserClickInfo | null }
  | { kind: "tab_closed" }
  | { kind: "navigated" }
  | { kind: "timeout" };

async function pollUserConfirm(tabId: number, otherTabId: number, waitEnd: number, pollMs: number, reappearGraceMs: number): Promise<UserPollResult>
{
  const tabClosedOrNavigated = async (): Promise<"tab_closed" | "navigated" | null> =>
  {
    const info = await chrome.tabs.get(tabId).catch(() => null);
    if (!info)
      return "tab_closed";
    // Step 2 of Gmail's filter dialog runs over #search/<query> (and returns to #settings/filters after save), so any
    // mail.google.com/mail/ URL is still the same Gmail app tab.
    return info.url && !info.url.startsWith("https://mail.google.com/mail/") ? "navigated" : null;
  };
  let firstPoll = true;
  let dialogClosedSince = 0;
  let lastUntrusted: UserClickInfo | null = null;
  while (Date.now() < waitEnd)
  {
    const tabState = await tabClosedOrNavigated();
    if (tabState)
      return { kind: tabState };
    const action = firstPoll ? "ensure" : "read";
    firstPoll = false;
    const step = await runDialogStep(tabId, { step: "userClickWatch", action }).catch(() => null);
    if (step?.kind === "waitState")
    {
      if (step.untrustedClick)
        lastUntrusted = step.untrustedClick;
      if (step.trustedClick)
        return { kind: "trusted_click", click: step.trustedClick };
      if (step.actionsDialogOpen || step.criteriaDialogOpen)
        dialogClosedSince = 0;
      else
      {
        // Dialog disappearance alone is not a confirmation: Gmail can hide or re-render the dialog during background
        // anti-abuse checks. Only a real sync/save request ends the wait without a trusted click; otherwise keep
        // waiting through the reappear grace window so a re-rendered dialog is found automatically.
        const seen = await readWatchedPair(tabId, otherTabId, "read", true);
        if (seen.some(event => (event.kind === "sync" || event.kind === "save") && event.status > 0))
          return { kind: "sync_seen", untrustedClick: lastUntrusted };
        if (!dialogClosedSince)
          dialogClosedSince = Date.now();
        else if (Date.now() - dialogClosedSince >= reappearGraceMs)
          return { kind: "dialog_closed_without_click", untrustedClick: lastUntrusted };
      }
    }
    else
    {
      const after = await tabClosedOrNavigated();
      if (after)
        return { kind: after };
    }
    await sleep(Math.min(pollMs, Math.max(10, waitEnd - Date.now())));
  }
  return dialogClosedSince ? { kind: "dialog_closed_without_click", untrustedClick: lastUntrusted } : { kind: "timeout" };
}

const userObserveMaxMs = 25_000;
const userObserveAfterAbuseMs = 15_000;
const userObserveMinMs = 3_000;
const userReadBackWindowMs = 60_000;
const userReadBackFirstRetryMs = 3_000;
const userReadBackRetryMs = 10_000;
const userReadBackAfterLateSyncMs = 30_000;
const userWatchPollMs = 500;

type WatchReader = (command: FilterWatchCommand) => Promise<FilterWatchEvent[]>;

function createWatchReader(dialogTabId: number, otherTabId: number, dialogAlive: boolean): WatchReader
{
  let lastDialog: FilterWatchEvent[] = [];
  let lastOther: FilterWatchEvent[] = [];
  return async command =>
  {
    const dialogEvents = dialogAlive ? (await runWatch(dialogTabId, command)).map(event => ({ ...event, tab: "dialog" as const })) : [];
    const otherEvents = otherTabId !== dialogTabId ? (await runWatch(otherTabId, command)).map(event => ({ ...event, tab: "other" as const })) : [];
    if (dialogEvents.length >= lastDialog.length)
      lastDialog = dialogEvents;
    if (otherEvents.length >= lastOther.length)
      lastOther = otherEvents;
    return [...lastDialog, ...lastOther];
  };
}

function eventsSinceClick(events: FilterWatchEvent[], clickElapsedMs: number | null): FilterWatchEvent[]
{
  if (clickElapsedMs === null)
    return events;
  return events.filter(event => event.elapsedMs === undefined || event.elapsedMs >= clickElapsedMs - 500);
}

const hasSyncEvent = (events: FilterWatchEvent[]) => events.some(event => (event.kind === "save" || event.kind === "sync") && event.status > 0);

function evaluateUserWatch(events: FilterWatchEvent[], clickElapsedMs: number | null, applyToExisting: boolean):
  { saveStatus: number | null; applied: { ok: boolean; error?: string } | null; watchError: string | null }
{
  const relevantEvents = clickElapsedMs === null ? events : eventsSinceClick(events, clickElapsedMs);
  const statusEvents = relevantEvents.length ? relevantEvents : events;
  try
  {
    const { saveStatus, applied } = checkWatchEvents(statusEvents, applyToExisting);
    return { saveStatus, applied, watchError: null };
  }
  catch (error)
  {
    return { saveStatus: null, applied: null, watchError: error instanceof Error ? error.message : String(error) };
  }
}

async function observeUserSaveEvents(readWatch: WatchReader, clickElapsedMs: number | null, callDeadline?: number): Promise<FilterWatchEvent[]>
{
  let events: FilterWatchEvent[] = [];
  const observeStart = Date.now();
  const rawEnd = observeStart + userObserveMaxMs;
  const observeEnd = callDeadline === undefined ? rawEnd : Math.max(observeStart + userObserveMinMs, Math.min(callDeadline, rawEnd));
  let firstAbuseAt = 0;
  while (Date.now() < observeEnd)
  {
    await sleep(Math.min(250, Math.max(10, observeEnd - Date.now())));
    events = await readWatch("read");
    const recent = eventsSinceClick(events, clickElapsedMs);
    if (hasSyncEvent(recent))
    {
      await sleep(300);
      events = await readWatch("read");
      break;
    }
    if (recent.some(event => event.kind === "abuse" && event.status > 0 && event.status !== 200))
      break;
    if (!firstAbuseAt && recent.some(event => event.kind === "abuse" && event.status === 200))
      firstAbuseAt = Date.now();
    // Gmail's BigTop sync can queue the filter save after st/s (abuse:200); watch here first, then keep watching during read-back retries.
    if (firstAbuseAt && Date.now() - firstAbuseAt >= userObserveAfterAbuseMs)
      break;
    if (!recent.some(event => event.kind !== "waa") && Date.now() - observeStart >= 4_000)
      break;
  }
  return events;
}

type UserReadBackResult = { stored: RawFilter | undefined; events: FilterWatchEvent[]; watchError: string | null; diagnostics: ReadBackDiagnostics };

// Verifies the saved filter through the source tab or a fresh background tab, leaving the prepared dialog tab untouched
// while Gmail finishes saving or flushing its sync queue. When retrying after a user click, gets its own window after the
// click (independent of timeoutSeconds) and keeps polling the read-only resource watch so a late /sync/u/<n>/i/s triggers
// an immediate read-back.
async function readBackUserSaved(pending: PendingUserFilter, dialogAlive: boolean, retry: boolean, callDeadline: number | undefined,
  readWatch: WatchReader, initialEvents: FilterWatchEvent[], clickElapsedMs: number | null): Promise<UserReadBackResult>
{
  const { tab, tabId, mode, filterId, expectedCriteria, expectedQuery, expectedActions, previous, applyToExisting } = pending;
  const beforeIds = new Set(pending.beforeIds);
  const capEnd = (target: number) => callDeadline === undefined ? target : Math.min(callDeadline, target);
  let events = initialEvents;
  let hasSync = hasSyncEvent(eventsSinceClick(events, clickElapsedMs));
  let retryEnd = retry ? capEnd(Date.now() + userReadBackWindowMs) : Date.now();
  let ranFresh = false;
  let attempts = 0;
  let lastFetchedAt: string | null = null;
  let lastFilters: RawFilter[] | null = null;

  const recordRead = (filters: RawFilter[]) =>
  {
    lastFetchedAt = new Date().toISOString();
    lastFilters = filters;
  };
  const buildDiagnostics = (): ReadBackDiagnostics => ({
    attempts,
    retries: Math.max(0, attempts - 1),
    lastFetchedAt,
    lastFilterCount: lastFilters ? lastFilters.length : null,
    closestCandidate: lastFilters ? findClosestCandidate(lastFilters, mode, filterId, expectedQuery, expectedCriteria ?? previous?.criteria, beforeIds) : null,
  });

  const tryRead = async (includeFresh: boolean, allowDialogFallback: boolean): Promise<RawFilter | undefined> =>
  {
    attempts++;
    const attemptDeadline = Math.max(Date.now() + 2_000, capEnd(Date.now() + 20_000));
    let stored: RawFilter | undefined;
    let sourceRead = false;
    if (tab.tabId !== tabId)
    {
      const source = await readFiltersReady(tab.tabId, tab.user, attemptDeadline).catch(() => null);
      if (source)
      {
        sourceRead = true;
        recordRead(source.filters);
        stored = findSavedFilter(source.filters, mode, filterId, expectedQuery, expectedActions, beforeIds, previous);
      }
    }
    if (!stored && (includeFresh || !sourceRead))
    {
      ranFresh = true;
      const fresh = await readFreshFilters(tab, attemptDeadline).catch(() => null);
      if (fresh)
      {
        recordRead(fresh.filters);
        stored = findSavedFilter(fresh.filters, mode, filterId, expectedQuery, expectedActions, beforeIds, previous);
      }
    }
    if (!stored && dialogAlive && allowDialogFallback && tab.tabId === tabId)
    {
      const current = await readFiltersReady(tabId, tab.user, attemptDeadline).catch(() => null);
      if (current)
      {
        recordRead(current.filters);
        stored = findSavedFilter(current.filters, mode, filterId, expectedQuery, expectedActions, beforeIds, previous);
      }
    }
    return stored;
  };

  for (let attempt = 1; ; attempt++)
  {
    if (retry)
    {
      events = await readWatch("read");
      const checked = evaluateUserWatch(events, clickElapsedMs, applyToExisting);
      if (checked.watchError)
        return { stored: undefined, events, watchError: checked.watchError, diagnostics: buildDiagnostics() };
      if (!hasSync && hasSyncEvent(eventsSinceClick(events, clickElapsedMs)))
      {
        hasSync = true;
        retryEnd = capEnd(Math.max(retryEnd, Date.now() + userReadBackAfterLateSyncMs));
      }
    }
    const isLast = !retry || Date.now() + 1_000 >= retryEnd;
    const stored = await tryRead(attempt >= 2 || isLast, isLast);
    if (stored)
      return { stored, events, watchError: null, diagnostics: buildDiagnostics() };
    if (retry && !hasSync)
    {
      events = await readWatch("read");
      const checked = evaluateUserWatch(events, clickElapsedMs, applyToExisting);
      if (checked.watchError)
        return { stored: undefined, events, watchError: checked.watchError, diagnostics: buildDiagnostics() };
      if (hasSyncEvent(eventsSinceClick(events, clickElapsedMs)))
      {
        hasSync = true;
        retryEnd = capEnd(Math.max(retryEnd, Date.now() + userReadBackAfterLateSyncMs));
      }
    }
    if (!retry || Date.now() + 1_000 >= retryEnd)
    {
      if (!ranFresh)
      {
        const finalFresh = await tryRead(true, true);
        if (finalFresh)
          return { stored: finalFresh, events, watchError: null, diagnostics: buildDiagnostics() };
      }
      return { stored: undefined, events, watchError: null, diagnostics: buildDiagnostics() };
    }
    const intervalMs = attempt === 1 ? userReadBackFirstRetryMs : userReadBackRetryMs;
    const sleepEnd = Math.min(retryEnd, Date.now() + intervalMs);
    while (Date.now() < sleepEnd)
    {
      await sleep(Math.min(userWatchPollMs, Math.max(10, sleepEnd - Date.now())));
      events = await readWatch("read");
      const checked = evaluateUserWatch(events, clickElapsedMs, applyToExisting);
      if (checked.watchError)
        return { stored: undefined, events, watchError: checked.watchError, diagnostics: buildDiagnostics() };
      if (!hasSync && hasSyncEvent(eventsSinceClick(events, clickElapsedMs)))
      {
        hasSync = true;
        retryEnd = capEnd(Math.max(retryEnd, Date.now() + userReadBackAfterLateSyncMs));
        await sleep(300);
        events = await readWatch("read");
        break;
      }
    }
  }
}

async function collectInitialUserEvents(polled: Exclude<UserPollResult, { kind: "timeout" }>, tabId: number, readWatch: WatchReader,
  callDeadline: number | undefined, onStep?: (step: string) => void): Promise<FilterWatchEvent[]>
{
  if (polled.kind === "trusted_click")
  {
    onStep?.(`observe Gmail's save request in tab ${tabId}`);
    return await observeUserSaveEvents(readWatch, polled.click.elapsedMs, callDeadline);
  }
  else if (polled.kind === "sync_seen")
  {
    await sleep(300);
    return await readWatch("read");
  }
  else if (polled.kind === "dialog_closed_without_click" || polled.kind === "tab_closed" || polled.kind === "navigated")
    return await readWatch("read");
  else throw new Error("Unknown user poll result.");
}

function buildUnsavedUserOutcome(polled: Exclude<UserPollResult, { kind: "timeout" }>, tabId: number, buttonText: string,
  events: FilterWatchEvent[], watchError: string | null, diagnostics: ReadBackDiagnostics | null): Exclude<UserConfirmOutcome, { kind: "saved" | "timeout" }>
{
  if (polled.kind === "tab_closed" || polled.kind === "navigated")
    return { kind: "user_cancelled", tabId, buttonText, closeReason: polled.kind, events };
  if (polled.kind === "dialog_closed_without_click" || polled.kind === "sync_seen")
  {
    const gmailActivity = events.some(event => event.kind === "waa" || event.kind === "reauth" || event.kind === "abuse" || event.kind === "sync" || event.kind === "save");
    return { kind: "dialog_closed_without_click", tabId, buttonText, events, untrustedClick: polled.untrustedClick, gmailActivity };
  }
  if (polled.kind === "trusted_click")
  {
    const seen = formatWatchEvents(events).join(", ") || "none";
    const diagText = diagnostics ? ` (${formatReadBackDiagnostics(diagnostics)})` : "";
    const reason = watchError
      ? `${watchError} after user clicked "${buttonText}" (${polled.click.type}, isTrusted=${String(polled.click.isTrusted)}) in tab ${tabId}`
      : `User clicked "${buttonText}" (${polled.click.type}, isTrusted=${String(polled.click.isTrusted)}) in tab ${tabId} (requests: ${seen}), but a fresh filter list does not show the saved filter${diagText}`;
    return { kind: "gmail_not_saved", tabId, buttonText, events, userClick: polled.click, reason };
  }
  throw new Error("Unknown user poll result.");
}

// Waits for a real trusted user click on the prepared save button (or tab close/navigation/timeout), collects read-only
// resource timing, verifies the saved filter with a fresh server read in its own post-click window, and closes the
// temporary tab only after saving.
export async function waitForUserFilterSave(pending: PendingUserFilter, waitMs: number, onStep?: (step: string) => void, callDeadline?: number): Promise<UserConfirmOutcome>
{
  const { tab, tabId, reuse, previousActive, applyToExisting, buttonText } = pending;
  const pollMs = Math.min(400, Math.max(25, Math.floor(waitMs / 20)));
  const reappearGraceMs = Math.min(3_000, Math.max(150, Math.floor(waitMs / 4)));
  const waitEnd = Date.now() + waitMs;
  onStep?.(`wait for the user to click "${buttonText}" in tab ${tabId}`);
  const polled = await pollUserConfirm(tabId, tab.tabId, waitEnd, pollMs, reappearGraceMs);
  if (polled.kind === "timeout")
    return { kind: "timeout", tabId, buttonText, waitedSeconds: Math.max(1, Math.round(waitMs / 1000)) };

  await pendingFilterStore.remove(pending.pendingId);
  const dialogAlive = polled.kind !== "tab_closed" && polled.kind !== "navigated";
  const userClick = polled.kind === "trusted_click" ? polled.click : null;
  if (dialogAlive)
    await runDialogStep(tabId, { step: "userClickWatch", action: "stop" }).catch(() => null);

  const readWatch = createWatchReader(tabId, tab.tabId, dialogAlive);
  const shouldRetry = polled.kind === "trusted_click" || polled.kind === "sync_seen";
  let events: FilterWatchEvent[];
  let saveStatus: number | null = null;
  let applied: { ok: boolean; error?: string } | null = null;
  let watchError: string | null = null;
  let stored: RawFilter | undefined;
  let diagnostics: ReadBackDiagnostics | null = null;
  try
  {
    const initialEvents = await collectInitialUserEvents(polled, tabId, readWatch, callDeadline, onStep);
    if (shouldRetry)
      ({ saveStatus, applied, watchError } = evaluateUserWatch(initialEvents, userClick?.elapsedMs ?? null, applyToExisting));

    if (!watchError)
    {
      onStep?.(`read the saved filter back freshly for ${tab.account}`);
      const readResult = await readBackUserSaved(pending, dialogAlive, shouldRetry, callDeadline, readWatch, initialEvents, userClick?.elapsedMs ?? null);
      stored = readResult.stored;
      watchError = readResult.watchError;
      diagnostics = readResult.diagnostics;
    }
  }
  finally
  {
    events = await readWatch("stop");
  }

  if (shouldRetry)
  {
    const finalWatch = evaluateUserWatch(events, userClick?.elapsedMs ?? null, applyToExisting);
    if (!finalWatch.watchError)
      ({ saveStatus, applied } = finalWatch);
    else if (!stored && !watchError)
      watchError = finalWatch.watchError;
  }

  // Close the prepared tab only after the filter is verified saved; otherwise keep it open so the user can still act.
  if (stored)
  {
    if (!reuse && dialogAlive)
    {
      await closeAgentTab(tabId);
      if (previousActive !== null && typeof chrome.tabs.update === "function")
        await chrome.tabs.update(previousActive, { active: true }).catch(() => {});
    }
    return { kind: "saved", filter: stored.filter, saveStatus, applied, events, userClick, tabId, buttonText };
  }
  return buildUnsavedUserOutcome(polled, tabId, buttonText, events, watchError, diagnostics);
}

export function userConfirmFailure(pending: PendingUserFilter, outcome: Exclude<UserConfirmOutcome, { kind: "saved" }>): ToolFailure
{
  if (outcome.kind === "timeout")
    return {
      ok: false,
      code: "wait_timeout",
      message: `Timed out after ${outcome.waitedSeconds} s waiting for the user to click "${outcome.buttonText}" in tab ${outcome.tabId}. `
        + `The filled dialog is still open; tell the user to click "${outcome.buttonText}", then call with confirm:"wait" and pendingId:"${pending.pendingId}" (or check appdata.gmail.filters with fresh:true).`,
    };
  if (outcome.kind === "user_cancelled")
    return {
      ok: false,
      code: "extension_error",
      message: `The user did not save the filter (${outcome.closeReason.replace("_", " ")} in tab ${outcome.tabId}); "${outcome.buttonText}" was not clicked and a fresh filter list shows no change.`,
    };
  if (outcome.kind === "dialog_closed_without_click")
  {
    const seen = formatWatchEvents(outcome.events).join(", ") || "none";
    const untrustedNote = outcome.untrustedClick ? `; saw untrusted ${outcome.untrustedClick.type} (isTrusted=false)` : "";
    if (outcome.gmailActivity)
      return {
        ok: false,
        code: "extension_error",
        message: `Gmail closed the filter dialog in tab ${outcome.tabId} before the user saved (no trusted click on "${outcome.buttonText}"${untrustedNote}; requests: ${seen}). `
          + `Tab ${outcome.tabId} was left open; check it or prepare a new dialog with confirm:"prepare".`,
      };
    if (outcome.untrustedClick)
      return {
        ok: false,
        code: "extension_error",
        message: `The filter dialog in tab ${outcome.tabId} closed after an untrusted ${outcome.untrustedClick.type} (isTrusted=false) on "${outcome.buttonText}", not a real user click; `
          + `a fresh filter list shows no change. Tab ${outcome.tabId} was left open.`,
      };
    return {
      ok: false,
      code: "extension_error",
      message: `The filter dialog in tab ${outcome.tabId} closed before the user clicked "${outcome.buttonText}" (no trusted click observed; a fresh filter list shows no change). `
        + `Tab ${outcome.tabId} was left open.`,
    };
  }
  if (outcome.kind === "gmail_not_saved")
  {
    const abuseOk = outcome.events.some(event => event.kind === "abuse" && event.status === 200);
    const keepNote = abuseOk
      ? `Tab ${outcome.tabId} was left open (do not close it immediately: Gmail may still flush a queued save); check appdata.gmail.filters with fresh:true before closing or retrying.`
      : `Tab ${outcome.tabId} was left open; check appdata.gmail.filters with fresh:true before retrying.`;
    return {
      ok: false,
      code: "extension_error",
      message: `${outcome.reason}. ${keepNote}`,
    };
  }
  throw new Error("Unknown user-confirm outcome.");
}

export function boundedUserWaitMs(requestedSeconds: number, contextTimeoutMs: number | undefined, overheadMs: number): number
{
  const requestedMs = requestedSeconds * 1000;
  if (contextTimeoutMs === undefined)
    return requestedMs;
  return Math.max(5_000, Math.min(requestedMs, contextTimeoutMs - overheadMs));
}
