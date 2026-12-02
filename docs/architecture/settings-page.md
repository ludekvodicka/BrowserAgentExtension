# Popup and settings page

## Decision

The popup shows state and quick actions only. Every setting lives in a full-tab settings page, the
extension's `options_ui` page (`options.html`, `open_in_tab: true`).

Reason: the popup held all settings in 11 tabs that wrapped over three lines, each panel scrolled
inside 360 px, and every new tool group added a tab. The user approved a mockup and four
decisions on 2026-11-27:

1. A pending site request can be approved in the popup and in the settings page.
2. Agent access is in the popup and in the settings page; both write the one stored `agentAccess`.
3. The request log keeps 200 entries (`requestLogLimit`); the popup shows 5, the settings page all,
   with filters.
4. The debugger state shows in the popup facts and on the trusted switch card.

## Behavior

**Popup** (`extension/popup.html`, `extension/src/popup.ts`):

- Header with the profile label and the connection; the register command when the host is missing.
- **Agent access** switch: off refuses every request at once.
- **Waiting for you** card: the `waiting` view of each group panel (`ToolGroup.panel`). The site
  panel shows pending site requests and **Allow this site** for an active tab that is not approved or
  pending; the requests of one `page.requestAccess` call with `urls` share a `group` and show as one
  row with every origin, a **Deny** beside each, the callers and the earliest expiry, and
  **Approve all N**, which asks the browser once for all their hosts. The
  debug panel shows a pending debug request. The card is hidden when no panel renders a
  row, and its title counts the `[data-pending]` rows.
- Facts: enabled tools, then the `facts` of the `status` answer. Page control gives "Approved sites"
  and "Debugger" (`DebuggerSessions.state()`: attached tabs, seconds until the idle session detaches,
  or "working" while a call runs).
- The last 5 requests, newest first, refusals in red, agent errors in amber (see Activity log below).
- **Open full log** opens `options.html#log`; **Settings** opens the section stored in
  `settingsSection` (the settings page writes it on every section change), else `#profile`.

**Settings page** (`extension/options.html`, `extension/src/options.ts`):

- Sidebar generated from the registry data `sections` and `groups`: **Profile and access**, one entry
  per tool group with `on/total` of the switch cards (a card counts only when all its tools are on)
  or of the tool rows, and a badge with the group panel's pending rows, then **Activity log** with the
  number of refusals (agent errors not counted). Below 720 px the sidebar becomes a `<select>`.
- One section per hash: `#profile`, `#<section>-<group>` (`sectionId`, for example `#page-control`,
  `#debug-console`, `#appdata-slack`) and `#log`; an unknown hash shows `#profile`. Back, forward and
  bookmarks work.
- A group section renders its panel's `settings` view, then, for every group with a tool, an
  **Allow all of <group>** card (`data-all`) that grants every unit of the group with one site prompt
  for the union of their hosts, then one card per `ToolGroup.switches` entry (title, note, its tools
  as chips, and the line `status.switches[switchKey]` gives, if any), or one row per tool with its
  hosts. A change to any of them redraws every checkbox and count.
- Page control: one site table with status pills, the pending row first with **Deny** and
  **Approve** (plus **Approve all N** and the line "Asked together with ..." naming the other
  origins when the row belongs to a group of pending requests),
  **Remove** for every other row, a text filter, and **+ Add** for a typed origin.
- Activity log: filters by tool, caller and result (All, OK, Refused, Agent errors), newest first,
  updated from `chrome.storage.onChanged`; **Clear log** sends `clear-log` to the background.
  `outcomeKind` in `extension/src/pageData.ts` sorts each outcome: `ok`, `agent-error` for
  `tool_args_invalid` (shown as "tool_args_invalid (agent error)"), else `refused`. Reason
  (2026-12-02): invalid arguments are the agent's own mistake, and counting them as refusals sent the
  user looking for a switch that was already on.

**Opening the settings page:** `openSettings(section)` in `extension/src/extensionPages.ts` finds an
open settings tab through `chrome.runtime.getContexts` and switches its hash and focus, else it opens
a new tab. `openApproval(section)` in `extension/src/tools/page/siteAccess.ts` tries
`chrome.action.openPopup()` first and calls `openSettings` when the browser refuses; page tools pass
`page-control`, debug tools `debug-console`. The former `approval.html` page is removed.

## Group approval (grant units)

Decision (2026-12-02): the user approves tools by whole groups; single tools stay as exceptions.

Reason: a tool that a new version added to a switch stayed off, so Page control showed "10/11" and a
partial switch although the user had turned on all three switches.

- **A grant unit** (`grantUnits` in `extension/src/grants.ts`) is one `ToolGroup.switches` entry
  (key `switchKey`, for example `page-control-trusted`), else the whole group (key `sectionId`, for
  example `appdata-gmail`).
- **Storage:** `grantedUnits` in `chrome.storage.local` beside `enabledTools`; `ProfileState.setGrants`
  writes both in one `set`. The dispatcher and `PageScripts` still read only `enabledTools`.
- **`Grants.setUnitsEnabled(keys, on)`** adds or removes the units and all their tools. Turning one tool
  off (`setEnabled`) drops every unit that holds it; turning on the last missing tool of a unit grants
  the unit again.
- **`Grants.sync()`** runs in the background at start and after `permissions.onAdded`: it enables
  every tool of a granted unit whose sites are permitted, so tools a later version adds follow the
  user's group choice. A tool whose new site is not permitted stays off until the user turns the group
  on again (a site prompt needs a click).
- **Migration:** a profile without `grantedUnits` gets, at the first `sync`, every unit whose tools are
  all enabled. A unit that was partly on (such as the "10/11" case) needs one click on its switch.
- **Allow all includes `sensitive` tools** (Slack session cookies). Their values still go only into
  the `--out` file.

## Refusal names the switch

A `tool_denied` refusal for a tool that is off names what the user sees in the settings page:
`approvalHint` in `extension/src/dispatcher.ts` looks up the tool's group in the registry `sections`
and `groups` that `background.ts` passes to `createDispatcher`, and names the section and the
`ToolGroup.switches` entry that holds the tool, else **Allow all of <group>** with the single tool as
the alternative. Example: `Turn on "Allow file downloads from approved sites" in the Page control
section of this profile's Browser Agent settings.` Reason (2026-12-02): the old message named only the
tool title, which matches no switch in a switch group. A caller that passes no catalog (tests that
drive their own tools) gets the tool title as before.

## Background messages

`extension/src/background.ts` answers only `fromExtensionPage(sender)`: the extension's own ID and the
path `popup.html` or `options.html`, ignoring the hash and query. A content script or another
extension gets no answer.

| `op` | Answer |
|---|---|
| `page-data` | profile, `sections`, `groups`, connection and the request log; clears the `!` badge |
| `status` | `StatusData`: connection, plus the `LiveStatus` of every `statusSources` entry (popup `facts`, switch card lines keyed `<section>-<group>-<switch>`), polled every second |
| `site-access`, `debug-access` | the site and debug approval actions, unchanged |
| `clear-log` | empties the request log |

## Constraints

- **The permission prompt stays inside the click.** Approve, Approve all, Allow this site, + Add and a tool switch
  call `chrome.permissions.request` before the first `await` of their handler, in the popup and in the
  settings page alike.
- **Generic pages know no tool.** `popup.ts` and `options.ts` read tools, groups, panels, facts and
  switch lines only as data; `popupMain.ts` and `optionsMain.ts` register the panel renderers, and the
  registry's `statusSources` (`pageStatus` of Page control) builds the facts and lines as text.
- **The log keeps metadata only** (time, tool, caller, outcome), now 200 entries in
  `chrome.storage.local`.
- **No new permission.** `runtime.getContexts` reports the extension's own pages without `tabs`.

## Entry points

| Area | Files |
|---|---|
| Popup | `extension/popup.html`, `extension/src/popup.ts`, `extension/src/popupMain.ts` |
| Settings page | `extension/options.html`, `extension/src/options.ts`, `extension/src/optionsMain.ts` |
| Shared page data and connection rendering | `extension/src/pageData.ts` |
| Sender check, opening the settings page | `extension/src/extensionPages.ts` |
| Panels with `waiting` and `settings` views | `extension/src/siteAccessPanel.ts`, `extension/src/debugAccessPanel.ts` |
| Grant units, group approval and sync | `extension/src/grants.ts`, `extension/src/profileState.ts`, `extension/tests/grants.test.ts` |
| Live facts and switch lines | `statusSources` in `extension/src/tools/toolRegistry.ts`, `pageStatus` in `extension/src/tools/page/pageStatus.ts`, `DebuggerSessions.state()` |
| Refusal hint | `approvalHint` in `extension/src/dispatcher.ts`, `extension/tests/dispatcher.test.ts` |
| Tests | `extension/tests/popup.test.ts`, `extension/tests/options.test.ts`, `extension/tests/extensionPages.test.ts` |
