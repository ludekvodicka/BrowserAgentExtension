import type { ToolFailure } from "../../browserTool.ts";
import { accountRule, booleanRule, invalidArgs, tabIdRule } from "./gmailArgs.ts";
import type { ArgRule } from "./gmailArgs.ts";
import type { LabelDefinition } from "./gmailSync.ts";
import { changeStatuses, closeMatches, findUserLabel, labelDefinitions, markReadIds, parseReply, stateBody, systemLabels } from "./gmailSync.ts";
import { GmailStepError } from "./gmailTabs.ts";
import type { SyncCall, SyncReply } from "./gmailSyncPage.ts";

// Gmail's filters as its own client reads and writes them through the sync requests (observed 2026-12-04,
// docs/architecture/gmail-tools.md, "Filters"). A filter is [id, query, criteria, markRead, star, label id, skipInbox, delete,
// forward address, spam (2: never), ?, importance (1: always, 2: never), category set, category id, ?, ?, sort key]; its criteria
// are [from, to, subject, hasWords, doesNotHave, hasAttachment, ?, excludeChats, [size, operator (0 larger, 1 smaller), unit
// (0 MB, 1 KB, 2 bytes)]].

export type FilterCriteria = { from?: string; to?: string; subject?: string; hasWords?: string; doesNotHave?: string; hasAttachment?: boolean; excludeChats?: boolean;
  larger?: string; smaller?: string };
export type FilterActions = { label?: string; skipInbox?: boolean; markRead?: boolean; star?: boolean; neverSpam?: boolean; alwaysImportant?: boolean;
  neverImportant?: boolean; category?: string; forward?: string; delete?: boolean };
const filterActionFields: readonly (keyof FilterActions)[] = ["label", "skipInbox", "markRead", "star", "neverSpam", "alwaysImportant",
  "neverImportant", "category", "forward", "delete"];
// Structural comparison independent of key insertion order (chrome.storage.session sorts dictionary keys alphabetically).
export function sameActions(a: FilterActions, b: FilterActions): boolean
{
  return filterActionFields.every(key => (a[key] || undefined) === (b[key] || undefined));
}
export type Filter = { id: string; query: string; criteria: FilterCriteria; actions: FilterActions; labelId?: string; labelMissing?: boolean;
  archivesWithoutLabel?: boolean; unknown?: [number, unknown][] };
export type RawFilter = { filter: Filter; sortKey: string };
// The actions createFilter writes, with the label already resolved to its Gmail id.
export type NewActions = { labelId: string | null; skipInbox: boolean; markRead: boolean; star: boolean; neverSpam: boolean; neverImportant: boolean };
export type CriteriaEntry = [string, string, string, string, string, 0 | 1, "", 0 | 1, [number | null, number, number]];

const idPattern = /^(\d{1,20}|z\d{1,20}\*\d{1,20})$/;
export const filterIdPattern = idPattern;
const sizeUnits = ["M", "K", ""];
const sizePattern = /^(\d{1,9})([MK]?)$/;
const categories = systemLabels.filter(label => label.name.startsWith("CATEGORY_"));

// The flag positions with the values the tools understand; any other value there is reported, not hidden.
const knownValues: Record<number, unknown[]> = { 3: [1], 4: [1], 6: [1], 7: [1], 9: [2], 10: [], 11: [1, 2], 12: [1], 14: [], 15: [] };

const isArray = (value: unknown): value is unknown[] => Array.isArray(value);
const text = (value: unknown) => typeof value === "string" && value ? value : undefined;

export const sizeValid = (value: string) => sizePattern.test(value);

export function sizeParts(value: string): { amount: string; unitIndex: 0 | 1 | 2 } | null
{
  const match = sizePattern.exec(value);
  if (!match)
    return null;
  return { amount: match[1], unitIndex: sizeUnits.indexOf(match[2]) as 0 | 1 | 2 };
}

export const criteriaKeys = ["from", "to", "subject", "hasWords", "doesNotHave", "hasAttachment", "excludeChats", "larger", "smaller"] as const;
export const actionKeys = ["label", "skipInbox", "markRead", "star", "neverSpam", "neverImportant"] as const;
export type ConfirmMode = "auto" | "user" | "prepare" | "wait";
const confirmModes: readonly ConfirmMode[] = ["auto", "user", "prepare", "wait"];
const pendingIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const defaultUserConfirmSeconds = 300;
export const filterTextRule = (expected: string, nullable = false): ArgRule => ({ type: "string", expected, nullable,
  valid: value => typeof value === "string" && !!value.trim() && value.length <= 1000 });
export const filterSizeRule = (expected: string, nullable = false): ArgRule => ({ type: "string", expected, nullable,
  valid: value => typeof value === "string" && sizeValid(value) });
export const filterRules = (nullable = false): Record<string, ArgRule> => ({
  account: accountRule,
  tabId: tabIdRule,
  from: filterTextRule("senders as in Gmail's filter dialog, such as \"netflix.com\" or \"a@example.com OR b@example.com\"", nullable),
  to: filterTextRule("recipients as in Gmail's filter dialog", nullable),
  subject: filterTextRule("words of the subject", nullable),
  hasWords: filterTextRule("Gmail search words the message must contain", nullable),
  doesNotHave: filterTextRule("words the message must not contain", nullable),
  hasAttachment: booleanRule("true to match only messages with an attachment"),
  excludeChats: booleanRule("true to leave chats out"),
  larger: filterSizeRule("a size such as \"5M\", \"200K\" or \"5000\" (bytes)", nullable),
  smaller: filterSizeRule("a size such as \"5M\", \"200K\" or \"5000\" (bytes)", nullable),
  label: filterTextRule("an existing user label by its full name as appdata.gmail.labels lists it, such as \"[4-Soukrome]/Notifications\"", nullable),
  skipInbox: booleanRule("true to archive the matching mail (Skip the Inbox)"),
  markRead: booleanRule("true to mark the matching mail as read"),
  star: booleanRule("true to star the matching mail"),
  neverSpam: booleanRule("true for Never send it to Spam"),
  neverImportant: booleanRule("true for Never mark it as important"),
  applyToExisting: booleanRule("true to apply the actions to the conversations that match now, as Gmail's \"Also apply filter to matching conversations\""),
  confirm: { type: "string", expected: "\"auto\" (default), \"user\" (fill in a fresh visible tab and wait for a trusted user click on Save), \"prepare\" (open a fresh visible tab, fill via trusted input without touching Gmail's main world and return pendingId + buttonText), or \"wait\" (wait on pendingId for a trusted user click and verify without disturbing the prepared tab; leaves the tab open if not saved)",
    valid: value => typeof value === "string" && confirmModes.includes(value as ConfirmMode) },
  timeoutSeconds: { type: "number", expected: "whole seconds from 5 to 600 to wait for the user's save click (default 300; only with confirm:\"user\" or \"wait\")",
    valid: value => typeof value === "number" && Number.isSafeInteger(value) && value >= 5 && value <= 600 },
  pendingId: { type: "string", expected: "the pendingId UUID returned by confirm:\"prepare\" (only with confirm:\"wait\")",
    valid: value => typeof value === "string" && pendingIdPattern.test(value) },
});

export function validateConfirmArgs(fields: Record<string, unknown>, usage: string): { confirm: ConfirmMode; timeoutSeconds: number; pendingId?: string } | ToolFailure
{
  const confirm = (fields.confirm as ConfirmMode | undefined) ?? "auto";
  const timeoutSeconds = (fields.timeoutSeconds as number | undefined) ?? defaultUserConfirmSeconds;
  const pendingId = fields.pendingId as string | undefined;
  if (fields.timeoutSeconds !== undefined && confirm !== "user" && confirm !== "wait")
    return invalidArgs("\"timeoutSeconds\" applies only with confirm:\"user\" or confirm:\"wait\"", usage);
  if (confirm === "wait")
  {
    if (!pendingId)
      return invalidArgs("\"pendingId\" is required with confirm:\"wait\"", usage);
    const extra = Object.keys(fields).find(key => key !== "confirm" && key !== "pendingId" && key !== "timeoutSeconds" && fields[key] !== undefined);
    if (extra)
      return invalidArgs(`"${extra}" cannot be combined with confirm:"wait"; pass only confirm:"wait", pendingId and optional timeoutSeconds`, usage);
    return { confirm, timeoutSeconds, pendingId };
  }
  if (pendingId !== undefined)
    return invalidArgs("\"pendingId\" applies only with confirm:\"wait\"", usage);
  return { confirm, timeoutSeconds };
}

// Actions that delete mail or let it leave the mailbox: the user deletes by hand, and nothing may leave the mailbox.
export const refusedFilterKeys: Record<string, string> = {
  category: "sets a category is accepted by Gmail only from its own filter dialog, so it",
  delete: "deletes mail", trash: "deletes mail", forward: "sends mail out of the mailbox", forwardTo: "sends mail out of the mailbox",
  cannedResponse: "sends mail out of the mailbox", sendTemplate: "sends mail out of the mailbox", template: "sends mail out of the mailbox",
};

export function refusedFilterKey(args: unknown, usage: string, verb = "created"): ToolFailure | null
{
  const refused = typeof args === "object" && args !== null ? Object.keys(args).find(key => Object.hasOwn(refusedFilterKeys, key)) : undefined;
  return refused ? invalidArgs(`"${refused}" is refused: a filter that ${refusedFilterKeys[refused]} is ${verb} only by the user in Gmail`, usage) : null;
}

// An existing user label for the name; a system label or an unknown name refuses, the latter with close matches.
export function resolveFilterLabel(name: string, definitions: LabelDefinition[], usage: string): LabelDefinition | ToolFailure
{
  const label = findUserLabel(name, definitions);
  if (label)
    return label;
  if (systemLabels.some(system => system.name === name.toUpperCase()))
    return invalidArgs(`"${name}" is a system label; use skipInbox, markRead or star for it`, usage);
  const close = closeMatches(name, definitions);
  return invalidArgs(`The account has no label "${name.slice(0, 225)}"${close.length ? `; close matches: ${close.map(match => `"${match}"`).join(", ")}` : ""}. `
    + "The tool does not create labels; take the exact name from appdata.gmail.labels", usage);
}

// Remembers accounts where Gmail answered HTTP 403 (error 7) to a direct filter create in this browser session, so later creates go
// straight to Gmail's own filter dialog instead of sending another refused request.
const dialogKey = (account: string) => `gmailFilterDialog:${account.toLowerCase()}`;
export const filterDialogMemory = {
  async required(account: string): Promise<boolean>
  {
    const stored: Record<string, unknown> = await chrome.storage.session.get(dialogKey(account)).catch(() => ({}));
    return stored[dialogKey(account)] === true;
  },
  async remember(account: string): Promise<void>
  {
    await chrome.storage.session.set({ [dialogKey(account)]: true }).catch(() => undefined);
  },
};

function criteriaOf(entry: unknown[]): FilterCriteria
{
  const criteria: FilterCriteria = { from: text(entry[0]), to: text(entry[1]), subject: text(entry[2]), hasWords: text(entry[3]), doesNotHave: text(entry[4]) };
  if (entry[5] === 1)
    criteria.hasAttachment = true;
  if (entry[7] === 1)
    criteria.excludeChats = true;
  const size = isArray(entry[8]) ? entry[8] : [];
  const unit = typeof size[2] === "number" ? sizeUnits[size[2]] : undefined;
  if (typeof size[0] === "number" && unit !== undefined && (size[1] === 0 || size[1] === 1))
    criteria[size[1] === 0 ? "larger" : "smaller"] = `${size[0]}${unit}`;
  return Object.fromEntries(Object.entries(criteria).filter(([, value]) => value !== undefined)) as FilterCriteria;
}

// One filter as the tools show it: set criteria and actions only, the label by its full name. A label id that no label of the
// account carries stays visible as labelId with labelMissing. Positions the tools do not understand are listed in unknown.
export function parseFilter(entry: unknown[], definitions: LabelDefinition[]): RawFilter
{
  const actions: FilterActions = {};
  const labelId = text(entry[5]);
  const label = labelId === undefined ? undefined : definitions.find(definition => definition.id === labelId);
  if (label)
    actions.label = label.name;
  if (entry[6] === 1)
    actions.skipInbox = true;
  if (entry[3] === 1)
    actions.markRead = true;
  if (entry[4] === 1)
    actions.star = true;
  if (entry[9] === 2)
    actions.neverSpam = true;
  if (entry[11] === 1)
    actions.alwaysImportant = true;
  else if (entry[11] === 2)
    actions.neverImportant = true;
  const categoryId = text(entry[13]);
  if (categoryId)
    actions.category = categories.find(category => category.id === categoryId)?.name ?? categoryId;
  const forward = text(entry[8]);
  if (forward)
    actions.forward = forward;
  if (entry[7] === 1)
    actions.delete = true;
  const unknown = Object.entries(knownValues).filter(([index, values]) => entry[+index] !== null && entry[+index] !== undefined && entry[+index] !== 0
    && !values.includes(entry[+index])).map(([index]): [number, unknown] => [+index, entry[+index]]);
  const filter: Filter = { id: entry[0] as string, query: text(entry[1]) ?? "", criteria: criteriaOf(isArray(entry[2]) ? entry[2] : []), actions };
  if (labelId)
    filter.labelId = labelId;
  if (labelId && !label)
    filter.labelMissing = true;
  if (actions.skipInbox && !actions.label && !actions.delete && !actions.forward)
    filter.archivesWithoutLabel = true;
  if (unknown.length)
    filter.unknown = unknown;
  return { filter, sortKey: typeof entry[16] === "string" ? entry[16] : "" };
}

// The filters of a state ("s") reply that was requested with the filter feature, in Gmail's order.
export function filterEntries(reply: unknown): unknown[][]
{
  const found: unknown[][] = [];
  const walk = (node: unknown) =>
  {
    if (!isArray(node))
      return;
    if (typeof node[0] === "string" && idPattern.test(node[0]) && typeof node[1] === "string" && isArray(node[2]) && node.length >= 14)
      found.push(node);
    else
      node.forEach(walk);
  };
  walk(reply);
  return found;
}

export const parseFilters = (reply: unknown, definitions: LabelDefinition[]) => filterEntries(reply).map(entry => parseFilter(entry, definitions));

// The server history id in a state ("s") reply: position [3][0], or the filter block's history row [1][5][0][1].
export function stateHistoryId(reply: unknown): number | null
{
  const top = isArray(reply) && isArray(reply[3]) && typeof reply[3][0] === "number" ? reply[3][0] : null;
  if (top !== null)
    return top;
  const block = isArray(reply) && isArray(reply[1]) && isArray(reply[1][5]) && isArray(reply[1][5][0]) ? reply[1][5][0] : null;
  return block && typeof block[1] === "number" ? block[1] : null;
}

// The account's label definitions, filters and server history id from one state request with the filter feature.
export async function readFilters(sync: (calls: SyncCall[]) => Promise<SyncReply[]>): Promise<{ definitions: LabelDefinition[]; filters: RawFilter[]; historyId: number | null }>
{
  const [state] = await sync([{ endpoint: "s", body: stateBody(), keep: "text", filters: true }]);
  const reply = parseReply(state, "the filter request");
  const definitions = labelDefinitions(reply);
  return { definitions, filters: parseFilters(reply, definitions), historyId: stateHistoryId(reply) };
}

export function criteriaEntry(criteria: FilterCriteria): CriteriaEntry
{
  const sizeText = criteria.larger ?? criteria.smaller;
  const size = sizeText === undefined ? null : sizePattern.exec(sizeText);
  return [criteria.from ?? "", criteria.to ?? "", criteria.subject ?? "", criteria.hasWords ?? "", criteria.doesNotHave ?? "", criteria.hasAttachment ? 1 : 0, "",
    criteria.excludeChats ? 1 : 0, size ? [Number(size[1]), criteria.larger === undefined ? 1 : 0, sizeUnits.indexOf(size[2])] : [null, 0, 0]];
}

export const filterEntry = (id: string, query: string, criteria: CriteriaEntry, actions: NewActions, sortKey: string) => [id, query, criteria,
  actions.markRead ? 1 : 0, actions.star ? 1 : 0, actions.labelId, actions.skipInbox ? 1 : 0, 0, null, actions.neverSpam ? 2 : 0, null,
  actions.neverImportant ? 2 : 0, 0, null, null, 0, sortKey];

// Gmail's client names a new filter "z" + the time in milliseconds (19 digits) + "*" + a random 19-digit number.
export const newFilterId = (now: number, random: () => number) => `z${String(now).padStart(19, "0")}*${String(Math.floor(random() * 9e18)).padStart(19, "0")}`;

// A sort key after every existing one, so the new filter is listed last as Gmail's own client does: the greatest key with its last
// character raised by one, or with a character appended when that is already "~".
export function nextSortKey(keys: string[]): string
{
  const last = keys.reduce((max, key) => key > max ? key : max, "");
  if (!last)
    return "U";
  const code = last.charCodeAt(last.length - 1);
  return code < 0x7e ? last.slice(0, -1) + String.fromCharCode(code + 1) : `${last}U`;
}

const settings = [1, null, null, null, [null, 0], null, 1];
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// HTTP 403 with Gmail's error 7: Gmail wants the anti-abuse check that its own filter dialog sends first (/sync/u/<n>/st/s) and the
// tools cannot produce. Observed for category filters, and since 2026-12-05 for every new filter of an account that Gmail had
// locked after too many requests; reloading the tab or the extension does not change it.
export class AbuseCheckRefusal extends GmailStepError {}

// Sends one filter change. Gmail answers status 13 to some of several changes sent within seconds (observed 2026-12-04: 2 of 5
// creates and 2 of 5 deletions) and accepts the same change a second later. Before a change is sent again, `applied` checks the
// filter list, so a change Gmail did apply is never sent twice.
export async function writeFilter(sync: (calls: SyncCall[]) => Promise<SyncReply[]>, body: string, what: string, applied: () => Promise<boolean>): Promise<number>
{
  for (let attempt = 1; ; attempt++)
  {
    const [reply] = await sync([{ endpoint: "s", body, keep: "text", filters: true }]);
    if (reply.status === 403 && reply.error === 7)
      throw new AbuseCheckRefusal(`Gmail answered HTTP 403 (error 7) to ${what}`);
    const status = changeStatuses(parseReply(reply, what)).get(1);
    if (status === 0)
      return reply.status;
    if (status !== 13 || attempt === 3)
      throw new GmailStepError(`Gmail refused ${what} (${status === undefined ? "no status" : `status ${status}`})`);
    await wait(1_000 * attempt);
    if (await applied())
      return reply.status;
  }
}
export const filterCreateBody = (entry: unknown[]) => JSON.stringify([null, [[[1, null, null, null, null, null, [entry[0], [[entry]]]]]], settings, null, 2]);
export const filterDeleteBody = (id: string) => JSON.stringify([null, [[[1, null, null, null, null, null, [id, [null, []]]]]], settings, null, 2]);

// A list ("bv") request of one conversation for the criteria: Gmail answers with the search query it builds from them (position
// 13, 4) and the number of matching conversations (position 11).
export const criteriaQueryBody = (criteria: CriteriaEntry, now: number) => JSON.stringify([[79, 1, null, "",
  [null, null, null, null, 0, null, null, null, null, null, null, now, 3_600_000, null, null, null, null, null, null, null, null, null, null, 0, 0, 0, 0],
  "itemlist-ViewType(79)-1", 1, 2000, null, 0, null, null, null, 1, null, [0, 0, 1, criteria, null, 0, 1, null, null, 0, null, null, 1, null, 1, null, null, null, null, null, 0],
  null, null, 1, null, null, 0, 1, 0, [], 0, 0, null, null, null, null, null, null], null, [0, 5, null, null, 1, 1, 1]]);

export function builtQuery(reply: unknown): string | null
{
  const block = isArray(reply) && isArray(reply[13]) ? reply[13] : null;
  return block && typeof block[4] === "string" && block[4] ? block[4] : null;
}

// The label changes Gmail's "also apply to matching conversations" makes for the actions.
export function applyChanges(actions: NewActions): { add: string[]; remove: string[] }
{
  const add: string[] = [];
  const remove: string[] = [];
  if (actions.labelId)
    add.push(actions.labelId);
  if (actions.star)
    add.push("^t");
  if (actions.skipInbox)
    remove.push("^i");
  if (actions.markRead)
    remove.push(...markReadIds);
  if (actions.neverImportant)
  {
    add.push("^imn");
    remove.push("^io_im", "^imi", "^iim");
  }
  return { add, remove };
}

// Gmail's server-side command that changes the labels of every conversation the query finds, as its filter dialog sends it.
export const applyBody = (query: string, add: string[], remove: string[], now: number) =>
{
  const name = `ModifyLabelsCommand:browser-agent:${now}`;
  return JSON.stringify([null, [[[1, null, [null, null, 1, name, [[null, null, null, null, 0, null, null, null, null, null, null, now, 3_600_000, 0, null, null, null,
    null, null, null, null, 0, null, 0, 0, 0, 0], [null, null, null, null, [add, remove], null, null, 1, null, null, name]], query, null, 79]]]], settings, null, 2]);
};
