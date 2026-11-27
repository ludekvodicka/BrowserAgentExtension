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
  pending; the debug panel shows a pending debug request. The card is hidden when no panel renders a
  row, and its title counts the `[data-pending]` rows.
- Facts: enabled tools, then the `facts` of the `status` answer. Page control gives "Approved sites"
  and "Debugger" (`DebuggerSessions.state()`: attached tabs, seconds until the idle session detaches,
  or "working" while a call runs).
- The last 5 requests, newest first, refusals in red.
- **Open full log** opens `options.html#log`; **Settings** opens the section stored in
  `settingsSection` (the settings page writes it on every section change), else `#profile`.

**Settings page** (`extension/options.html`, `extension/src/options.ts`):

- Sidebar generated from the registry data `sections` and `groups`: **Profile and access**, one entry
  per tool group with `enabled/total` and a badge with the group panel's pending rows, then
  **Activity log** with the number of refusals. Below 720 px the sidebar becomes a `<select>`.
- One section per hash: `#profile`, `#<section>-<group>` (`sectionId`, for example `#page-control`,
  `#debug-console`, `#appdata-slack`) and `#log`; an unknown hash shows `#profile`. Back, forward and
  bookmarks work.
- A group section renders its panel's `settings` view, then one card per `ToolGroup.switches` entry
  (title, note, its tools as chips, and the line `status.switches[switchKey]` gives, if any), or one row
  per tool with its hosts.
- Page control: one site table with status pills, the pending row first with **Deny** and
  **Approve**, **Remove** for every other row, a text filter, and **+ Add** for a typed origin.
- Activity log: filters by tool, caller and result (All, OK, Refused), newest first, updated from
  `chrome.storage.onChanged`; **Clear log** sends `clear-log` to the background.

**Opening the settings page:** `openSettings(section)` in `extension/src/extensionPages.ts` finds an
open settings tab through `chrome.runtime.getContexts` and switches its hash and focus, else it opens
a new tab. `openApproval(section)` in `extension/src/tools/page/siteAccess.ts` tries
`chrome.action.openPopup()` first and calls `openSettings` when the browser refuses; page tools pass
`page-control`, debug tools `debug-console`. The former `approval.html` page is removed.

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

- **The permission prompt stays inside the click.** Approve, Allow this site, + Add and a tool switch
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
| Live facts and switch lines | `statusSources` in `extension/src/tools/toolRegistry.ts`, `pageStatus` in `extension/src/tools/page/pageStatus.ts`, `DebuggerSessions.state()` |
| Tests | `extension/tests/popup.test.ts`, `extension/tests/options.test.ts`, `extension/tests/extensionPages.test.ts` |
