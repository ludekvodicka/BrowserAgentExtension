import { afterEach, expect, it, vi } from "vitest";
import { gmailCreateFilter } from "../src/tools/appdata/gmail/gmailCreateFilter.ts";
import { gmailDeleteFilter } from "../src/tools/appdata/gmail/gmailDeleteFilter.ts";
import { gmailFilters } from "../src/tools/appdata/gmail/gmailFilters.ts";
import { gmailUpdateFilter } from "../src/tools/appdata/gmail/gmailUpdateFilter.ts";
import { gmailFilterDialogPage } from "../src/tools/appdata/gmail/gmailFilterDialogPage.ts";
import type { FilterDialogCommand, FilterDialogStepResult, UserClickInfo } from "../src/tools/appdata/gmail/gmailFilterDialogPage.ts";
import { gmailFilterWatchPage } from "../src/tools/appdata/gmail/gmailFilterWatchPage.ts";
import type { FilterWatchCommand, FilterWatchEvent } from "../src/tools/appdata/gmail/gmailFilterWatchPage.ts";
import { applyChanges, criteriaEntry, newFilterId, nextSortKey, parseFilter, sameActions } from "../src/tools/appdata/gmail/gmailFilterFormat.ts";
import { findClosestCandidate, findSavedFilter, formatReadBackDiagnostics } from "../src/tools/appdata/gmail/gmailFilterDialog.ts";
import { gmailSyncPage } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import type { SyncCall, SyncReply } from "../src/tools/appdata/gmail/gmailSyncPage.ts";
import { filterStateReply, json, syncFake, tabInfo } from "./gmailSyncFake.ts";

afterEach(() => vi.unstubAllGlobals());

const labels: [string, string][] = [["^x_13", "[5-Lide]"], ["^x_159", "[4-Soukrome]/Notifications"], ["^x_22", "[4-Soukrome]"]];
const definitions = labels.map(([id, name]) => ({ id, name }));
// Filters in the positions Gmail's state reply carries them (captured 2026-12-04, addresses replaced).
const archiveOnly = ["1315558298668", "from:(ann)", ["ann", null, null, null, null, 0, null, 0], 0, 0, null, 1, 0, null, 2, null, null, null, null, null, null, "\"\""];
const labelled = ["1320745449323", "from:(bob@example.com)", ["bob@example.com", null, null, null, null, 0, null, 0], 0, 0, "^x_13", 1, 0, null, 2, null, null, null,
  null, null, null, "#;"];
const lostLabel = ["1320745591926", "from:(cid@example.com)", ["cid@example.com", null, null, null, null, 0, null, 0], 0, 0, "^x_15", 1, 0, null, 2, null, null, null,
  null, null, null, "#b"];
const forwardDelete = ["z0000001610052139626*4142868044396561178", "from:(@example.org)", ["@example.org", null, null, null, null, 0, null, 0, [null, 0, 0]], 1, 0, null, 0,
  1, "dan@example.com", null, null, null, null, null, null, null, "%F"];
const everything = ["z0000001796382573551*8610996965320379977", "from:(a@example.com) to:(b@example.com) subject:s words -not has:attachment larger:5M",
  ["a@example.com", "b@example.com", "s", "words", "not", 1, null, 0, [5, 0, 0]], 1, 1, null, 0, 0, null, 2, null, 2, 1, "^smartlabel_notification", null, null, "{t"];

it("shows a filter's criteria and actions with the label by name, and marks a lost label reference and an archive without label", () =>
{
  expect(parseFilter(archiveOnly, definitions)).toEqual({ sortKey: "\"\"", filter: { id: "1315558298668", query: "from:(ann)", criteria: { from: "ann" },
    actions: { skipInbox: true, neverSpam: true }, archivesWithoutLabel: true } });
  expect(parseFilter(labelled, definitions).filter).toEqual({ id: "1320745449323", query: "from:(bob@example.com)", criteria: { from: "bob@example.com" },
    actions: { label: "[5-Lide]", skipInbox: true, neverSpam: true }, labelId: "^x_13" });
  expect(parseFilter(lostLabel, definitions).filter).toMatchObject({ actions: { skipInbox: true, neverSpam: true }, labelId: "^x_15", labelMissing: true,
    archivesWithoutLabel: true });
  expect(parseFilter(forwardDelete, definitions).filter).toEqual({ id: forwardDelete[0], query: "from:(@example.org)", criteria: { from: "@example.org" },
    actions: { markRead: true, forward: "dan@example.com", delete: true } });
  expect(parseFilter(everything, definitions).filter).toEqual({ id: everything[0], query: everything[1], criteria: { from: "a@example.com", to: "b@example.com",
    subject: "s", hasWords: "words", doesNotHave: "not", hasAttachment: true, larger: "5M" }, actions: { markRead: true, star: true, neverSpam: true,
    neverImportant: true, category: "CATEGORY_UPDATES" } });
  const strange = [...archiveOnly];
  strange[10] = "template-1";
  strange[11] = 1;
  expect(parseFilter(strange, definitions).filter).toMatchObject({ actions: { alwaysImportant: true }, unknown: [[10, "template-1"]] });
});

it("writes criteria, ids and sort keys as Gmail's client does", () =>
{
  expect(criteriaEntry({ from: "netflix.com" })).toEqual(["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]]);
  expect(criteriaEntry({ subject: "x", hasAttachment: true, excludeChats: true, smaller: "200K" })).toEqual(["", "", "x", "", "", 1, "", 1, [200, 1, 1]]);
  expect(criteriaEntry({ larger: "5000" })[8]).toEqual([5000, 0, 2]);
  expect(newFilterId(1_796_382_444_520, () => 0.5)).toBe("z0000001796382444520*4500000000000000000");
  expect(nextSortKey(["\"\"", "#;", "{s"])).toBe("{t");
  expect(nextSortKey(["a~"])).toBe("a~U");
  expect(nextSortKey([])).toBe("U");
  expect(applyChanges({ labelId: "^x_1", skipInbox: true, markRead: true, star: true, neverSpam: true, neverImportant: true })).toEqual({
    add: ["^x_1", "^t", "^imn"], remove: ["^i", "^u", "^us", "^io_im", "^imi", "^iim"] });
  expect(applyChanges({ labelId: null, skipInbox: false, markRead: false, star: false, neverSpam: true, neverImportant: false })).toEqual({ add: [], remove: [] });
});

type Created = { id: string; entry: unknown[] };
// A Gmail with `filters`: state calls must ask for the filter feature; a create or delete call changes the list; bv answers with
// the query Gmail builds and a count. `answer` can replace the answer to a create, delete or apply call.
function gmail(filters: unknown[][], answer?: (call: SyncCall) => SyncReply | null)
{
  const created: Created[] = [];
  const fake = syncFake(call =>
  {
    if (call.endpoint === "bv")
      return json([0, null, null, 0, 79, 1, null, null, null, null, null, [2, 4], null, [null, [0, 0], null, null, "from:(netflix.com)"]]);
    const body = JSON.parse(call.body) as unknown[];
    if (body[0] !== null)
    {
      expect(call.filters).toBe(true);
      return json(filterStateReply(labels, filters));
    }
    const replaced = answer?.(call);
    if (replaced)
      return replaced;
    const change = (body as [null, [[[number, null, ...unknown[]]]]])[1][0][0];
    const target = change[6] as [string, unknown[]] | undefined;
    if (target && Array.isArray(target[1]) && target[1][0] === null)
      filters.splice(filters.findIndex(filter => filter[0] === target[0]), 1);
    else if (target)
    {
      const entry = (target[1] as unknown[][][])[0][0];
      created.push({ id: target[0], entry });
      filters.push(entry);
    }
    return json([[[[1, 0, null, 80]]], [13], null, [80]]);
  });
  return { ...fake, created };
}

type DialogStub = {
  onStep?: (command: FilterDialogCommand) => FilterDialogStepResult;
  onSubmit?: () => void;
  watchEvents?: FilterWatchEvent[];
  builtQuery?: string;
};

// Extends `gmail()` with stubs for the filter dialog and network watcher scripts on freshly opened tabs.
function gmailWithDialog(filters: unknown[][], dialog: DialogStub = {}, answer?: (call: SyncCall) => SyncReply | null)
{
  const s = gmail(filters, answer);
  const dialogSteps: FilterDialogCommand[] = [];
  let submitted = false;
  const baseExecute = s.executeScript.getMockImplementation()!;
  s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
  {
    if (injection.func === gmailFilterDialogPage)
    {
      const command = injection.args![0] as FilterDialogCommand;
      dialogSteps.push(command);
      if (command.step === "submit")
      {
        submitted = true;
        dialog.onSubmit?.();
      }
      if (dialog.onStep)
        return Promise.resolve([{ result: dialog.onStep(command) }]);
      if (command.step === "waitReady")
        return Promise.resolve([{ result: { kind: "ready", filterFound: command.filterId === null || filters.some(filter => filter[0] === command.filterId) } satisfies FilterDialogStepResult }]);
      if (command.step === "submit")
        return Promise.resolve([{ result: { kind: "ok", closed: true } satisfies FilterDialogStepResult }]);
      return Promise.resolve([{ result: { kind: "ok" } satisfies FilterDialogStepResult }]);
    }
    if (injection.func === gmailFilterWatchPage)
    {
      const command = injection.args![0] as FilterWatchCommand;
      if (command === "start")
        return Promise.resolve([{ result: [] }]);
      return Promise.resolve([{ result: submitted ? (dialog.watchEvents ?? [{ kind: "save", status: 200, changeStatus: 0 }]) : [] }]);
    }
    if (injection.func === gmailSyncPage && dialog.builtQuery)
    {
      const batch = injection.args![1] as SyncCall[];
      if (batch.length === 1 && batch[0].endpoint === "bv")
      {
        s.calls.push(batch[0]);
        return Promise.resolve([{ result: { kind: "replies", replies: [json([0, null, null, 0, 79, 1, null, null, null, null, null, [2, 4], null, [null, [0, 0], null, null, dialog.builtQuery]])] } }]);
      }
    }
    if (injection.func !== gmailSyncPage)
      return Promise.resolve([{ result: tabInfo }]);
    return baseExecute(injection);
  });
  return { ...s, dialogSteps };
}

it("lists the filters with counts of lost labels and archives without label, fetchedAt and historyId, and supports fresh:true", async () =>
{
  const s = gmail([archiveOnly, labelled, lostLabel]);
  const result = await gmailFilters.run({ account: "a@example.com" }) as { ok: true; value: { count: number; labelMissing: number; archivesWithoutLabel: number; fresh: boolean; fetchedAt: string; historyId: number; filters: { id: string }[] } };
  expect(result.value).toMatchObject({ account: "a@example.com", tabId: 5, fresh: false, historyId: 79, count: 3, labelMissing: 1, archivesWithoutLabel: 2 });
  expect(result.value.fetchedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  expect(result.value.filters.map(filter => filter.id)).toEqual([archiveOnly[0], labelled[0], lostLabel[0]]);
  expect(s.calls).toHaveLength(1);
  expect(s.create).not.toHaveBeenCalled();

  const fresh = await gmailFilters.run({ account: "a@example.com", fresh: true }) as { ok: true; value: { tabId: number; fresh: boolean; count: number } };
  expect(fresh.value).toMatchObject({ account: "a@example.com", tabId: 9, fresh: true, count: 3 });
  expect(s.create).toHaveBeenCalledWith(expect.objectContaining({ active: false, url: "https://mail.google.com/mail/u/0/#settings/filters" }));
  expect(s.remove).toHaveBeenCalledWith(9);
});

it.each([
  [{ account: "a@example.com", from: "x", delete: true }, "\"delete\" is refused: a filter that deletes mail"],
  [{ account: "a@example.com", from: "x", forward: "b@example.com" }, "\"forward\" is refused: a filter that sends mail out of the mailbox"],
  [{ account: "a@example.com", from: "x", cannedResponse: "t" }, "\"cannedResponse\" is refused"],
  [{ from: "x", skipInbox: true }, "\"account\" or \"tabId\" is required"],
  [{ account: "a@example.com", skipInbox: true }, "Name at least one criterion"],
  [{ account: "a@example.com", from: "x", skipInbox: false }, "Name at least one action"],
  [{ account: "a@example.com", from: "x", larger: "5M", smaller: "1M", star: true }, "not both"],
  [{ account: "a@example.com", from: "x", larger: "5 MB", star: true }, "\"larger\" must be a string"],
  [{ account: "a@example.com", from: "x", category: "CATEGORY_UPDATES", star: true }, "\"category\" is refused: a filter that sets a category is accepted by Gmail only from its own filter dialog"],
  [{ account: "a@example.com", from: "x", alwaysImportant: true }, "Unknown key \"alwaysImportant\""],
])("refuses to create %j before touching a tab", async (args, message) =>
{
  const s = gmail([]);
  expect(await gmailCreateFilter.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(s.executeScript).not.toHaveBeenCalled();
});

it("refuses an unknown or system label with close matches and creates nothing", async () =>
{
  const s = gmail([]);
  expect(await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[4-Soukrome]/Notification" })).toMatchObject({ code: "tool_args_invalid",
    message: expect.stringContaining("no label \"[4-Soukrome]/Notification\"; close matches: \"[4-Soukrome]/Notifications\"") as unknown });
  expect(await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "inbox" })).toMatchObject({ code: "tool_args_invalid",
    message: expect.stringContaining("is a system label") as unknown });
  expect(s.created).toEqual([]);
});

it("creates the filter with Gmail's query, the label id and a sort key after the others, and returns it as the list shows it", async () =>
{
  const s = gmail([archiveOnly, labelled]);
  const result = await gmailCreateFilter.run({ account: "a@example.com", from: " netflix.com ", label: "[4-soukrome]/notifications", skipInbox: true });
  expect(s.created).toHaveLength(1);
  const { id, entry } = s.created[0];
  expect(id).toMatch(/^z\d{19}\*\d{19}$/);
  expect(entry).toEqual([id, "from:(netflix.com)", ["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]], 0, 0, "^x_159", 1, 0, null, 0, null, 0, 0, null, null, 0, "#<"]);
  expect((JSON.parse(s.calls[1].body) as unknown[][][][])[0][15][3]).toEqual(["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]]);
  expect(result).toEqual({ ok: true, value: { account: "a@example.com", tabId: 5, created: true, via: "sync", saveStatus: 200, matching: { total: 4, exact: true }, applied: null,
    filter: { id, query: "from:(netflix.com)", criteria: { from: "netflix.com" }, actions: { label: "[4-Soukrome]/Notifications", skipInbox: true }, labelId: "^x_159" } } });
  expect(s.calls.map(call => call.endpoint)).toEqual(["s", "bv", "s", "s"]);
});

it("returns an identical existing filter instead of creating a second one", async () =>
{
  const existing = ["1", "from:(netflix.com)", ["netflix.com", null, null, null, null, 0, null, 0], 0, 0, "^x_159", 1, 0, null, null, null, null, null, null, null, null, "a"];
  const s = gmail([existing]);
  expect(await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[4-Soukrome]/Notifications", skipInbox: true })).toMatchObject({ ok: true,
    value: { created: false, filter: { id: "1" } } });
  expect(s.created).toEqual([]);
});

it("applies the actions to matching conversations with Gmail's label command when asked", async () =>
{
  let applied: unknown = null;
  const s = gmail([], call =>
  {
    if (!call.body.includes("ModifyLabelsCommand"))
      return null;
    applied = (JSON.parse(call.body) as [null, [[[number, null, [null, null, number, string, unknown[], string]]]]])[1][0][0][2];
    return json([[[[1, 0, [], 81]]], [13], null, [81]]);
  });
  const result = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", markRead: true, applyToExisting: true });
  expect(result).toMatchObject({ ok: true, value: { created: true, applied: { ok: true } } });
  expect(applied).toMatchObject([null, null, 1, expect.stringMatching(/^ModifyLabelsCommand:/) as unknown, [expect.any(Array) as unknown,
    [null, null, null, null, [["^x_13"], ["^u", "^us"]], null, null, 1, null, null, expect.any(String) as unknown]], "from:(netflix.com)", null, 79]);
  expect(s.created).toHaveLength(1);
});

it("sends a new filter again after Gmail's status 13", async () =>
{
  vi.useFakeTimers();
  try
  {
    let refusals = 1;
    const s = gmail([], call => call.body.includes("netflix") && refusals-- > 0 ? json([[[[1, 13, null, 80]]], [13], null, [80]]) : null);
    const created = gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", star: true });
    await vi.runAllTimersAsync();
    expect(await created).toMatchObject({ ok: true, value: { created: true } });
    expect(s.calls.map(call => call.endpoint)).toEqual(["s", "bv", "s", "s", "s", "s"]);
    expect(s.created).toHaveLength(1);
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("does not send a deletion again when the list no longer shows the filter after status 13", async () =>
{
  vi.useFakeTimers();
  try
  {
    const filters = [labelled];
    const s = gmail(filters, call =>
    {
      if ((JSON.parse(call.body) as unknown[])[0] !== null)
        return null;
      filters.splice(0, 1);
      return json([[[[1, 13, null, 80]]], [13], null, [80]]);
    });
    const deleted = gmailDeleteFilter.run({ account: "a@example.com", id: labelled[0] as string });
    await vi.runAllTimersAsync();
    expect(await deleted).toMatchObject({ ok: true, value: { deleted: { id: labelled[0] } } });
    expect(s.calls.map(call => call.endpoint)).toEqual(["s", "s", "s", "s"]);
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("names the step when Gmail refuses the new filter", async () =>
{
  gmail([], call => call.body.includes("netflix") ? json([[[[1, 3, null, 80]]], [13], null, [80]]) : null);
  expect(await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", star: true })).toMatchObject({ ok: false, code: "extension_error",
    message: expect.stringContaining("the step \"create the filter through tab 5\" failed (Gmail refused the new filter (status 3))") as unknown });
});

it("falls back to Gmail's filter dialog on HTTP 403 (error 7), remembers it for the session, reports saveStatus and closes its tab", async () =>
{
  const filters: unknown[][] = [];
  const saved = ["z0000001796900000000*1234567890123456789", "from:(netflix.com)", ["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]], 0, 0, "^x_13", 1, 0, null, 0, null, 0, 0, null, null, 0, "U"];
  const s = gmailWithDialog(filters, { onSubmit: () => { filters.push(saved); } }, call => call.body.includes("netflix") ? { status: 403, text: null, messages: null, error: 7 } : null);
  const result = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true });
  expect(result).toEqual({ ok: true, value: { account: "a@example.com", tabId: 9, created: true, via: "dialog", saveStatus: 200, matching: { total: 4, exact: true }, applied: null,
    filter: { id: saved[0], query: "from:(netflix.com)", criteria: { from: "netflix.com" }, actions: { label: "[5-Lide]", skipInbox: true }, labelId: "^x_13" } } });
  expect(s.dialogSteps.map(step => step.step)).toEqual(["waitReady", "open", "fillCriteria", "fillActions", "submit"]);
  expect(s.store.get("gmailFilterDialog:a@example.com")).toBe(true);
  expect(s.remove).toHaveBeenCalledWith(9);

  // Second create in the same session goes straight to the dialog without sending another 403 sync write.
  const callsBefore = s.calls.length;
  const saved2 = ["z0000001796900000001*1234567890123456789", "from:(netflix.com)", ["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]], 1, 0, "^x_13", 1, 0, null, 0, null, 0, 0, null, null, 0, "V"];
  const s2 = gmailWithDialog(filters, { onSubmit: () => { filters.push(saved2); } }, call => call.body.includes("netflix") ? { status: 403, text: null, messages: null, error: 7 } : null);
  s2.store.set("gmailFilterDialog:a@example.com", true);
  const second = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, markRead: true });
  expect(second).toMatchObject({ ok: true, value: { created: true, via: "dialog", saveStatus: 200, filter: { id: saved2[0] } } });
  expect(s2.calls.map(call => call.endpoint)).toEqual(["s", "bv", "s"]);
  expect(callsBefore).toBeGreaterThan(0);
});

it("reports the HTTP status and closes the tab when the filter dialog save fails", async () =>
{
  const s = gmailWithDialog([], { watchEvents: [{ kind: "save", status: 429, error: 8 }] },
    call => call.body.includes("netflix") ? { status: 403, text: null, messages: null, error: 7 } : null);
  const result = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", star: true });
  expect(result).toMatchObject({ ok: false, code: "extension_error", message: expect.stringContaining("HTTP 429 (error 8)") as unknown });
  expect(s.remove).toHaveBeenCalledWith(9);
});

it.each([
  [{ account: "a@example.com", from: "x" }, "\"id\" is required"],
  [{ id: "1320745449323", from: "x" }, "\"account\" or \"tabId\" is required"],
  [{ account: "a@example.com", id: "1320745449323" }, "Name at least one criterion or action to change"],
  [{ account: "a@example.com", id: "1320745449323", delete: true }, "\"delete\" is refused: a filter that deletes mail is edited only by the user"],
  [{ account: "a@example.com", id: "1320745449323", forward: "b@example.com" }, "\"forward\" is refused"],
  [{ account: "a@example.com", id: "1320745449323", category: "CATEGORY_UPDATES" }, "\"category\" is refused"],
  [{ account: "a@example.com", id: "1320745449323", larger: "5M", smaller: "1M" }, "not both"],
  [{ account: "a@example.com", id: "bad!" , from: "x" }, "\"id\" must be a string"],
])("refuses invalid updateFilter args %j before touching a tab", async (args, message) =>
{
  const s = gmail([]);
  expect(await gmailUpdateFilter.run(args)).toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining(message) as unknown });
  expect(s.executeScript).not.toHaveBeenCalled();
});

it("refuses to update a filter that deletes, forwards, sets a category, always marks important or has unknown actions", async () =>
{
  gmail([forwardDelete, everything]);
  expect(await gmailUpdateFilter.run({ account: "a@example.com", id: forwardDelete[0], from: "other.example" })).toMatchObject({ ok: false, code: "tool_denied",
    message: expect.stringContaining("delete, forward") as unknown });
  expect(await gmailUpdateFilter.run({ account: "a@example.com", id: everything[0], star: false })).toMatchObject({ ok: false, code: "tool_denied",
    message: expect.stringContaining("category") as unknown });
});

it("refuses an update that would leave a filter with no criteria or no actions", async () =>
{
  gmail([labelled]);
  expect(await gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], from: null })).toMatchObject({ ok: false, code: "tool_args_invalid",
    message: expect.stringContaining("no criteria") as unknown });
  expect(await gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], label: null, skipInbox: false, neverSpam: false })).toMatchObject({ ok: false,
    code: "tool_args_invalid", message: expect.stringContaining("no actions") as unknown });
});

it("updates an existing filter's criteria and actions through the dialog while preserving untouched fields", async () =>
{
  const filters: unknown[][] = [structuredClone(labelled)];
  const updatedEntry = [labelled[0], "from:(bob@example.com OR carol@example.com)", ["bob@example.com OR carol@example.com", "", "", "", "", 0, "", 0, [null, 0, 0]],
    1, 0, "^x_159", 1, 0, null, 2, null, 0, 0, null, null, 0, "#;"];
  const s = gmailWithDialog(filters, {
    builtQuery: "from:(bob@example.com OR carol@example.com)",
    watchEvents: [{ kind: "save", status: 200, changeStatus: 0 }, { kind: "apply", status: 200, changeStatus: 0 }],
    onSubmit: () => { filters[0] = updatedEntry; },
  });
  const result = await gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], from: "bob@example.com OR carol@example.com",
    label: "[4-Soukrome]/Notifications", markRead: true, applyToExisting: true });
  expect(result).toEqual({ ok: true, value: { account: "a@example.com", tabId: 9, updated: true, via: "dialog", saveStatus: 200, matching: { total: 4, exact: true },
    applied: { ok: true },
    previous: { id: labelled[0], query: "from:(bob@example.com)", criteria: { from: "bob@example.com" }, actions: { label: "[5-Lide]", skipInbox: true, neverSpam: true }, labelId: "^x_13" },
    filter: { id: labelled[0], query: "from:(bob@example.com OR carol@example.com)", criteria: { from: "bob@example.com OR carol@example.com" },
      actions: { label: "[4-Soukrome]/Notifications", skipInbox: true, markRead: true, neverSpam: true }, labelId: "^x_159" } } });
  expect(s.dialogSteps).toEqual([
    { step: "waitReady", filterId: labelled[0] },
    { step: "open", filterId: labelled[0] },
    { step: "fillCriteria", criteria: { from: "bob@example.com OR carol@example.com", to: "", subject: "", hasWords: "", doesNotHave: "", hasAttachment: false, excludeChats: false, size: null } },
    { step: "fillActions", actions: { label: "[4-Soukrome]/Notifications", skipInbox: true, markRead: true, star: false, neverSpam: true, neverImportant: false, applyToExisting: true } },
    { step: "submit" },
  ]);
  expect(s.remove).toHaveBeenCalledWith(9);
});

it("handles a no-op update without opening a dialog and handles Gmail replacing the filter id on edit", async () =>
{
  const filters: unknown[][] = [structuredClone(labelled)];
  const s = gmailWithDialog(filters, { builtQuery: "from:(bob@example.com)" });
  const noop = await gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], from: "bob@example.com" });
  expect(noop).toMatchObject({ ok: true, value: { updated: false, filter: { id: labelled[0] } } });
  expect(s.create).not.toHaveBeenCalled();

  const replacedId = "z0000001796900000099*1111111111111111111";
  const replacedEntry = [replacedId, "from:(bob@example.com)", ["bob@example.com", "", "", "", "", 0, "", 0, [null, 0, 0]],
    0, 1, null, 1, 0, null, 2, null, 0, 0, null, null, 0, "#;"];
  const s2 = gmailWithDialog(filters, { builtQuery: "from:(bob@example.com)", onSubmit: () => { filters.splice(0, 1, replacedEntry); } });
  const moved = await gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], label: null, star: true });
  expect(moved).toMatchObject({ ok: true, value: { updated: true, previous: { id: labelled[0] }, filter: { id: replacedId, actions: { skipInbox: true, star: true, neverSpam: true } } } });
  expect(s2.remove).toHaveBeenCalledWith(9);
});

it("deletes a filter by id and returns its definition", async () =>
{
  const s = gmail([archiveOnly, labelled]);
  expect(await gmailDeleteFilter.run({ account: "a@example.com", id: labelled[0] })).toEqual({ ok: true, value: { account: "a@example.com", tabId: 5,
    deleted: { id: labelled[0], query: "from:(bob@example.com)", criteria: { from: "bob@example.com" }, actions: { label: "[5-Lide]", skipInbox: true, neverSpam: true },
      labelId: "^x_13" } } });
  expect(JSON.parse(s.calls[1].body)).toEqual([null, [[[1, null, null, null, null, null, [labelled[0], [null, []]]]]], [1, null, null, null, [null, 0], null, 1], null, 2]);
  expect(s.calls.map(call => call.endpoint)).toEqual(["s", "s", "s"]);
});

it("refuses to delete a filter the account does not have, and reports one Gmail still lists", async () =>
{
  gmail([archiveOnly]);
  expect(await gmailDeleteFilter.run({ account: "a@example.com", id: "999" })).toMatchObject({ code: "tool_args_invalid",
    message: expect.stringContaining("has no filter \"999\"") as unknown });
  expect(await gmailDeleteFilter.run({ account: "a@example.com" })).toMatchObject({ code: "tool_args_invalid", message: expect.stringContaining("\"id\" is required") as unknown });
  vi.unstubAllGlobals();
  gmail([archiveOnly], call => (JSON.parse(call.body) as unknown[])[0] === null ? json([[[[1, 0, null, 80]]], [13], null, [80]]) : null);
  expect(await gmailDeleteFilter.run({ tabId: 5, id: archiveOnly[0] as string })).toMatchObject({ code: "extension_error",
    message: expect.stringContaining("Gmail accepted the deletion but still lists the filter") as unknown });
});

it("supports confirm:prepare + confirm:wait and single-call confirm:user for createFilter and updateFilter", async () =>
{
  const filters: unknown[][] = [];
  const saved = ["z0000001796900000002*1234567890123456789", "from:(netflix.com)", ["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]], 0, 0, "^x_13", 1, 0, null, 0, null, 0, 0, null, null, 0, "U"];
  let dialogOpen = true;
  let trustedClick: UserClickInfo | null = null;
  const s = gmailWithDialog(filters, {
    onStep: command =>
    {
      if (command.step === "waitReady")
        return { kind: "ready", filterFound: true };
      if (command.step === "submitButtonInfo")
        return { kind: "button", label: "Vytvořit filtr" };
      if (command.step === "userClickWatch")
        return { kind: "waitState", actionsDialogOpen: dialogOpen, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick, untrustedClick: null };
      return { kind: "ok" };
    },
    watchEvents: [{ kind: "waa", status: 200, elapsedMs: 10 }, { kind: "abuse", status: 200, elapsedMs: 50 }, { kind: "sync", status: 200, elapsedMs: 80 }],
  });
  const origExec = s.executeScript.getMockImplementation()!;
  s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
  {
    if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
      return Promise.resolve([{ result: trustedClick && injection.target?.tabId === 9
        ? [{ kind: "waa", status: 200, elapsedMs: 10 }, { kind: "abuse", status: 200, elapsedMs: 50 }, { kind: "sync", status: 200, elapsedMs: 80 }] : [] }]);
    return origExec(injection);
  });

  // Two-step prepare -> user clicks -> wait.
  const prepared = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "prepare" }) as
    { ok: true; value: { status: string; pendingId: string; buttonText: string; tabId: number; instruction: string } };
  expect(prepared).toMatchObject({ ok: true, value: { status: "waiting_for_user", buttonText: "Vytvořit filtr", tabId: 9 } });
  expect(prepared.value.instruction).toContain("Vytvořit filtr");
  expect(s.dialogSteps.map(step => step.step)).toEqual(["waitReady", "open", "fillCriteria", "fillActions", "submitButtonInfo", "userClickWatch"]);
  expect(s.remove).not.toHaveBeenCalled();

  // Wrong tool for pendingId refuses.
  expect(await gmailUpdateFilter.run({ confirm: "wait", pendingId: prepared.value.pendingId }))
    .toMatchObject({ ok: false, code: "tool_args_invalid" });

  // Simulate Gmail changing the tab hash to #search/<query> during Step 2 (must NOT abort wait!).
  s.get.mockImplementation((tabId: number) => Promise.resolve({
    id: tabId,
    windowId: 1,
    index: tabId === 9 ? 1 : 0,
    url: tabId === 9 ? "https://mail.google.com/mail/u/0/#search/from%3A(netflix.com)" : "https://mail.google.com/mail/u/0/#inbox",
    discarded: false,
  }));

  // Simulate user clicking Save after a short delay.
  setTimeout(() => { filters.push(saved); dialogOpen = false; trustedClick = { type: "click", isTrusted: true, elapsedMs: 60 }; }, 30);
  const waited = await gmailCreateFilter.run({ confirm: "wait", pendingId: prepared.value.pendingId, timeoutSeconds: 5 });
  expect(waited).toMatchObject({
    ok: true,
    value: {
      account: "a@example.com",
      tabId: 9,
      created: true,
      via: "user",
      buttonText: "Vytvořit filtr",
      userClick: { type: "click", isTrusted: true, elapsedMs: 60 },
      saveStatus: 200,
      watchedRequests: ["waa:200@10ms", "abuse:200@50ms", "sync:200@80ms"],
      filter: { id: saved[0] },
    },
  });
  expect(s.remove).toHaveBeenCalledWith(9);
});

it("does not count Gmail closing the dialog by itself as confirmation, leaves the tab open, and recovers if Gmail re-renders it", async () =>
{
  vi.useFakeTimers();
  try
  {
    // 1) Gmail closes the dialog by itself during waa/reauth/abuse without any user click: must NOT say "User confirmed"
    //    and must leave the prepared tab (9) open.
    const filters: unknown[][] = [];
    let dialogOpen = true;
    let watch: FilterWatchEvent[] = [];
    const s = gmailWithDialog(filters, {
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: dialogOpen, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick: null, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec = s.executeScript.getMockImplementation()!;
    s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId !== 5 ? watch : [] }]);
      return origExec(injection);
    });

    const prepared = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    expect(prepared.value.tabId).toBe(9);

    dialogOpen = false;
    watch = [
      { kind: "waa", status: 200, elapsedMs: 2783 },
      { kind: "reauth", status: 200, elapsedMs: 3199 },
      { kind: "abuse", status: 200, elapsedMs: 5298 },
    ];
    const waitPromise = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared.value.pendingId, timeoutSeconds: 20 });
    await vi.advanceTimersByTimeAsync(4_000);
    const selfClosed = await waitPromise;
    expect(selfClosed).toMatchObject({ ok: false, code: "extension_error" });
    const message = (selfClosed as { message: string }).message;
    expect(message).toContain("Gmail closed the filter dialog");
    expect(message).toContain("no trusted click");
    expect(message).toContain("waa:200@2783ms, reauth:200@3199ms, abuse:200@5298ms");
    expect(message).toContain("Tab 9 was left open");
    expect(message).not.toContain("User confirmed");
    expect(s.remove).not.toHaveBeenCalledWith(9);

    // 2) Gmail momentarily hides/re-renders the dialog during waa/reauth/abuse, then brings it back and the user clicks:
    //    must keep waiting through the re-render, ignore pre-click abuse noise, save and then close tab 9.
    vi.unstubAllGlobals();
    const filters2: unknown[][] = [];
    const saved = ["z0000001796900000005*1234567890123456789", "from:(netflix.com)", ["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]], 0, 0, "^x_13", 1, 0, null, 0, null, 0, 0, null, null, 0, "U"];
    let open2 = true;
    let click2: UserClickInfo | null = null;
    let watch2: FilterWatchEvent[] = [];
    const s2 = gmailWithDialog(filters2, {
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: open2, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick: click2, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec2 = s2.executeScript.getMockImplementation()!;
    s2.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch2 : [] }]);
      return origExec2(injection);
    });

    const prepared2 = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    const wait2 = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared2.value.pendingId, timeoutSeconds: 60 });

    // Dialog disappears briefly with background anti-abuse requests, then reappears before the 3 s grace expires.
    open2 = false;
    watch2 = [{ kind: "waa", status: 200, elapsedMs: 400 }, { kind: "reauth", status: 200, elapsedMs: 600 }, { kind: "abuse", status: 200, elapsedMs: 900 }];
    await vi.advanceTimersByTimeAsync(1_200);
    open2 = true;
    await vi.advanceTimersByTimeAsync(10_000);
    // User now clicks Save for real; post-click sync arrives and filter is saved.
    click2 = { type: "click", isTrusted: true, elapsedMs: 12_000 };
    open2 = false;
    watch2 = [...watch2, { kind: "reauth", status: 200, elapsedMs: 12_100 }, { kind: "abuse", status: 200, elapsedMs: 12_300 }, { kind: "sync", status: 200, elapsedMs: 12_600 }];
    filters2.push(saved);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await wait2).toMatchObject({
      ok: true,
      value: {
        created: true,
        via: "user",
        userClick: { type: "click", isTrusted: true, elapsedMs: 12_000 },
        saveStatus: 200,
        filter: { id: saved[0] },
      },
    });
    expect(s2.remove).toHaveBeenCalledWith(9);

    // 3) Untrusted synthetic click (isTrusted:false) closing the dialog does NOT count as user confirmation and keeps tab open.
    vi.unstubAllGlobals();
    const s3 = gmailWithDialog([], {
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: false, criteriaDialogOpen: false, watching: command.action !== "stop",
            trustedClick: null, untrustedClick: { type: "click", isTrusted: false, elapsedMs: 50 } };
        return { kind: "ok" };
      },
    });
    const origExec3 = s3.executeScript.getMockImplementation()!;
    s3.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? [{ kind: "abuse", status: 200, elapsedMs: 90 }] : [] }]);
      return origExec3(injection);
    });
    const untrustedRun = gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "user", timeoutSeconds: 10 });
    await vi.advanceTimersByTimeAsync(4_000);
    const untrustedResult = await untrustedRun;
    expect(untrustedResult).toMatchObject({ ok: false, code: "extension_error" });
    expect((untrustedResult as { message: string }).message).toContain("isTrusted=false");
    expect((untrustedResult as { message: string }).message).not.toContain("User confirmed");
    expect(s3.remove).not.toHaveBeenCalledWith(9);
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("reports dialog close without click, Gmail non-save after trusted click, tab close and wait_timeout in confirm:user mode", async () =>
{
  vi.useFakeTimers();
  try
  {
    const filters: unknown[][] = [structuredClone(labelled)];
    let dialogOpen = false;
    let trustedClick: UserClickInfo | null = null;
    let watch: FilterWatchEvent[] = [];
    const s = gmailWithDialog(filters, {
      builtQuery: "from:(bob@example.com OR carol@example.com)",
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Aktualizovat filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: dialogOpen, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec = s.executeScript.getMockImplementation()!;
    s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId !== 5 ? watch : [] }]);
      return origExec(injection);
    });

    // 1) Dialog closes silently without a click (no network activity): leaves prepared tab 9 open.
    dialogOpen = false;
    trustedClick = null;
    watch = [];
    const cancelledRun = gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], from: "bob@example.com OR carol@example.com", confirm: "user", timeoutSeconds: 5 });
    await vi.advanceTimersByTimeAsync(3_000);
    const cancelled = await cancelledRun;
    expect(cancelled).toMatchObject({ ok: false, code: "extension_error", message: expect.stringContaining("closed before the user clicked") as unknown });
    expect((cancelled as { message: string }).message).toContain("Aktualizovat filtr");
    expect((cancelled as { message: string }).message).toContain("was left open");
    expect(s.remove).not.toHaveBeenCalledWith(9);

    // 2) User genuinely clicks Save (isTrusted:true, abuse:200 observed) but Gmail does not save: leaves prepared tab open.
    trustedClick = { type: "click", isTrusted: true, elapsedMs: 100 };
    watch = [{ kind: "abuse", status: 200, elapsedMs: 120 }];
    const notSavedRun = gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], from: "bob@example.com OR carol@example.com", confirm: "user", timeoutSeconds: 5 });
    await vi.advanceTimersByTimeAsync(85_000);
    const notSaved = await notSavedRun;
    expect(notSaved).toMatchObject({ ok: false, code: "extension_error", message: expect.stringContaining("abuse:200@120ms") as unknown });
    expect((notSaved as { message: string }).message).toContain("isTrusted=true");
    expect((notSaved as { message: string }).message).toContain(`closest candidate=${labelled[0] as string}`);
    expect((notSaved as { message: string }).message).toContain("was left open");
    expect((notSaved as { message: string }).message).toContain("do not close it immediately");
    expect(s.remove).not.toHaveBeenCalledWith(11);

    // 3) Timeout keeps the tab open and names buttonText + pendingId.
    dialogOpen = true;
    trustedClick = null;
    watch = [];
    const pendingRun = gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], from: "bob@example.com OR carol@example.com", confirm: "user", timeoutSeconds: 5 });
    await vi.advanceTimersByTimeAsync(6_000);
    const timedOut = await pendingRun;
    expect(timedOut).toMatchObject({ ok: false, code: "wait_timeout", message: expect.stringContaining("Aktualizovat filtr") as unknown });
    expect((timedOut as { message: string }).message).toContain("pendingId:");

    // 4) Invalid confirm argument combinations refuse before touching a tab.
    expect(await gmailCreateFilter.run({ account: "a@example.com", from: "x", skipInbox: true, timeoutSeconds: 30 }))
      .toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining("timeoutSeconds") as unknown });
    expect(await gmailCreateFilter.run({ confirm: "wait" }))
      .toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining("pendingId") as unknown });
    expect(await gmailCreateFilter.run({ confirm: "wait", pendingId: "00000000-0000-4000-8000-000000000000", from: "x" }))
      .toMatchObject({ ok: false, code: "tool_args_invalid", message: expect.stringContaining("cannot be combined") as unknown });
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("prepare opens a fresh tab without main-world injections, opens via DOM before debugger attach, and catches delayed sync after abuse:200", async () =>
{
  vi.useFakeTimers();
  try
  {
    const filters: unknown[][] = [];
    const saved = ["z0000001797229551964*3979139845232396745", "from:(netflix.com)", ["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]], 0, 0, "^x_13", 1, 0, null, 0, null, 0, 0, null, null, 0, "U"];
    let dialogOpen = true;
    let trustedClick: UserClickInfo | null = null;
    let watch: FilterWatchEvent[] = [];
    const order: string[] = [];
    const mainWorldCallsOnPrepared: unknown[] = [];

    const s = gmailWithDialog(filters, {
      onStep: command =>
      {
        order.push(`dialog:${command.step}`);
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "criteriaPlan")
          return { kind: "criteriaPlan", fields: [{ name: "from", selector: "input.aQa", value: "netflix.com", clear: false }], sizeOperator: null, sizeUnit: null, clicks: [] };
        if (command.step === "criteriaContinuePoint")
          return { kind: "point", x: 500, y: 400 };
        if (command.step === "actionPlan")
          return { kind: "actionPlan", clicks: [{ name: "skipInbox", x: 359, y: 133 }, { name: "label", x: 359, y: 241 }], labelDropdown: { x: 535, y: 241 } };
        if (command.step === "menuOptionPoint")
          return { kind: "point", x: 535, y: 300 };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: dialogOpen, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    // Source tab 5 already shows #settings/filters: prepare must still open a fresh tab 9, never reuse tab 5.
    s.get.mockImplementation((tabId: number) => Promise.resolve({
      id: tabId,
      windowId: 1,
      index: tabId === 5 ? 0 : 1,
      url: "https://mail.google.com/mail/u/0/#settings/filters",
      discarded: false,
    }));
    const cdpMethods: string[] = [];
    const debuggerApi = {
      attach: vi.fn((target: { tabId: number }) => { order.push(`debugger:attach:${target.tabId}`); return Promise.resolve(); }),
      detach: vi.fn((target: { tabId: number }) => { order.push(`debugger:detach:${target.tabId}`); return Promise.resolve(); }),
      sendCommand: vi.fn((_target: { tabId: number }, method: string) =>
      {
        cdpMethods.push(method);
        if (method === "Page.getLayoutMetrics")
          return Promise.resolve({ cssLayoutViewport: { clientWidth: 1400, clientHeight: 900 } });
        return Promise.resolve({});
      }),
    };
    (globalThis.chrome as unknown as { debugger: typeof debuggerApi }).debugger = debuggerApi;

    const origExec = s.executeScript.getMockImplementation()!;
    s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; world?: string; func: unknown; args?: unknown[] }) =>
    {
      if (injection.target?.tabId === 9 && injection.world === "MAIN")
        mainWorldCallsOnPrepared.push(injection.func);
      if (injection.func === gmailFilterWatchPage)
      {
        expect(injection.world).not.toBe("MAIN");
        if (injection.args?.[0] === "start")
          return Promise.resolve([{ result: [] }]);
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch : [] }]);
      }
      return origExec(injection);
    });

    const preparePromise = gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "prepare" });
    await vi.advanceTimersByTimeAsync(20_000);
    const prepared = await preparePromise as { ok: true; value: { status: string; pendingId: string; tabId: number } };
    expect(prepared).toMatchObject({ ok: true, value: { status: "waiting_for_user", tabId: 9 } });

    // Opened via isolated-world DOM click before debugger attach, never overrode device metrics, detached before handoff.
    expect(order.indexOf("dialog:open")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("dialog:open")).toBeLessThan(order.indexOf("debugger:attach:9"));
    expect(order).toContain("debugger:detach:9");
    expect(cdpMethods).toContain("Input.insertText");
    expect(cdpMethods).not.toContain("Emulation.setDeviceMetricsOverride");
    expect(mainWorldCallsOnPrepared).toEqual([]);

    // User clicks Save; abuse:200 arrives right away, while Gmail's sync:200 arrives 6 s later (beyond the old 3 s cutoff).
    const waitPromise = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared.value.pendingId, timeoutSeconds: 60 });
    trustedClick = { type: "click", isTrusted: true, elapsedMs: 1_000 };
    dialogOpen = false;
    watch = [{ kind: "reauth", status: 200, elapsedMs: 1_200 }, { kind: "abuse", status: 200, elapsedMs: 1_600 }];
    await vi.advanceTimersByTimeAsync(6_000);
    watch = [...watch, { kind: "sync", status: 200, elapsedMs: 7_800 }];
    filters.push(saved);
    await vi.advanceTimersByTimeAsync(4_000);

    const waited = await waitPromise;
    expect(waited).toMatchObject({
      ok: true,
      value: {
        created: true,
        via: "user",
        saveStatus: 200,
        userClick: { type: "click", isTrusted: true, elapsedMs: 1_000 },
        filter: { id: saved[0] },
      },
    });
    // Zero main-world script calls ever ran on the prepared dialog tab 9 (read-back used source tab 5 instead).
    expect(mainWorldCallsOnPrepared).toEqual([]);
    expect(s.remove).toHaveBeenCalledWith(9);
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("retries read-back over up to 60 s when Gmail's filter list lags after sync:200, and reports honestly when still missing", async () =>
{
  vi.useFakeTimers();
  try
  {
    // 1) sync:200 arrives right after click, but the new filter appears in Gmail's list 35 s later.
    const filters: unknown[][] = [];
    const saved = ["z0000001797236993720*1234567890123456789", "from:(netflix.com)", ["netflix.com", "", "", "", "", 0, "", 0, [null, 0, 0]], 0, 0, "^x_13", 1, 0, null, 0, null, 0, 0, null, null, 0, "U"];
    let dialogOpen = true;
    let trustedClick: UserClickInfo | null = null;
    let watch: FilterWatchEvent[] = [];
    const s = gmailWithDialog(filters, {
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: dialogOpen, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec = s.executeScript.getMockImplementation()!;
    s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch : [] }]);
      return origExec(injection);
    });

    const prepared = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    const waitPromise = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared.value.pendingId, timeoutSeconds: 120 });
    trustedClick = { type: "click", isTrusted: true, elapsedMs: 1_000 };
    dialogOpen = false;
    watch = [
      { kind: "reauth", status: 200, elapsedMs: 1_100 },
      { kind: "abuse", status: 200, elapsedMs: 1_400 },
      { kind: "sync", status: 200, elapsedMs: 1_900 },
    ];
    // Advance 35 s without the filter appearing yet, then add it so the next 10 s retry catches it.
    await vi.advanceTimersByTimeAsync(35_000);
    filters.push(saved);
    await vi.advanceTimersByTimeAsync(12_000);
    const waited = await waitPromise;
    expect(waited).toMatchObject({
      ok: true,
      value: {
        created: true,
        via: "user",
        saveStatus: 200,
        watchedRequests: ["reauth:200@1100ms", "abuse:200@1400ms", "sync:200@1900ms"],
        filter: { id: saved[0] },
      },
    });
    expect(s.remove).toHaveBeenCalledWith(9);

    // 2) Filter never appears even after 60 s of retries: reports existing error wording and leaves prepared tab open.
    vi.unstubAllGlobals();
    const filters2: unknown[][] = [];
    let open2 = true;
    let click2: UserClickInfo | null = null;
    let watch2: FilterWatchEvent[] = [];
    const s2 = gmailWithDialog(filters2, {
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: open2, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick: click2, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec2 = s2.executeScript.getMockImplementation()!;
    s2.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch2 : [] }]);
      return origExec2(injection);
    });

    const prepared2 = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    const waitPromise2 = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared2.value.pendingId, timeoutSeconds: 180 });
    click2 = { type: "click", isTrusted: true, elapsedMs: 1_000 };
    open2 = false;
    watch2 = [
      { kind: "reauth", status: 200, elapsedMs: 1_100 },
      { kind: "abuse", status: 200, elapsedMs: 1_400 },
      { kind: "sync", status: 200, elapsedMs: 1_900 },
    ];
    let settled = false;
    void waitPromise2.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(45_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(25_000);
    const failed = await waitPromise2;
    expect(failed).toMatchObject({ ok: false, code: "extension_error" });
    const message = (failed as { message: string }).message;
    expect(message).toContain("sync:200@1900ms");
    expect(message).toContain("but a fresh filter list does not show the saved filter");
    expect(message).toMatch(/read-back: \d+ attempts \(\d+ retries\), last fetchedAt=\d{4}-\d{2}-\d{2}T/);
    expect(message).toContain("filters=0, closest candidate=none");
    expect(message).toContain("Tab 9 was left open");
    expect(message).toContain("check appdata.gmail.filters with fresh:true");
    expect(s2.remove).not.toHaveBeenCalledWith(9);

    // 3) Read-back gets its own independent window after the click even when the click arrives just before timeoutSeconds.
    vi.unstubAllGlobals();
    const filters3: unknown[][] = [];
    let open3 = true;
    let click3: UserClickInfo | null = null;
    let watch3: FilterWatchEvent[] = [];
    const s3 = gmailWithDialog(filters3, {
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: open3, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick: click3, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec3 = s3.executeScript.getMockImplementation()!;
    s3.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch3 : [] }]);
      return origExec3(injection);
    });

    const prepared3 = await gmailCreateFilter.run({ account: "a@example.com", from: "netflix.com", label: "[5-Lide]", skipInbox: true, confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    const waitPromise3 = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared3.value.pendingId, timeoutSeconds: 20 });
    // User clicks at t=18 s of a 20 s wait; filter appears 27 s after the click (well past timeoutSeconds).
    await vi.advanceTimersByTimeAsync(18_000);
    click3 = { type: "click", isTrusted: true, elapsedMs: 18_000 };
    open3 = false;
    watch3 = [
      { kind: "reauth", status: 200, elapsedMs: 18_100 },
      { kind: "abuse", status: 200, elapsedMs: 18_400 },
      { kind: "sync", status: 200, elapsedMs: 18_900 },
    ];
    let settled3 = false;
    void waitPromise3.then(() => { settled3 = true; });
    await vi.advanceTimersByTimeAsync(25_000);
    expect(settled3).toBe(false);
    filters3.push(saved);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await waitPromise3).toMatchObject({ ok: true, value: { created: true, via: "user", filter: { id: saved[0] } } });
    expect(s3.remove).toHaveBeenCalledWith(9);
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("matches actions regardless of key order (chrome.storage.session) and formats read-back diagnostics", () =>
{
  const deribitEntry = ["z0000001797258489235*6278392370813789265", "from:(deribit.com)", ["deribit.com", null, null, null, null, 0, null, 0],
    0, 0, "^x_13", 1, 0, null, 2, null, null, null, null, null, null, "U"];
  const parsed = parseFilter(deribitEntry, definitions);
  // parseFilter inserts { label, skipInbox, neverSpam }; chrome.storage.session returns keys alphabetically { label, neverSpam, skipInbox }.
  const sortedExpected = { label: "[5-Lide]", neverSpam: true, skipInbox: true };
  expect(Object.keys(parsed.filter.actions)).toEqual(["label", "skipInbox", "neverSpam"]);
  expect(Object.keys(sortedExpected)).toEqual(["label", "neverSpam", "skipInbox"]);
  expect(sameActions(parsed.filter.actions, sortedExpected)).toBe(true);
  expect(sameActions({ label: "[5-Lide]", skipInbox: true, markRead: true }, { label: "[5-Lide]", markRead: true, skipInbox: true })).toBe(true);
  expect(sameActions({ label: "[5-Lide]", skipInbox: true }, { label: "[5-Lide]", skipInbox: true, neverSpam: true })).toBe(false);

  expect(findSavedFilter([parsed], "create", null, "from:(deribit.com)", sortedExpected, new Set())).toEqual(parsed);
  expect(findSavedFilter([parsed], "update", parsed.filter.id, "from:(deribit.com)", sortedExpected, new Set([parsed.filter.id]),
    { id: parsed.filter.id, query: "from:(deribit.com)", criteria: { from: "deribit.com" }, actions: { label: "[4-Soukrome]", neverSpam: true, skipInbox: true } })).toEqual(parsed);

  const differentActions = parseFilter(["z0000001797258489235*1", "from:(deribit.com)", ["deribit.com", null, null, null, null, 0, null, 0],
    0, 0, "^x_13", 1, 0, null, 0, null, null, null, null, null, null, "U"], definitions);
  const unrelated = parseFilter(archiveOnly, definitions);
  const candidate = findClosestCandidate([unrelated, differentActions], "create", null, "from:(deribit.com)", { from: "deribit.com" }, new Set([unrelated.filter.id]));
  expect(candidate?.id).toBe("z0000001797258489235*1");
  expect(formatReadBackDiagnostics({ attempts: 3, retries: 2, lastFetchedAt: "2026-12-14T14:29:13.000Z", lastFilterCount: 2, closestCandidate: candidate }))
    .toBe("read-back: 3 attempts (2 retries), last fetchedAt=2026-12-14T14:29:13.000Z, filters=2, closest candidate=z0000001797258489235*1 query=\"from:(deribit.com)\" from=\"deribit.com\" actions={\"label\":\"[5-Lide]\",\"skipInbox\":true} labelId=^x_13");
});

it("matches a neverSpam filter saved via prepare+wait that appears on the 3rd read, and reports closest candidate on mismatch", async () =>
{
  vi.useFakeTimers();
  try
  {
    const filters: unknown[][] = [structuredClone(archiveOnly)];
    const deribit = ["z0000001797258489235*6278392370813789265", "from:(deribit.com)", ["deribit.com", "", "", "", "", 0, "", 0, [null, 0, 0]],
      0, 0, "^x_13", 1, 0, null, 2, null, 0, 0, null, null, 0, "U"];
    let dialogOpen = true;
    let trustedClick: UserClickInfo | null = null;
    let watch: FilterWatchEvent[] = [];
    let readBackStateReads = 0;
    const s = gmailWithDialog(filters, {
      builtQuery: "from:(deribit.com)",
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: dialogOpen, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec = s.executeScript.getMockImplementation()!;
    let preparedDone = false;
    s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch : [] }]);
      if (preparedDone && injection.func === gmailSyncPage)
      {
        const batch = injection.args![1] as SyncCall[];
        if (batch.some(call => call.endpoint === "s" && call.filters))
        {
          readBackStateReads++;
          // Filter appears only on the 3rd state read after the user click (attempt 1 = read 1, attempt 2 = reads 2 & 3).
          if (readBackStateReads === 3)
            filters.push(deribit);
        }
      }
      return origExec(injection);
    });

    const prepared = await gmailCreateFilter.run({ account: "a@example.com", from: "deribit.com", label: "[5-Lide]", skipInbox: true, neverSpam: true, confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    preparedDone = true;
    const waitPromise = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared.value.pendingId, timeoutSeconds: 120 });
    trustedClick = { type: "click", isTrusted: true, elapsedMs: 1_000 };
    dialogOpen = false;
    watch = [
      { kind: "reauth", status: 200, elapsedMs: 1_100 },
      { kind: "abuse", status: 200, elapsedMs: 1_400 },
      { kind: "sync", status: 200, elapsedMs: 1_900 },
    ];
    await vi.advanceTimersByTimeAsync(20_000);
    const waited = await waitPromise;
    expect(readBackStateReads).toBe(3);
    expect(waited).toMatchObject({
      ok: true,
      value: {
        created: true,
        via: "user",
        saveStatus: 200,
        filter: { id: deribit[0], query: "from:(deribit.com)", actions: { label: "[5-Lide]", skipInbox: true, neverSpam: true } },
      },
    });
    expect(s.remove).toHaveBeenCalledWith(9);

    // Mismatched actions for same `from`: failure includes retry count, last fetchedAt, filter count and closest candidate.
    vi.unstubAllGlobals();
    const mismatch = ["z0000001797258489235*999", "from:(deribit.com)", ["deribit.com", "", "", "", "", 0, "", 0, [null, 0, 0]],
      0, 0, "^x_13", 1, 0, null, 0, null, 0, 0, null, null, 0, "U"];
    const filters2: unknown[][] = [structuredClone(archiveOnly)];
    let open2 = true;
    let click2: UserClickInfo | null = null;
    let watch2: FilterWatchEvent[] = [];
    const s2 = gmailWithDialog(filters2, {
      builtQuery: "from:(deribit.com)",
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Vytvořit filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: open2, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick: click2, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec2 = s2.executeScript.getMockImplementation()!;
    s2.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch2 : [] }]);
      return origExec2(injection);
    });
    const prepared2 = await gmailCreateFilter.run({ account: "a@example.com", from: "deribit.com", label: "[5-Lide]", skipInbox: true, neverSpam: true, confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    filters2.push(mismatch);
    const waitPromise2 = gmailCreateFilter.run({ confirm: "wait", pendingId: prepared2.value.pendingId, timeoutSeconds: 120 });
    click2 = { type: "click", isTrusted: true, elapsedMs: 1_000 };
    open2 = false;
    watch2 = [{ kind: "sync", status: 200, elapsedMs: 1_500 }];
    await vi.advanceTimersByTimeAsync(75_000);
    const failed = await waitPromise2;
    expect(failed).toMatchObject({ ok: false, code: "extension_error" });
    const message = (failed as { message: string }).message;
    expect(message).toMatch(/read-back: \d+ attempts \(\d+ retries\), last fetchedAt=\d{4}-\d{2}-\d{2}T/);
    expect(message).toContain("filters=2");
    expect(message).toContain("closest candidate=z0000001797258489235*999 query=\"from:(deribit.com)\" from=\"deribit.com\" actions={\"label\":\"[5-Lide]\",\"skipInbox\":true} labelId=^x_13");
    expect(s2.remove).not.toHaveBeenCalledWith(9);
  }
  finally
  {
    vi.useRealTimers();
  }
});

it("keeps watching for late sync after abuse:200 and handles updates synced outside the watched tab", async () =>
{
  vi.useFakeTimers();
  try
  {
    // 1) updateFilter: abuse:200 arrives, then sync:200 arrives 22 s later (during read-back retries).
    const filters: unknown[][] = [structuredClone(labelled)];
    const updatedEntry = [labelled[0], "from:(bob@example.com)", ["bob@example.com", "", "", "", "", 0, "", 0, [null, 0, 0]],
      0, 0, "^x_159", 1, 0, null, 2, null, 0, 0, null, null, 0, "#;"];
    let dialogOpen = true;
    let trustedClick: UserClickInfo | null = null;
    let watch: FilterWatchEvent[] = [];
    const s = gmailWithDialog(filters, {
      builtQuery: "from:(bob@example.com)",
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Aktualizovat filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: dialogOpen, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec = s.executeScript.getMockImplementation()!;
    s.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch : [] }]);
      return origExec(injection);
    });

    const prepared = await gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], label: "[4-Soukrome]/Notifications", confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    const waitPromise = gmailUpdateFilter.run({ confirm: "wait", pendingId: prepared.value.pendingId, timeoutSeconds: 180 });
    trustedClick = { type: "click", isTrusted: true, elapsedMs: 1_000 };
    dialogOpen = false;
    watch = [
      { kind: "reauth", status: 200, elapsedMs: 1_200 },
      { kind: "abuse", status: 200, elapsedMs: 1_600 },
    ];
    // Advance 22 s past abuse:200 (beyond the 15 s initial observe window); then late sync:200 arrives and filter updates.
    await vi.advanceTimersByTimeAsync(22_000);
    watch = [...watch, { kind: "sync", status: 200, elapsedMs: 23_600 }];
    filters[0] = updatedEntry;
    await vi.advanceTimersByTimeAsync(2_000);
    const updated = await waitPromise;
    expect(updated).toMatchObject({
      ok: true,
      value: {
        updated: true,
        via: "user",
        saveStatus: 200,
        watchedRequests: ["reauth:200@1200ms", "abuse:200@1600ms", "sync:200@23600ms"],
        filter: { id: labelled[0], actions: { label: "[4-Soukrome]/Notifications", skipInbox: true, neverSpam: true } },
      },
    });
    expect(s.remove).toHaveBeenCalledWith(9);

    // 2) updateFilter: abuse:200 seen, sync never appears in the watched tab, filter shows up 30 s later.
    vi.unstubAllGlobals();
    const filters2: unknown[][] = [structuredClone(labelled)];
    let open2 = true;
    let click2: UserClickInfo | null = null;
    let watch2: FilterWatchEvent[] = [];
    const s2 = gmailWithDialog(filters2, {
      builtQuery: "from:(bob@example.com)",
      onStep: command =>
      {
        if (command.step === "waitReady")
          return { kind: "ready", filterFound: true };
        if (command.step === "submitButtonInfo")
          return { kind: "button", label: "Aktualizovat filtr" };
        if (command.step === "userClickWatch")
          return { kind: "waitState", actionsDialogOpen: open2, criteriaDialogOpen: false, watching: command.action !== "stop", trustedClick: click2, untrustedClick: null };
        return { kind: "ok" };
      },
    });
    const origExec2 = s2.executeScript.getMockImplementation()!;
    s2.executeScript.mockImplementation((injection: { target?: { tabId?: number }; func: unknown; args?: unknown[] }) =>
    {
      if (injection.func === gmailFilterWatchPage && injection.args?.[0] !== "start")
        return Promise.resolve([{ result: injection.target?.tabId === 9 ? watch2 : [] }]);
      return origExec2(injection);
    });

    const prepared2 = await gmailUpdateFilter.run({ account: "a@example.com", id: labelled[0], label: "[4-Soukrome]/Notifications", confirm: "prepare" }) as
      { ok: true; value: { pendingId: string; tabId: number } };
    const waitPromise2 = gmailUpdateFilter.run({ confirm: "wait", pendingId: prepared2.value.pendingId, timeoutSeconds: 180 });
    click2 = { type: "click", isTrusted: true, elapsedMs: 1_000 };
    open2 = false;
    watch2 = [
      { kind: "reauth", status: 200, elapsedMs: 1_200 },
      { kind: "abuse", status: 200, elapsedMs: 1_600 },
    ];
    await vi.advanceTimersByTimeAsync(30_000);
    filters2[0] = updatedEntry;
    await vi.advanceTimersByTimeAsync(12_000);
    const updated2 = await waitPromise2;
    expect(updated2).toMatchObject({
      ok: true,
      value: {
        updated: true,
        via: "user",
        saveStatus: 200,
        watchedRequests: ["reauth:200@1200ms", "abuse:200@1600ms"],
        filter: { id: labelled[0], actions: { label: "[4-Soukrome]/Notifications", skipInbox: true, neverSpam: true } },
      },
    });
    expect(s2.remove).toHaveBeenCalledWith(9);
  }
  finally
  {
    vi.useRealTimers();
  }
});
