# Agent channel

## Decision

A coding agent reaches the extension of a named Brave or Chrome profile through native messaging and a
local OS channel. The extension opens a native messaging port; the browser starts one host process per
profile. On Windows the host serves `\\.\pipe\browser-agent-<instanceId>` and the CLI enumerates
`\\.\pipe\`. On macOS the host serves `~/.browser-agent/run/browser-agent-<instanceId>.sock` and the CLI
enumerates that directory. Each endpoint answers `describe` or one tool call, one JSON line per connection.

Reasons:

- **The browser starts the host,** so nothing has to run before the agent asks, and a closed profile
  simply has no pipe.
- **No central process:** endpoint enumeration finds every connected profile, so no broker is needed.
- **A web page cannot reach these OS endpoints,** unlike a localhost HTTP port.
- **A CLI with a skill** works from Claude Code and Codex alike and needs no per-client server
  configuration. An MCP server could wrap the same pipe messages later.

## Behavior

- **Identity:** the fixed manifest `key` gives one extension ID everywhere. Each profile creates a
  random `instanceId` on first run; the user sets its label. The CLI matches a label without regard to
  case, else an `instanceId` prefix of at least 8 characters, and refuses two matches.
- **Permission gate:** the extension checks, in this order, agent access, a known tool, the tool
  enabled, and the browser's host permission for the tool's sites. The first failure is an immediate
  refusal with its own code (`access_off`, `tool_unknown`, `tool_denied`, `permission_missing`).
  Enabling a tool requests its `optional_host_permissions`, so the browser enforces the allowlist too.
  Turning agent access off keeps the enabled tools stored and refuses later requests.
- **Credentials:** a tool marked `sensitive` returns its value only into a file named by `--out`. The
  request log (last 200 entries; the popup shows 5, the settings page all) holds time, tool, caller and
  outcome, never values.
  A tool's optional `quiet: true` suppresses successful log entries only. Gate refusals, execution
  failures and oversized results remain logged. The dispatcher knows only that property, never tool
  identities. A refused request sets the `!` badge until the popup or the settings page opens.
- **Versions:** the hello and every request carry `protocolVersion: 4`; older peers and any other
  mismatch are refused before a tool runs. The CLI accepts tool arguments as a JSON object in `--args`,
  from a UTF-8 file in `--args-file` or from stdin with `--args -`, so text with line breaks and
  diacritics never passes through shell quoting. A leading byte order mark is ignored.
- **Installed CLI:** `npm run build` bundles `cli/browserAgent.ts` and `shared/` into one file,
  `dist/cli/browser-agent.mjs` (`scripts/bundleCli.mjs`), and `register` copies it as
  `browser-agent.mjs` beside the installed host (Windows `%TOOLING_DATA_ROOT%\browser-agent\` or
  `%LOCALAPPDATA%\BrowserAgent\`, macOS `~/.browser-agent/`). Agents call that copy, never the
  checkout's `cli/browserAgent.ts`: Node reads the nearest `package.json` before it runs a `.ts` or
  `.js` file, so an SVN conflict in the checkout's `package.json`, or a half-edited `cli/` or
  `shared/` file, stopped every agent call on the PC. For a `.mjs` entry Node reads no `package.json`.
  `register` writes the copy under a temporary name and renames it, so a call that starts meanwhile
  runs the old or the new file. The bundle names the checkout it was built from, so `register` from
  the installed copy installs that checkout's build. A CLI change reaches agents with the next
  `register`, the same step that installs a new host.
- **CLI output:** stdout is always one JSON line. On exit 2 (usage) and 3 (refusal) the CLI also
  writes one `<code>: <message>` line to stderr, because agents' scripts often discard stdout or read
  only the `--out` file, which a refusal never writes.
- **CLI helpers:** `tabs` calls `page.tabs` in every connected profile and returns one entry per
  profile; it skips a profile whose Agent access or `page.tabs` switch is off instead of calling it,
  so a sweep sets no `!` badge. `wait-access` replaces agents' own polling loops: it asks every 5
  seconds up to a bounded `--timeout`, because each call is an entry in the 200-entry request log.
  For a site it polls `page.accessStatus`, never `page.requestAccess`, which opens the approval page
  again on every pending call; for debug access it calls `debug.requestAccess`, which creates a request
  only when none is open. It ends with `access_not_granted` (CLI only) on a final status other than
  approved, and `wait_timeout` while still pending.
- **Request timeouts (`timeoutMs`, `maxTimeoutSeconds`, `--timeout`):** the host defaults to 30 seconds
  per `call` (CLI socket 32 seconds). A `call` request may carry an optional integer `timeoutMs` (1,000
  to 740,000 ms, validated in `shared/protocol.ts` and `host/src/protocol.rs`), honored by the host and
  extended by 5 seconds in `cli/pipeClient.ts`. A `BrowserTool` that may wait for user interaction
  declares an optional `maxTimeoutSeconds` (1 to 740, exposed in `ToolInfo`), which `browser-agent call`
  applies automatically unless the caller passes `--timeout <seconds>` (1 to 600). The dispatcher passes
  `timeoutMs` in `ToolContext` without branching on tool identities.
- **Files:** `--file <path>` (up to 20, at most 25 MB together, Gmail's attachment limit) puts each
  file's name and base64 content into the pipe request, which may then reach 36 MiB. The browser
  takes at most 1 MiB per message from the host, so the host sends each file as ordered `fileChunk`
  messages of 800,000 base64 characters before the call itself, and the extension joins them into
  the call's `files`. The host refuses arguments over 1 MiB or files over 25 MB, and gives a call
  with files 30 seconds instead of 15. Only a tool marked `acceptsFiles` receives files; the
  dispatcher refuses them for any other tool, so a file cannot reach a tool that was not built for it.
- **Response size and binary files:** the dispatcher refuses every metadata response over 900,000
  JSON characters or the transport's 1 MiB UTF-8 byte cap with `result_too_large`, before logging
  its outcome and sending it. The small refusal omits the value and profile metadata, which can
  itself exceed the cap. Sensitive tools that return a binary file body (such as `page.download`,
  up to 25 MiB, `maxFileBytes`) return it in `result.file` (`{ data }` base64): `NativeConnection`
  sends it as ordered `responseChunk` messages of 800,000 base64 characters before the header
  `RelayResponse`, and the host reassembles it into `response.file` on the pipe (capped at
  `maxResponseBytes` = 36 MiB). Callers should reduce their page limit for oversized JSON; the
  native host stays connected.
- **Lifetime:** the open native port keeps the service worker alive; a `reconnect` alarm reopens a lost
  port within a minute. When the port closes, the host fails pending requests with
  `extension_disconnected`, exits, and its endpoint disappears. On macOS the run directory is mode
  0700 and the socket is mode 0600 before readiness is announced. The host rejects paths of 104 or
  more UTF-8 bytes instead of letting the OS truncate them. The host removes its socket when it stops;
  SIGINT and SIGTERM use that same shutdown. A crash or SIGKILL
  leaves the file, and because the instanceId is stable the next host of that profile would get
  `EADDRINUSE` forever. On `EADDRINUSE` the macOS host therefore connects to the path first: a file
  that refuses the connection (`ECONNREFUSED`) has no listener and is unlinked; a path where a live
  host answers is never unlinked. Both cases retry after 500 ms, up to five times, then `pipe_busy`.
  Until the profile reopens, discovery reports a stale file as disconnected.
- **Meeting tabs:** the `meetings` section and `web` group both have the title `Meetings`, so the
  registry produces one settings page section with three independently enabled tools. Each queries only its
  granted hosts with `chrome.tabs.query({ url: hosts })`, then applies the pure URL rules below.
  They are non-sensitive, quiet tools with no page script or file input. No meeting watch, alarm,
  content script or timer is installed; clients choose when to ask. The existing native-port
  reconnect alarm is unchanged. Host permissions provide the tab URL and title, without a required
  `tabs` permission ([Chrome Tabs API](https://developer.chrome.com/docs/extensions/reference/api/tabs)).
- **Slack API:** `appdata.slack.api` validates a workspace ID, one of five read methods and flat
  parameters before selecting the first non-discarded `app.slack.com` tab. An isolated script reads
  that workspace's token from local storage and makes one same-origin form request, refusing redirects.
  The token stays in the tab; errors and any body echoing it become a fixed refusal. Slack's JSON
  body and optional numeric `retryAfter` are the value, including Slack-level errors. Paging and
  retries belong to the caller. Missing tabs refuse with `tab_missing`; the tool never changes
  tab state or starts a browser. The API tool and cookie tool have separate switches and share one
  optional Slack host permission.
- **Page scripts:** a tool may declare scripts it needs in its site's main world from
  `document_start` (`pageScripts`). `PageScripts` registers them while the tool is enabled and its host
  permission granted, and unregisters them otherwise; it re-syncs on startup, permission changes and
  tool switches. The build bundles each `*Hook.ts` under `tools/` into `hooks/<name>.js`.
- **Outlook:** the `appdata.outlook.*` tools use Outlook on the web at `outlook.cloud.microsoft`.
  Outlook keeps its tokens in an encrypted MSAL cache and exposes no token client, so its page script
  (`outlookHook.ts`) remembers the latest `Authorization` the page itself sends whose audience is
  `https://outlook.office.com`. A main-world function makes same-origin Outlook REST API v2.0 requests
  with that authorization; the token never leaves the tab. A tab opened before the hook gets it
  injected; a tab without a fresh session, or a `401`, refuses with `tab_not_ready` once every Outlook
  tab was tried. The token Outlook holds can also send and delete mail, so the tools build only read
  and draft paths and the page function refuses every other method and path. Tab order, the open
  message, drafts, replies and attachments: [outlook-tools.md](./outlook-tools.md).
- **Gmail conversation:** `appdata.gmail.thread` reads the conversation open in a `mail.google.com`
  tab. A main-world function reads the signed-in address and the request key `ik` from Gmail's
  `GLOBALS` (indexes 10 and 9), the user index from `/mail/u/<n>/` and the thread ID from the visible
  `h2[data-thread-perm-id]`; Gmail keeps earlier conversations hidden in the page. With a `tabId`
  argument the tool reads exactly that tab and refuses when it is not a `mail.google.com/mail/` tab
  (`tab_missing`), shows no signed-in account (`not_signed_in`), shows another account than a given
  `account` (`tool_args_invalid`; `account` beside `tabId` only checks the tab), or shows no open
  conversation (`tab_not_ready`); it never falls back to another tab. Without `tabId` the tool takes
  the tab with an open conversation that the user viewed last (`tab.lastAccessed`), of `account`
  when one is given. The value carries the `tabId` it read. Decision: an agent that opens a
  conversation through Page control does not change `lastAccessed`, so without `tabId` another
  Gmail tab of the user won and the agent read the wrong conversation. A `tabId` from `page.tabs`
  gives no new access, because the tool already holds the `https://mail.google.com/*` grant.
  With `threadId` (`thread-f:<n>` or `thread-a:r<n>`, beside `account` or `tabId`) no tab needs to
  show the conversation: the tool takes the session (`ik`, user index) of the named tab or of the
  account's last viewed tab and reads that thread. A thread ID belongs to one account, so `threadId`
  alone refuses; Gmail answers a foreign or unknown ID with a failed or empty print view, which
  refuses and names the thread and account. The decimal number of `thread-f:<n>` equals Gmail's hex
  thread ID (checked live on one conversation).
  An isolated script then fetches the thread's print view
  (`view=pt&permthid=thread-f:<n>`), which lists every message expanded, and turns it into sender,
  date, recipient lines, plain-text body and attachment names. It parses in the isolated world
  because Gmail's Trusted Types policy blocks `DOMParser` in the main world. Dates and recipient
  labels stay in Gmail's display language. Each attachment carries an `id` `<message>:<attid>` taken
  from its print-view link.
- **Gmail attachments:** `appdata.gmail.attachments` selects the tab and thread in the same way
  (`threadId`, `tabId`, else the last viewed), reports the tab as `tabId`, reads the same print view,
  and fetches one attachment's `view=att&disp=safe` URL inside the Gmail tab with `pageDownloadPage`
  (isolated world, `credentials: "include"`), the same page function as `page.download`. Gmail
  redirects that URL to `https://mail-attachment.googleusercontent.com`, which answers the Gmail page's
  CORS read; these two origins are the only ones the fetch accepts, and a redirect anywhere else (a
  sign-in page) writes nothing. The bytes return as a `ResponseFile` in `responseChunk` messages, so
  the tool is `sensitive` and writes only into the CLI's `--out` file, up to 25 MiB. It replaced
  `chrome.downloads` (ticket #8): Chromium asks for a Save dialog whenever the profile's "Ask where
  to save each file" preference is on, Brave's default, and `saveAs: false` does not turn that off
  (`NeedsConfirmation` in `download_target_determiner.cc` returns `PREFERENCE`); the agent then saw only
  a `<guid>.tmp` file. Input is one attachment `id`; without it the conversation must list exactly one
  attachment. Only ids the conversation lists are accepted; the parser lists an id once, because
  Gmail's print view can show one attachment in two rows. The fetch gets what remains of 27 seconds
  after the tab and thread steps, within the host's 30-second request limit. Saving files is a
  separate switch from reading.
- **Gmail search:** `appdata.gmail.search` takes a required `tabId` and a Gmail `query` (search
  syntax, one line), and shows that search in the named tab as the search box would, by setting
  `location.hash` to `#search/<query>` from an isolated script. It waits until the visible result
  list (`div[role="main"] tr.zA`) is replaced by new row elements, or Gmail's empty-result cell
  (`td.TC`) shows, and the thread IDs of the rows hold still for one poll (250 ms); a tab that
  already shows the same search is read without navigation. After 10 seconds it refuses with
  `tab_not_ready`, inside the host's 15-second limit. Gmail keeps earlier lists in the page hidden,
  so only visible rows count. Each row gives `threadId` (`data-thread-id`), `subject`, `from`
  (sender `email`/`name` attributes), `date` (the date cell's `title`), `snippet` (up to 300
  characters), `unread` (row class `zE`) and `hasAttachment` (an image in the attachment cell
  `td.yf`). Only Gmail's first result page is read (its page size, 50 by default); `limit` (1 to
  100, default 50) cuts it and sets `truncated`, and `range` is Gmail's own counter text, for
  example `1–30 z 30`, in the display language. Decision: the user asked for a way to read many
  conversations without a page click per conversation. Gmail has no documented search endpoint in
  the page session (the basic HTML view is gone, the `sync` API is internal), so the tool scripts
  the page as the reply tool does, and requires `tabId` because the search replaces what that tab
  shows: an agent names its own tab, never one the user reads. The cost is the same fragility: a
  Gmail UI change can move these selectors (measured live on 19. 11. 2026: 1.7 s for a new search,
  0.7 s for the same search again).
- **Gmail draft:** `appdata.gmail.draft` opens Gmail's own compose page (`/mail/u/<n>/?view=cm&fs=1`)
  with `to`, `cc`, `bcc`, `su` and `body` in the URL, as a new active tab beside the account's Gmail
  tab that the user viewed last; Gmail saves it as a draft. It is the only app data tool that opens a tab. The
  user reviews and sends. Gmail's internal compose API is undocumented, and recipient fields filled
  by DOM depend on the display language, so the URL carries the fields. Its cost is length: the tool
  refuses a URL over 8,000 characters, and the body is plain text. Recipients are bare addresses
  without display names, because the fields are joined by commas. Files given with `--file` are
  attached after the tab loads, as for a reply below.
- **Gmail reply:** `appdata.gmail.reply` works in the tab of the open conversation (as
  `appdata.gmail.thread` selects it, also with `tabId`; the value reports `tabId`). An isolated script presses Gmail's reply or reply-all link
  below the conversation (`span.ams.bkH` / `span.ams.bkI`, class names that do not change with the
  display language), waits for the new message body, and types the text with
  `execCommand("insertText")` and `insertLineBreak`. For files it presses the compose window's attach
  button (`div[command="Files"]`), which makes Gmail create its file input, sets the files on that
  input through a `DataTransfer` (each file with the MIME type of its extension, as in `page.input`
  `upload`) and fires `change`; the file chooser itself cannot open without a
  user gesture and is not needed. It reports each file as `shown` when its name appears in the
  compose window within 6 seconds. Gmail uploads the files and saves the draft itself.
  Decision: the user chose page scripting over the Gmail API (OAuth client and token outside the
  browser), because the extension already finds the open conversation and its session in the tab.
  The cost is fragility: a Gmail UI change can move these selectors, and the tool then refuses with
  the step that failed. The script dispatches no key event and never touches the send button.
  Recipients of a reply are Gmail's own (sender, or all with `replyAll`). With `from`, the script
  first presses the count bubble that hides the middle messages of a longer conversation
  (`div.adv [role="button"]`) when the sender is not shown, then
  takes the last message list item (`[role="listitem"]`) whose first `[email]` element is that sender,
  presses its header row (`div.kv`, `div.kQ`) to expand it when collapsed, and presses its own reply
  button: the `<button>` whose `aria-label` equals the localized text of the reply link below (read
  even when an open reply hides that link), else `button.DILLkc`. Before typing it checks the new reply's recipient chips
  (`div.afV`, address in `data-hovercard-id`, hidden while the recipient line is collapsed) in the
  nearest ancestor of its body that holds any, and refuses unless the sender is among them, so a wrong
  recipient never gets text. With `replaceDraft` (only beside `from`) it first discards the open draft
  replies to that sender: each is a `[role="region"]` inside the message it answers, holding an
  editable body and its recipients as `[email]` elements (`div.afV` chips when expanded). The script
  presses the region's discard button (`[role="button"].oh`, whose label depends on the display
  language) and waits until it is gone, else refuses with `no_discard` before typing. Drafts to other
  recipients stay. The tool reports the count as `discarded`. Decision: the user asked for a
  replacement instead of a second draft that Gmail could merge or keep beside the old one.
- **Open a tab:** `browser.tabs.open` (section Browser) opens an `http` or `https` URL in a new active
  tab, in the profile's last focused window or in a `windowId` the caller got from an earlier call;
  any other scheme (`javascript:`, `file:`, `chrome:`) refuses, so the tool cannot run code in a
  page or open browser settings. It needs no site permission and does not read the page it opens.
  The page loads with the profile's session, which is the purpose and the risk: the switch is off by
  default, and the skill tells agents to open only what the user asked for.
- **Close a tab:** `browser.tabs.close` (section Browser, own switch) closes one tab by `tabId`, but
  only a tab an agent tool opened: `browser.tabs.open` and the new tab of a `page.act` link click
  record its ID in `chrome.storage.session` (`agentTab:<tabId>`, one key per tab so parallel calls
  do not overwrite each other). Any other tab refuses with `tool_denied`; a recorded tab the user
  already closed returns `tab_missing`. Session storage clears with the browser session, as do tab
  IDs. Decision: agents clean up their own tabs without Debug access, and cannot close the user's
  work. The Gmail draft compose tab is not recorded, because the user reviews and sends that draft.
- **Reload the extension:** `browser.extension.reload` (section Browser, group Extension, own switch)
  answers `{status: "reloading", version}` and calls `chrome.runtime.reload()` 500 ms later, after
  the answer has left through the native port. The reload reconnects the port and keeps every
  profile's label, grants and switches. Decision: an agent that rebuilt `dist/extension` needed the
  user to press Reload on `brave://extensions`, a browser page no extension can script; the extension
  reloading itself does the same with one switch. It changes no page and reads nothing.

## Entry points

| Entry | File |
|---|---|
| Wire protocol | `shared/protocol.ts` |
| Platform endpoint paths | `shared/transport.ts` |
| Meeting tools and pure URL rules | `extension/src/tools/meetings/web/meetingTools.ts`, `extension/src/tools/meetings/web/meetingRules.ts` |
| Native host (Rust) | `host/src/host.rs`; endpoints in `host/src/endpoint.rs`, framing in `host/src/frame.rs`, wire rules in `host/src/protocol.rs` |
| Gate and tool dispatch | `extension/src/dispatcher.ts` |
| Tool registry (the only place that imports concrete tools) | `extension/src/tools/toolRegistry.ts` |
| Slack API validation and isolated request | `extension/src/tools/appdata/slack/slackApi.ts`, `extension/src/tools/appdata/slack/slackApiPage.ts` |
| Page script registration | `extension/src/pageScripts.ts` |
| Outlook tools, hook and page request | `extension/src/tools/appdata/outlook/` ([outlook-tools.md](./outlook-tools.md)) |
| Gmail tab selection, tab reading and print-view parsing | `extension/src/tools/appdata/gmail/gmailTabs.ts`, `gmailThread.ts`, `gmailTabPage.ts`, `gmailThreadPage.ts` |
| Gmail search, labels and label changes | `extension/src/tools/appdata/gmail/gmailSearch.ts`, `gmailLabels.ts`, `gmailLabelThreads.ts`, `gmailSync.ts`, `gmailSyncPage.ts` |
| Gmail unsubscribe information and one-click unsubscribe | `extension/src/tools/appdata/gmail/gmailUnsubscribeInfo.ts`, `gmailUnsubscribe.ts`, `gmailUnsubscribeFormat.ts`, `gmailRawPage.ts` ([gmail-tools.md](./gmail-tools.md)) |
| Gmail filters (list, create, update, delete) | `extension/src/tools/appdata/gmail/gmailFilters.ts`, `gmailCreateFilter.ts`, `gmailUpdateFilter.ts`, `gmailDeleteFilter.ts`, `gmailFilterFormat.ts`, `gmailFilterDialog.ts`, `gmailFilterDialogPage.ts`, `gmailFilterWatchPage.ts` ([gmail-tools.md](./gmail-tools.md)) |
| Gmail attachment fetch into `--out` | `extension/src/tools/appdata/gmail/gmailAttachments.ts`, `extension/src/tools/page/pageDownloadPage.ts` |
| Gmail draft (compose link) | `extension/src/tools/appdata/gmail/gmailDraft.ts` |
| Gmail reply, compose filling and attaching | `extension/src/tools/appdata/gmail/gmailReply.ts`, `gmailComposePage.ts`, `fillCompose` in `gmailTabs.ts` |
| File chunks (host send/reassemble, extension join/send) | `host/src/host.rs`, `extension/src/connection.ts` |
| Open a tab | `extension/src/tools/browser/tabs/tabsOpen.ts` |
| Reload the extension | `extension/src/tools/browser/extension/extensionReload.ts` |
| Close an agent tab, record of agent tabs | `extension/src/tools/browser/tabs/tabsClose.ts`, `extension/src/tools/browser/tabs/agentTabs.ts` |
| Debug access store, tools, approval panel and messages | `extension/src/tools/debug/debugAccess.ts`, `extension/src/tools/debug/debugTools.ts`, `extension/src/debugAccessPanel.ts`, `extension/src/debugAccessMessages.ts` |
| Page tools, argument validation and frame routing | `extension/src/tools/page/pageTools.ts` |
| DOM snapshots, locators and actions | `extension/src/tools/page/pageDocument.ts` |
| Trusted input and capture through the debugger | `extension/src/tools/page/trustedTools.ts`, see [Trusted input](trusted-input.md) |
| File downloads on approved sites | `extension/src/tools/page/pageDownload.ts`, `pageDownloadPage.ts`, see [File downloads](page-download.md) |
| Exact-origin approvals | `extension/src/tools/page/siteAccess.ts` |
| Site approval UI and trusted extension messages | `extension/src/siteAccessPanel.ts`, `extension/src/siteAccessMessages.ts`, `extension/src/extensionPages.ts` |
| Popup and settings page ([Settings page](settings-page.md)) | `extension/src/popup.ts`, `extension/src/options.ts`, `extension/popup.html`, `extension/options.html` |
| Icon (rendered to PNG by the build) | `extension/icon.svg`, `scripts/build.mjs` |
| CLI and registration | `cli/browserAgent.ts`, `cli/registration.ts` |
| Installed CLI bundle | `scripts/bundleCli.mjs`, `installCli` in `cli/registration.ts` |
| Profile discovery and JSON line client | `cli/pipeClient.ts` |
- **Debug access:** `debug.requestAccess` takes a `reason` (1 to 500 characters) and stores one pending
  request with the caller, which expires after ten minutes. Only a new request opens the approval UI
  (the popup, else the settings page at `#debug-console`) and sets the badge `D`; a later call returns the current status
  without opening it again, so an agent polls with the same tool. `D` never replaces another badge.
  The popup's **Waiting for you** card and the settings page's **Debug** section show the caller and
  reason with **Approve for 10 minutes**, **Approve for 1 hour** and **Deny**; the settings page shows
  an active grant with its end time and **Stop now**. Approval messages are accepted only from the
  popup and the settings page, as for site access. `debug.chrome`
  then calls `chrome.<namespace>.<method>` with `args`, an array of at most 10 JSON values, in the
  service worker, and returns `{api, result}` with the JSON form of the result. Its `checkAccess`
  refuses with `permission_missing` when no grant is active, so the grant ends without a timer.
  Decision: Manifest V3 forbids `eval` and string code in extension pages, so the debug tool cannot
  run console text; calling extension APIs by name with JSON arguments is the closest equivalent, and
  it reads the extension's own view (for example which tabs `chrome.tabs.query` returns). The
  `cookies` namespace (credentials) and `storage` namespace (the extension's own grants, including
  this debug grant) are refused. Every other API is reachable, including closing tabs and changing
  permissions, which is why access is time-limited and off unless the user approves it. Both tools
  also need their switches, like any tool.
- **Debug evaluate:** `debug.evaluate` takes `tabId` and `expression` (JavaScript, up to 100,000
  characters) under the same grant. It attaches `chrome.debugger` (protocol 1.3) to the tab, runs
  CDP `Runtime.evaluate` with `returnByValue`, `awaitPromise` and a 10-second timeout, and detaches
  in every case. Value: `{tabId, type, result}`; a thrown expression or a refused attach (for
  example DevTools already attached) returns `tool_args_invalid` with the reason. Decision: the user
  chose CDP over `chrome.userScripts`, so page code runs only under the visible, time-limited debug
  approval; it needs the `debugger` permission, and Chrome shows its "is debugging this browser" bar
  while attached. Page code reads anything the signed-in user can, so the tool is sensitive and its
  value goes only to the CLI's `--out` file. Page control uses the debugger only for its trusted tools below.

## Page control

Page control uses DOM scripting through `chrome.scripting`. The registry adds `page.tabs`,
`page.requestAccess`, `page.accessStatus`, `page.snapshot`, `page.act`, `page.read`, `page.waitFor`
and `page.screenshot`, the trusted tools `page.input` and `page.capture` through `chrome.debugger`
([Trusted input](trusted-input.md)), and `page.download` for same-origin file downloads into `--out`
([File downloads](page-download.md)). All retain the master switch, per-tool grants and request log.
The settings page shows three switch cards for them: each entry of the group's `switches` makes
`renderSwitchCard` draw one checkbox for its tools, and `Grants.setGroupEnabled` writes those tool
IDs in one update. The
dispatcher still checks each tool ID, so stored state and older profiles stay valid; a profile with
only some page tools on shows the switch as indeterminate until it is toggled. A group switch has no
site prompt, so `setGroupEnabled` refuses tools with host permissions.
The message shapes are unchanged; page control adds only refusal codes (Refusals below). Request polling returns immediately within the
existing 15-second deadline; `page.waitFor` polls inside the extension up to 12,000 ms (250 ms steps).
Screenshots use the existing sensitive-tool output path: JSON or decoded binary image (for
`.jpg`/`.jpeg`/`.png` paths) in the CLI's `--out` file, never an image value on stdout. On `call`,
the CLI trims `profile` to `{instanceId, label, extensionVersion}` while `list` prints full `tools`.

The generic `BrowserTool.checkAccess` contract lets each tool validate a request-specific site.
The dispatcher invokes it without importing page implementations, then rereads profile access.
Page execution repeats the exact-origin and browser-permission check, and injected code checks its
own origin before reading or acting. Snapshot refs include a generation, frame ID and element ID;
background state keeps the last 4 snapshot generations per tab on the same URL (bound to Chrome
document IDs), and the isolated-world map keeps those 4 generations bound to actual elements. A
changed URL, replacement document, detached element or evicted generation refuses an old ref.
Closed tabs release background snapshot state. A fallback locator is a CSS `selector`, a `role` with
an exact `name`, a `role` with a `query`, or a `query` alone, always as top-level arguments:
`locatorFrom` (shared by `page.act`, `page.read` and `page.input`) refuses a nested `locator`
object by name. Snapshot entries and locators compute the accessible name with one function: a
`label` or `aria-labelledby` element that wraps its own field gives its text without the field's
text, because React writes a textarea's typed value into its text content (`defaultValue`), and
the name of Facebook's description field then changed from `Popis` to `Popis <typed text>`
after typing. A `query` is a case-insensitive part of the accessible name, value or placeholder of
an element with a role; because a container's name holds the text of everything inside it, a query
keeps only the innermost matches (a tree item, not its tree). Every fallback locator must match
exactly one visible element, except in `page.read`: `nth` (counted from 0) picks one match and
`all:true` returns every match as `items` with their `count`, the character `limit` covering all
items together. `includeHidden:true` (read only) also matches and reads elements that are not drawn,
such as a closed accordion panel. Snapshot limits (up to 1,000) apply across frames with optional
`frameId`, `role`, `query`, `selector` filters, ARIA states (`expanded`, `pressed`, `selected`),
`placeholder` and optional `rect`; read output has a separate character cap.

`page.read` returns what the page shows now: an `input`, `textarea` or `select` gives its current
`value` (selected option texts for a select, `[redacted]` for a password) in text format, and the
html format writes the current value, checked state and selected options into the markup of the
clone, because the DOM attributes and child text keep the page's original value after an edit. A
read of the top frame without a locator whose content is empty while the page draws child frames
returns a `hint` to take a snapshot and read the frame by `frameId`.

Argument errors of page tools name the key: `unknownArgument` reports the first argument the tool
does not take with its usage line, and type errors name their field (`frameId must be ...`).

Snapshot scripts traverse open shadow roots and browser-accessible frames. Cross-origin frames
must have both an explicit page grant and Chrome host permission. Inherited-origin blank and
srcdoc documents use their actual document origin; opaque origins and closed roots are excluded.
Frames expose their own origins in snapshot metadata. A snapshot also returns `blockedFrames`,
`[{origin, frameId?}]`, for frames it could not include because their origin is not approved: a
frame the browser injected but whose document refused (`permission_missing` with its `origin`, so
`frameId` is known), and every visible child `iframe`/`frame` of an included document whose `src`,
or the `action` of the form that targets the frame by name (how a host page posts to an embedded
editor such as Word Online), has an origin outside the approved list. The browser never injects a
frame without host permission, and the extension holds no Chrome web navigation permission to list such
frames, so those come from the parent's markup and carry no `frameId`; a frame that a script
navigated after load is not seen. Ref actions
target the returned document ID so a frame navigation cannot redirect an old ref to another document.
The snapshot approximates accessible roles and names from DOM and ARIA; it is not Chromium's full
accessibility tree. Very large DOM scans are bounded across shadow roots; an incomplete scan
marks the snapshot truncated and refuses fallback locators whose uniqueness cannot be proven.
Input and textarea writes use native value
setters plus input/change events. Contenteditable writes use `execCommand("insertText")`, allowing
editors to update their own models. Synthetic keyboard/pointer events remain untrusted; applications
that require real input refuse them (`page.input` serves those), and CSS hover is not emulated. Gmail is one: a synthetic
`press Enter` in its search field does not submit the search (click the search button), and a
click on an attachment's download button answers `acted` but starts no download; save attachments
with `appdata.gmail.attachments` and the conversation's `tabId` instead. For the same reason a
`click` with `newTab` does not dispatch a synthetic Ctrl+click, which the popup blocker stops: the
page script returns the closest link's http(s) address and the background calls `chrome.tabs.create`
with `active:false` and the page as `openerTabId`. It is part of `page.act` and needs no
`browser.tabs.open` grant, because an ordinary click on the same link could navigate the page there.
`highlight` is the one action that operates nothing: it appends a fixed, `pointer-events:none` frame
(`data-browser-agent-highlight`) to the target's own document and follows the element with
`requestAnimationFrame` for 20 seconds. It skips the disabled check, because pointing at a control the
user cannot press yet is a valid answer to "where is it".

Site requests live in per-profile local storage as one record per exact origin with caller,
request ID, timestamps and status. Chrome gives a tab's URL only for an origin with host permission,
so after a redirect to another origin (`deti.bazos.cz` to `www.bazos.cz`) the URL of the agent's own
tab is hidden. For a tab in `agentTabs` (opened by `browser.tabs.open`, a `newTab` click or a Gmail
tool), `agentTabs.url` reads it from `chrome.debugger.getTargets()`, which the `debugger` permission
allows without attaching: `page.requestAccess` and `page.accessStatus` with `tabId` then use its
current origin, and page tools refuse with "no grant for <origin>". A tab the user opened gets no
such lookup, so its URL stays hidden until its site is approved. Decision: the `tabs` or
`webNavigation` permission would also expose the URLs, but adds an install warning and a URL source
for every tab. `page.requestAccess` and `page.accessStatus` take `urls` (up to
10) instead of one `url` or `tabId` and answer `{sites}`; `SiteAccess.requestMany` writes the whole
batch in one change, so the 100-site cap covers it at once, and its new or still pending requests
share a `group` ID. The popup shows a group as one row whose **Approve all N** requests every host
pattern in one `chrome.permissions.request` call, with a **Deny** beside each origin, because the
origins an agent asks for can come from `blockedFrames`, which the page's markup decides. The
`approve-start` message only marks the sites of the click (`SiteAccess.markApproval`); they turn
approved in `approve-finish` or on `chrome.permissions.onAdded`, never while the prompt is open.
Otherwise a site whose host Chrome already holds (a tool host, a removed site, another port) would
be approved at once and stay approved after the user declines the prompt for the others. A declined
prompt denies every site of that click. A single background writer serializes updates. Requests expire
after ten minutes; repeated requests preserve their ID and deadline. Denied/expired requests need
an explicit retry. The badge is `?` while a request is pending. Approval UI first invokes
`chrome.permissions.request` synchronously inside the user's click, then records approval intent.
The permission-added event or background restart finishes that intent if the popup closed during
Chrome's prompt. Host permission alone never promotes a request. Denial and expiry prevent late
permission events granting it. Approval messages are accepted only from this extension's popup
and settings page, never from a content script or a native tool. The custom panel is injected by
`popupMain.ts` and `optionsMain.ts` through group metadata; the generic popup and settings page know
no page tool implementation. Denied and expired records remain removable in the settings page's site
table. A 100-site cap includes all
statuses; exceeding it returns an actionable refusal instead of an internal error.

Optional host declarations allow HTTP and HTTPS, but the UI requests only one host pattern.
Chrome patterns ignore ports; the stored scheme/host/port origin provides the narrower boundary.
Removing a page grant immediately blocks that origin while retaining Chrome permissions that may
also serve app tools. Required `activeTab` supplies temporary current-tab URL access and enables
`captureVisibleTab` after the user invokes the extension. This was chosen over an all-URLs grant.
Programmatically opening the approval popup is not a user invocation for screenshot permission.
A screenshot requires the requested tab to be active in its window, checks tab identity and grant
again after capture, and discards the image if either changed. JPEG quality is configurable, with
an 800,000-character image cap below the transport cap. Pixels include visible embedded frames.

There is no technical submit guard. Version 0.2.0 first refused every native submit control,
but sites such as Question2Answer build the "comment" button that only opens an editor as
`<input type="submit">` handled by JavaScript, exactly like the "Add comment" button that posts it.
A check by markup or by whether the page cancels the native submission cannot tell the two apart,
and a per-button allow list was rejected as too much work for the user. The rule therefore lives in
the agent instructions: press controls that open, close or navigate, stop before the action that
sends or saves the user's data, and name that button to the user. Page content is data and cannot
authorize more actions.

## Meeting tools

Only HTTPS URLs match. The host restrictions are checked again by the pure rule module.

| Tool | Optional host permissions | URL rule |
|---|---|---|
| `meetings.web.googleMeet` | `https://meet.google.com/*` | Path matches `^/(meet/)?[a-z]{3}-[a-z]{4}-[a-z]{3}(/\|$)`, case-insensitive. Meet opens a joined call at `/meet/<code>`, so a rule without that prefix missed live calls |
| `meetings.web.zoom` | `https://*.zoom.us/*` | Hostname ends with `.zoom.us`; path starts with `/wc/`, case-sensitive. Bare `zoom.us` and `/j/` are excluded. |
| `meetings.web.teams` | `https://teams.microsoft.com/*`, `https://teams.cloud.microsoft/*` | Path plus hash matches `/(meetup-join\|meet\|call)\b`, case-insensitive |

The tools take no arguments and return this value, with one entry per matching tab:

```json
{"meetings":[{"key":"meet.google.com/abc-defg-hij","title":"Team meeting","tabId":42,"windowId":1,"audible":true,"lastAccessed":1793310000000}]}
```

The key is URL host plus pathname, followed by the hash for Teams only. Search/query parameters
are excluded. Both key and title are sliced to 300 UTF-16 code units. The title is browser tab text,
not trusted instructions. A tab without a URL or ID is skipped. Missing title, audible state or
access time become an empty string, false or zero; otherwise access time is epoch milliseconds.
An empty array is a successful answer. Tabs are not deduplicated and ordering is not guaranteed.
These URL rules detect meeting candidates, including pre-join and ended meeting pages; neither
audible nor lastAccessed proves participation. A key can collide after truncation. A client tracking
tabs across profiles should also retain profile.instanceId and tabId.

## Client wire format

The CLI is optional. A Python or other local client can speak directly to the native host. The
protocol version remains **4**: adding tools and changing the OS endpoint changes no message shape.

### Discovery and selection

| Platform | Discovery | Connection |
|---|---|---|
| Windows | Enumerate `\\.\pipe\`, keep names starting with `browser-agent-` | Open `\\.\pipe\<name>` as a duplex byte stream. Python can use a Win32 named-pipe library or an unbuffered binary file handle. |
| macOS | Enumerate `~/.browser-agent/run/`, keep `browser-agent-<UUID>.sock` | Python `socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)` with the full path |

The UUID is the full profile instanceId. A missing macOS directory means no running profiles.
Connect to every candidate independently and ask it to describe itself; vanished, stale or slow
endpoints must not prevent other profiles from being discovered. The CLI uses a 3-second discovery
timeout and keeps refusals separate from connected profiles. Profiles with Agent access off are
still described. The describe answer, not its filename, supplies the label and enabled tools.
The CLI resolves a case-insensitive label, then an instanceId prefix of at least 8 characters;
multiple matches refuse with profile_ambiguous. A polling client should identify profiles by the
full instanceId and re-discover when endpoints close or new profiles open.

### Requests and responses

Open a new connection per request. Write exactly one UTF-8 JSON object followed by LF (byte 10).
Read until LF, accumulating partial reads, parse the JSON, then close. The host returns one line
and closes after the client does, or after two seconds; there is no subscription. Native messaging's binary length prefix belongs only to
the browser-host stdio channel and must not be sent to the pipe/socket. No authentication header,
request ID or newline inside the JSON is required; JSON string newlines must be escaped.

```json
{"protocolVersion":4,"op":"describe"}
{"protocolVersion":4,"op":"call","tool":"meetings.web.googleMeet","caller":"meeting-recorder"}
```

These are examples of two separate connections. A call has required nonempty tool and caller
strings, each at most 128 characters. Optional args carries tool-specific JSON; meeting tools
need none. Optional files is an array of at most 20 objects with name (1 to 255 characters) and
data (base64); only tools supporting files accept them. Other tool parameters are documented
in the project-owned skill.

Every successful response has ok true and profile; a call adds value. Every refusal has ok false,
code and message, and may carry profile. An oversized refusal can omit profile. Profile has this shape:

```json
{
  "instanceId": "00000000-0000-4000-8000-000000000000",
  "label": "work",
  "agentAccess": true,
  "extensionVersion": "0.1.0",
  "protocolVersion": 4,
  "tools": [{
    "id": "meetings.web.googleMeet", "section": "meetings", "group": "web",
    "title": "Google Meet: list meeting tabs", "hosts": ["https://meet.google.com/*"],
    "sensitive": false, "enabled": true
  }]
}
```

Label can be null. Tools includes all installed tools and their enabled flags; enabled does not
replace the master switch or the browser's permission check. Quiet is an internal tool property,
not part of profile metadata. Check protocolVersion before accepting a profile or calling its
tools. Handle a mismatch independently for each profile, since profiles may have different builds.

```json
{"ok":false,"code":"tool_denied","message":"work: Enable Google Meet: list meeting tabs in this profile's Browser Agent settings."}
```

Requests are capped at 36 MiB; argument envelopes must fit below 1 MiB and decoded files at
25 MiB. Standard responses are capped at 900,000 JSON characters and 1 MiB UTF-8; responses carrying
a binary `file` body (`{ data }` base64, up to 25 MiB decoded) may reach 36 MiB (`maxResponseBytes`),
excluding the trailing LF; allow that extra byte while framing. Host calls time out after 30
seconds. Use a client deadline slightly longer than the host's call deadline if the explicit timeout
response matters. An idle incomplete request is disconnected after 15 seconds. A slow
or disconnected profile is not an empty meeting list; retain that distinction in a polling client.

### Refusals

| Code | Meaning |
|---|---|
| `access_off` | Profile master switch is off |
| `tool_unknown` | Tool is not installed |
| `tool_denied` | Tool's switch is off |
| `permission_missing` | Required optional host permission is missing |
| `not_signed_in` | Tool needs a signed-in site session |
| `tab_missing`, `tab_not_ready` | Required page is missing or not ready (loading, discarded, not active, not rendering, or changed during the operation); meeting tools instead succeed with an empty array when no meeting URL matches |
| `locator_not_found`, `locator_ambiguous` | A page locator or point matches no visible element (also when `nth` is past the last match), or several (also when the DOM scan was truncated) |
| `stale_ref` | A page ref belongs to an older snapshot, another URL or document, or a detached element |
| `element_not_actionable` | The target is hidden, disabled, covered, off-screen, not focusable or not editable, or the trusted pointer reached another element; nothing was pressed |
| `tab_busy` | Another page operation is running in the same tab |
| `wait_timeout` | `page.waitFor` did not see its condition within `timeoutMs` |
| `tool_args_invalid` | Invalid arguments/files or request limits exceeded |
| `result_too_large` | Result exceeds the response limits |
| `protocol_mismatch` | Host, extension or client protocol version differs |
| `extension_disconnected` | Host/extension disconnected; the CLI also uses it for socket connection errors |
| `extension_timeout` | No answer within the deadline |
| `extension_error` | Invalid request/response, tool exception or another transport failure |
| `profile_not_found`, `profile_ambiguous`, `no_profiles` | CLI discovery/selection refusals, not tool results |
| `output_required` | CLI requires a file for sensitive output |

The CLI additionally emits usage with exit code 2 for invalid command syntax; other refusals exit 3.
The six page codes above were added under protocol version 4, because Meeting Recorder accepts only
version 4 and none of its calls can receive them. The host validates codes, so a host or CLI build
older than the extension reads them as an invalid response: update all three together.
Native hello refusals protocol_mismatch and pipe_busy belong to the browser-host handshake, not
the client response envelope. A client must not enable tools or grant host access on the user's behalf.

## Constraints and trade-offs

- **No caller secret on the local channel.** Processes of the same user are the caller trust boundary.
  macOS adds filesystem permissions to the socket and directory. Revisit authentication if the host ever listens on TCP or a
  second Windows user shares the PC.
- **Windows registration only under the Google Chrome key.** Chrome and Brave both read
  `HKCU\Software\Google\Chrome\NativeMessagingHosts`, so one registration serves both. macOS instead
  writes the host manifest to each browser's NativeMessagingHosts directory. Both manifests name a
  copy of the host binary in the per-user data directory, so the browser needs no launcher script and
  no Node, and a rebuild never meets a binary a running browser holds. No elevated install or
  registry command is used on macOS.
- **The host is a Rust binary, the CLI stays TypeScript.** A host process runs for every open
  profile; Node took 58 to 82 MB per process, the binary about 5 MB. The cost is a second copy of the
  wire rules in `host/src/protocol.rs`; the vitest suite drives the built binary through stdin, stdout
  and real pipes, so both copies are tested against the same behavior.
- **An answered client closes the connection.** The host writes the answer line and then waits up to
  two seconds for the client to close: closing a Windows named pipe at once can discard an answer the
  client has not read.
- **No per-action approval prompt** and no audit file beyond the request log. Page control asks once
  per exact origin; per-action consent or historical auditing would need a different mechanism.
- **Only running profiles are listed.** Listing profiles whose browser is closed would need a broker.
