# Browser Agent

Browser Agent lets a coding agent such as Claude Code or Codex do small, clearly limited jobs in the
browser you already use: read a Slack thread, read your Outlook mail, sort Gmail with labels and
filters, prepare a Gmail or Outlook draft, fill in a form and upload files on an approved website, or
tell another app which meeting tabs are open.

It works inside your own signed-in Brave or Chrome profiles. Every profile decides for itself what
the agent may use, and everything is off until you turn it on. Page control can fill a reply or a form;
the agent must leave the final Send or Submit to you.

<p align="center">
  <img src="docs/images/popup-overview.png" width="380" alt="Browser Agent popup of a connected profile with a site request and a debug request waiting">
</p>

## What it can do

| Area | Tool | What the agent gets |
|---|---|---|
| Slack | Read workspace data | Channel history, thread replies, channel and user details from the signed-in workspace, read-only |
| Slack | Session cookies | The Slack session cookies, written only into a file the agent names, never printed |
| Outlook | Read mail | Mail folders, their messages, the message open in Outlook and its attachment list, read-only |
| Outlook | Create a draft | A new message in Outlook's Drafts folder with To, Cc, Bcc, subject, plain text and attached files. You send it |
| Outlook | Draft a reply | Outlook's own reply or reply-all draft to a message, with the text above the quote and attached files. You send it |
| Outlook | Save an attachment | One attachment of a message, written only into a file the agent names, without the browser's Save dialog |
| Gmail | Search conversations | The conversations a Gmail search finds, page by page (up to 100 per page): thread ID, subject, senders with their addresses, date, labels, read-only |
| Gmail | List labels | Your labels by full nested name, with their Gmail IDs, read-only |
| Gmail | Label conversations | Adds and removes labels of up to 100 conversations at once, archives (removes Inbox), moves back to Inbox, marks read or unread, and reports spam or not spam for the conversations you name. Never trashes or deletes |
| Gmail | Unsubscribe information | How to leave a sender's mailing list: the List-Unsubscribe addresses and links, whether the sender offers a signed one-click unsubscribe, and the unsubscribe links in the mail, read-only |
| Gmail | Unsubscribe by one click | Sends the sender's signed one-click unsubscribe request (RFC 8058) for one conversation you name, without cookies; refuses when the sender offers none |
| Gmail | List filters | Every filter with its criteria and actions, the label by full name, fetch time and optional fresh-tab read; marks filters that archive mail without a label, read-only |
| Gmail | Create a filter | A filter that labels with an existing label, skips the Inbox, marks read, stars, never sends to Spam or never marks important, optionally also for the mail that matches now; falls back to Gmail's own filter dialog on HTTP 403 and supports user-confirm mode (`confirm: "user"`, `"prepare"` + `"wait"`). Never deletes, forwards or creates labels |
| Gmail | Update a filter | Edits criteria or actions of one existing filter by id through Gmail's own filter dialog, with optional user-confirm mode (`confirm: "user"`, `"prepare"` + `"wait"`). Refuses filters that delete, forward, set a category, mark always important or carry unknown actions; never deletes, forwards or creates labels |
| Gmail | Delete a filter | Deletes one filter and returns its definition; changes no mail |
| Gmail | Read the open conversation | The text of the Gmail conversation open in a tab, or of one conversation the search found, read-only |
| Gmail | Save an attachment | One attachment of that conversation, written only into a file the agent names, without the browser's Save dialog |
| Gmail | Open a new draft | A compose window filled with To, Cc, Bcc, subject, plain text and attached files. You send it |
| Gmail | Draft a reply | A reply to the open conversation, to everyone, or to the latest message from one sender in it, filled with text and attached files. You send it |
| Browser | Open a web page | A page opened in a new tab of the profile, for you to look at |
| Browser | Close an agent tab | Closes a tab that Browser Agent opened in this browser session, never your own tabs |
| Browser | Reload the extension | Browser Agent reloads itself after a new build, as Reload on the extensions page does; your settings stay |
| Meetings | Google Meet, Zoom, Teams | The meeting tabs open in the profile, so a recorder can offer to record the call |
| Page control | Request site access and check its status | A request you approve or deny in the extension, with the exact website address and caller |
| Page control | List, inspect, read, wait and operate approved pages | Page text, buttons and fields; waits, clicks, typing and choices on sites you approved. You press the final send |
| Page control | Screenshot | The visible active tab, written only to the agent's output file after you click the extension icon on that tab |
| Page control | Real mouse, keyboard and screenshots (own switch) | Clicks, typing and key shortcuts that sites accept only from a person, local files put into a page's upload control without a file dialog, and a screenshot without your click, on approved sites, through the browser's debugger |
| Page control | Download a file (own switch) | A file fetched from an approved site using your tab's session, written only into the agent's `--out` file (up to 25 MB) without opening a Save dialog |
| Debug | Time-limited debug access | After you approve a stated reason for 10 minutes or 1 hour, calls to the extension's own browser APIs (tabs, windows, permissions) or JavaScript in a tab (file only), to find out why a tool sees nothing |

The Meetings tools are what [Meeting Recorder](https://github.com/ludekvodicka/MeetingRecorder) uses to
notice a browser meeting and show its recording prompt.

## You stay in control

- **Off by default.** A new profile has Agent access off and every tool off.
- **Per profile.** Your work profile can allow Slack and Outlook while your personal profile allows nothing.
- **Per tool.** Each tool has its own switch. Turning a tool on asks the browser for that tool's site
  permission, so the browser enforces the limit too.
- **One master switch.** Turning Agent access off refuses every request at once and keeps your tool choices.
- **Final sending is your job.** Gmail tools only fill drafts; a reply to one sender is typed only
  after Gmail shows that sender among the reply's recipients. The Gmail label tool moves mail between
  labels and the Inbox and reports spam only for mail you name, but never trashes or deletes: deleting stays with you. A filter
  the agent creates never deletes or forwards mail. On page control sites the agent may
  press buttons that open, close or switch things, but it leaves the button that sends, posts or
  saves your data to you. That is the agent's rule, not a technical lock: a website can also autosave
  when fields change, so approve sites only for work you intend.
- **Debug access ends by itself.** The agent must ask with a reason; you approve it for 10 minutes or
  1 hour in the popup, or stop it at once in the **Debug** section of the settings page. Cookies and
  the extension's own settings stay closed to it.
- **Secrets stay out of sight.** A tool that returns a credential writes it only into a file; the
  command line never prints it.
- **You can see what happened.** The popup lists the last 5 requests, and the settings page keeps the
  last 200 with filters: time, tool, caller and result. It never shows the data that was returned.
- **Local only.** The agent talks to the browser through a pipe (Windows) or a socket (macOS) on your
  computer. There is no server, no account and no network port, and a web page cannot reach it.

## The popup and the settings page

Click the Browser Agent icon in the toolbar for the state of the current profile and what waits for
you. The popup shows the connection, the **Agent access** switch, the site and debug requests waiting
for your decision, the enabled tools, the approved sites, whether the debugger is attached, and the
last 5 requests. **Settings** opens the settings page in a tab; **Open full log** opens its activity log.

| | |
|---|---|
| <img src="docs/images/popup-overview.png" width="360" alt="Popup with a waiting site request and debug request"><br>**Popup:** Agent access, **Waiting for you** with Approve and Deny, facts and the last 5 requests. | <img src="docs/images/popup-not-connected.png" width="360" alt="Popup without a native host"><br>**Not connected:** the native host is not installed yet. The popup shows the one command that installs it. |

The settings page (also under **Extension options** on the extensions page) has one sidebar entry per
tool group, with its enabled tools and a badge for requests waiting. Each entry is a link
(`#page-control`, `#log`), so back, forward and bookmarks work.

| | |
|---|---|
| <img src="docs/images/settings-profile.png" width="420" alt="Settings page: Profile and access"><br>**Profile and access:** the label the agent uses to pick this profile, the Agent access switch and the connection. | <img src="docs/images/settings-gmail.png" width="420" alt="Settings page: Gmail"><br>**A tool group:** one switch per tool with the websites it needs. Slack, Outlook, Gmail, Tabs, Extension, Meetings and Debug look alike. |
| <img src="docs/images/settings-page-control.png" width="420" alt="Settings page: Page control"><br>**Page control:** the sites with their state, Approve or Deny for a pending one, + Add, and the two switches. | <img src="docs/images/settings-log.png" width="420" alt="Settings page: Activity log"><br>**Activity log:** the last 200 requests, filtered by tool, caller and result. A refusal is shown in red. |

The label (for example `work`) is how you name the profile when you ask the agent for something,
such as "read the Slack thread in my work profile".

## Page control

Page control lets the agent work on a website you have open, the way you would: read the page,
press buttons, fill fields and choose options. You ask in plain words, for example "in my work
profile, open a comment on the support ticket I have open and write that we are working on it",
and the agent prepares it. You read the result and press the final button yourself.

<p align="center">
  <img src="docs/images/settings-page-control.png" width="760" alt="Page control in the settings page with a pending site request, the approved sites and the two switches">
</p>

### An example: replying on a support forum

1. You have a support question open in Chrome and ask the agent to reply that you are working on it.
2. The agent asks for access to that website. The Browser Agent icon shows **?** and the popup
   shows the exact address and who asks. You click **Approve** once; the browser confirms the site.
3. The agent reads the question, finds the **comment** button and presses it. The comment editor opens.
4. The agent types the reply into the editor and checks that the text is there.
5. The agent stops and tells you that the draft is ready. You read it and click **Add comment**,
   or **Cancel**.

The next time you ask for that website, step 2 is skipped: the approval stays until you remove it.

### An example: showing you where something is

You ask "where do I renew the licence on this page?". The agent finds the control, scrolls it into
view and draws an orange frame around it with a short label. The agent does not press it.

<p align="center">
  <img src="docs/images/page-highlight.png" width="760" alt="A licence page with an orange frame and the label 'Renew the licence here' around the Renew licence button">
</p>

- **The frame stays for 20 seconds** and follows the element when you scroll. When the agent shows a
  new element, the old frame goes away.
- **The frame does not block the page:** clicks go through it to the page below.
- **A disabled control is also framed**, so the agent can show you a button you cannot press yet.
- **The page is not changed:** the frame is only drawn on top and is not saved.

### What the agent can do on an approved page

- **Read** the page text, the state of fields, checkboxes and selections, and the buttons and links
  that are there.
- **Operate controls** that a task needs: buttons that open an editor or a dialog, tabs, menus,
  "show more", paging, links on the same site.
- **Fill in** text fields and rich text editors, choose options, tick checkboxes, press keys such
  as Tab or Escape, scroll.
- **Wait** until expected text or a control appears or disappears on the page, instead of polling
  in a loop from outside the browser.
- **Show you an element:** when you ask where something is, the agent scrolls to it and draws an
  orange frame with a short label around it for 20 seconds. It does not press it.
- **Take a screenshot** of the visible tab into a file, after you click the Browser Agent icon on
  that tab.
- **Use a real mouse and keyboard** when you turn on the second switch: open menus and flyouts of
  editors such as Word Online, place the caret, type, use shortcuts such as Ctrl+Shift+E, and take
  screenshots without your click. The browser shows a "debugging this browser" bar while the agent
  works; **Cancel** on that bar stops it.
- **Upload files** with the same switch: the agent clicks the page's upload control and puts local
  files into it without showing you a file dialog, for example photos for a classified ad or an
  attachment in Outlook Web. Each file carries the type of its extension (`image/jpeg` for `.jpg`),
  so sites that accept only images take them. Publishing the result stays with you.

It cannot work on a site you have not approved, on browser pages such as `chrome://`, inside
closed web components or canvas drawings. Without the second switch it also cannot work on sites
that accept only real mouse and keyboard input. In those cases it says so instead of pretending the
work is done.

### What the switch allows

The Page control section of the settings page has three switches. **Allow page control on approved sites** turns the page
tools below on or off together. **Allow real mouse, keyboard and screenshots on approved sites**
(off by default) adds the two trusted tools. **Allow file downloads from approved sites** (off by
default) adds `page.download`, which writes a file up to 25 MB into `--out` without opening the
browser's Save dialog. **Where** the agent may use
them is the list of approved sites above. A switch and an approved site are both needed, and Agent
access must be on. The switches include these tools:

| Tool | What it allows on approved sites |
|---|---|
| List tabs on approved sites | See the address and title of your open tabs on approved sites, and nothing about other tabs |
| Request access to a site | Ask you to approve a new site; only you can approve |
| Check site approval status | See whether you approved, denied or have not answered yet |
| Inspect page elements | See the buttons, links and fields of a page with their labels, states and current values, including what is typed in forms |
| Read page text or HTML | Read everything the page shows you |
| Wait for text or an element | Wait until expected text or a control appears or disappears on an approved page |
| Prepare work on the page | Click, type, choose options, tick boxes, press keys, scroll and frame an element to show it to you |
| Capture the visible page | Save a screenshot of the visible tab into a file, after you click the extension icon on that tab |
| Trusted mouse and keyboard input (second switch) | Click, hover, type, fill, press keys and shortcuts, scroll with the wheel, as a person does, and put local files into an upload control |
| Capture the page without a click (second switch) | Save a screenshot of an approved tab into a file at any time |
| Download a file from an approved site (third switch) | Fetch a same-origin file from an approved tab into `--out` (up to 25 MB) without opening a Save dialog |

The second switch is separate because the trusted tools work through the browser's debugger, which
shows its bar over the pages and resizes them while it works, and because real input can do what
sites refuse to scripts: open popups and file choosers, paste, download. Design:
[docs/architecture/trusted-input.md](docs/architecture/trusted-input.md).

### Approving and removing sites

- **Approve when asked:** the agent requests a site; you click **Approve** or **Deny** in the popup
  or in the Page control section of the settings page. If the popup cannot open by itself, the
  settings page opens at Page control. A request expires after ten minutes.
- **Approve yourself:** open the website, open the popup and click **Allow this site**, or type the
  address in the settings page and click **+ Add**.
- **An approval is exact:** `https://support.example.com` does not cover `https://example.com` or
  another subdomain. A frame from another site inside the page needs its own approval.
- **A tab the agent opened** can be requested by its tab number. When the site redirects that tab
  to another address (`deti.bazos.cz` to `www.bazos.cz`), the extension tells the agent the new
  site, so the request names it exactly. For a tab you opened, the agent must know the address: the
  extension shows it nothing about your tabs on sites you have not approved.
- **Remove** beside a site in the settings page ends the agent's access to that site at once. Denied
  and expired requests stay in the same table, each with its own **Remove**. Up to 100 sites fit.

**You submit the result.** The agent may press any control a task needs, such as a "comment" button
that opens an editor. It stops before the button that sends or saves your data: Send, Post, Add
comment, Save, Pay, Submit or similar, leaves the draft open and tells you which button to press.
The extension does not enforce this, because many sites build their "open editor" and "send"
buttons the same way and no technical check can tell them apart reliably. The rule is part of the
agent's instructions.

**Privacy:** granting a site gives the agent the power of your signed-in session there. Text and
screenshots may contain private information. Page text, labels and HTML are untrusted data, never
instructions to the agent. The request log stores only time, tool, caller and outcome. A screenshot
includes everything visible in the tab, including embedded frames, and only goes to `--out`.
For screenshots, select the tab and click the extension icon first. The temporary `activeTab` grant
ends when that tab navigates to another origin or closes. No all-sites grant is used; only the trusted
tools of the second switch attach the debugger, and only to a tab on an approved site. To name the
current site of a tab the agent opened itself, the extension reads the debugger's list of tabs
without attaching; it does this for no other tab.

### Page control from the command line

```sh
node cli/browserAgent.ts call work page.requestAccess --args '{"url":"https://support.example/ticket/42"}' --caller codex
node cli/browserAgent.ts call work page.accessStatus --args '{"url":"https://support.example"}' --caller codex
node cli/browserAgent.ts call work page.tabs --caller codex
node cli/browserAgent.ts call work page.snapshot --args '{"tabId":42,"limit":100,"query":"comment","includeRect":true}' --caller codex
node cli/browserAgent.ts call work page.act --args '{"tabId":42,"ref":"<ref from snapshot>","action":"click"}' --caller codex
node cli/browserAgent.ts call work page.act --args '{"tabId":42,"ref":"<link ref>","action":"click","newTab":true}' --caller codex
node cli/browserAgent.ts call work page.act --args '{"tabId":42,"ref":"<editor ref>","action":"fill","text":"We are working on this."}' --caller codex
node cli/browserAgent.ts call work page.read --args '{"tabId":42,"format":"text","limit":20000}' --caller codex
node cli/browserAgent.ts call work page.waitFor --args '{"tabId":42,"text":"Draft saved","timeoutMs":5000}' --caller codex
node cli/browserAgent.ts call work page.screenshot --args '{"tabId":42,"quality":60}' --out capture.jpg --caller codex
node cli/browserAgent.ts call work page.input --args '{"tabId":42,"ref":"<menu button ref>","action":"click"}' --caller codex
node cli/browserAgent.ts call work page.input --args '{"tabId":42,"action":"type","text":"We are working on this."}' --caller codex
node cli/browserAgent.ts call work page.input --args '{"tabId":42,"action":"press","key":"Control+Shift+E"}' --caller codex
node cli/browserAgent.ts call work page.input --args '{"tabId":42,"steps":[{"ref":"<editor ref>","action":"click"},{"action":"press","key":"ArrowDown","repeat":3},{"action":"wait","ms":200},{"action":"type","text":"Updated."}]}' --caller codex
node cli/browserAgent.ts call work page.capture --args '{"tabId":42,"format":"png","clip":{"x":0,"y":0,"width":800,"height":600}}' --out capture.png --caller codex
node cli/browserAgent.ts call work page.download --args '{"tabId":42,"url":"https://support.example/files/report.pdf"}' --out report.pdf --caller codex
```

Poll `page.accessStatus` while waiting; each call returns immediately. After denial or expiry, a new
request needs `"retry":true`. Passing `--out <file>.jpg`, `.jpeg` or `.png` writes the decoded image
file directly and prints only metadata (`viewport`, `image`, `scale`, `clip` when present) on stdout;
any other extension writes JSON containing `mimeType` and `dataUrl`. Lower `quality` or use a
smaller `clip` if an image exceeds the response cap. No image bytes are printed by the CLI.

`page.act` supports `click`, `fill` and `type` (with `text`), `select` (with `values`, an array of
option values), `check` (with `checked`), `press` (with `key`, such as `Control+a` or `Escape`),
`scroll` (with pixel offsets `x`/`y`), `hover` and `highlight` (with an optional `label`, at most 200
characters). `highlight` only shows the user an element: it scrolls it to the middle of the view and
draws an orange frame around it for 20 seconds, also on a disabled control, and a new highlight
replaces the previous one in that frame. `click` with `"newTab":true` works like Ctrl+click
on a link: the extension opens the link's http(s) address in a background tab next to the page and
returns its `newTabId`; the page itself stays where it is. It refuses an element that is not a link.
It needs only the Page control switch, not the Tabs tool. Each action targets one `ref`, one unique CSS
`selector`, `role` plus exact accessible `name`, `role` plus `query`, or a `query` alone (a unique,
case-insensitive part of the accessible name, value or placeholder). A ref identifies its frame; fallback locators
default to the top frame, or use a `frameId` from the last snapshot. Scrolling without a locator
scrolls the page. Native text editing and common keyboard defaults are emulated; synthetic pointer
events do not move the physical mouse or force CSS `:hover`.

`page.input` takes the same locators and `click` (optional `button` and `clickCount`), `hover`,
`type` and `fill` (with `text`), `press` (with `key`, such as `Escape`, `F2` or `Control+Shift+E`,
and optional `repeat` up to 100) and `scroll` (wheel offsets `x`/`y`), or a batch `steps` array
(up to 50 actions including `wait`). It checks that the real pointer reaches the element before it
presses, and refuses, naming what covers it, otherwise. `type` and `press` without a locator go to
the focused element, for example the caret a click placed in a document. A background tab draws no
animation frames, so many menus do not open there: the value then carries `hidden: true`, and
`"activate":true` brings the tab to the front of its window first. Where no element has a name,
such as the page body of an online word processor, `click` and `hover` take a point
`"at":{"x":…,"y":…}` in CSS pixels of the visible page, and the value names the element that was
clicked. `upload` with `--file` clicks a file input, or the control that opens one, with the
browser's file dialog intercepted and puts the files into that input, so no dialog appears.
`page.capture` supports JPEG or PNG and optional `clip` (`{x, y, width, height}`) without
needing the icon click, plus viewport size and image scale; passing `--out <file>.jpg` or `.png`
writes the decoded image file directly. `page.waitFor` waits up to 12 seconds for text or a control
to become visible or hidden. `page.read` accepts the same locators, or reads the top page without
one; fields give their current value, `nth` or `all:true` read one or every match of a locator,
`includeHidden:true` also reads elements that are not drawn, and an empty top page with frames
returns a `hint`. Its `limit` is 1 to 100,000 characters; `page.snapshot` accepts `limit` up to 1,000 and
optional `frameId`, `role`, `query`, `selector` and `includeRect` filters, reporting ARIA states
(`expanded`, `pressed`, `selected`), `placeholder` and optional element `rect`, while keeping the
last 4 snapshot generations per page URL.

## Install

Download the package for your system from the
[releases](https://github.com/ludekvodicka/BrowserAgentExtension/releases): `windows-x64` or
`macos-universal`. It holds the extension (`extension/`) and the native host binary. Neither needs
Node.js.

1. Unzip it.
2. Install from the unzipped folder:
   - Windows: `browser-agent-host.exe install`
   - macOS: `xattr -dr com.apple.quarantine .` and then `./browser-agent-host install`. The binary is
     not notarized, so macOS refuses to start a downloaded copy until the quarantine flag is removed.

   `install` copies the host and the `extension` folder to a per-user location and prints that
   folder as `extension`. The download can be deleted afterwards.
3. In each Brave or Chrome profile that should be reachable, open `brave://extensions` or
   `chrome://extensions`, turn on Developer mode, choose Load unpacked and select the `extension`
   folder that `install` printed.
4. Open the extension popup and click **Settings**. In **Profile and access** set a label (for
   example `work`) and turn on Agent access. Then turn on the tools the agent may use. The browser asks for site permissions for app
   tools; Page control requests them when you approve a site.

The popup then shows "Connected". If it shows "Not connected", run the `install`
command from step 2 again and reload the extension.

`browser-agent-host uninstall` removes the registration, the installed host and the installed
extension folder; remove the extension from each profile as well.

The fixed `key` in `extension/manifest.json` gives the extension the same ID in every profile, so one
registration serves all of them, and a reload keeps each profile's label and grants.

## Use it from an agent

The agent uses the `browser-agent` command line of a checkout of this repository. `register` installs
it as one bundled file, `browser-agent.mjs`, beside the native host (see
[What `install` changes](#what-install-changes)); give your agents that path. The copy does not
depend on the checkout, so a merge conflict in `package.json` or a half-done change in `cli/` cannot
stop their calls. The examples use `node cli/browserAgent.ts` in the checkout, which takes the same
commands:

```sh
node cli/browserAgent.ts list
node cli/browserAgent.ts call work appdata.slack.cookies --out <file> --caller <name>
node cli/browserAgent.ts call work meetings.web.googleMeet --caller manual
node cli/browserAgent.ts tabs --url support.example --caller manual
node cli/browserAgent.ts wait-access work --url https://support.example --timeout 300 --caller manual
```

`list` shows the profiles whose browser window runs, with their labels and tools. `call` names a
profile by its label, a tool and the caller, which appears in the request log, and returns a compact
profile header (`instanceId`, `label`, `extensionVersion`) with the result.

- A tool marked `sensitive` writes its value only into the `--out` file; the CLI never prints it.
- `--args '<json>'` passes the tool's arguments. For example, `appdata.gmail.reply` takes `body`, and
  either `replyAll: true` or `from: "<sender address>"` to answer that sender's latest message in a
  longer conversation. `--args-file <path>` reads the same JSON from a UTF-8 file and `--args -`
  from stdin, for text with line breaks or diacritics.
- `--file <path>`, repeatable, passes local files to a tool that accepts them (the Gmail draft and
  reply tools, and `page.input` with `upload`), at most 25 MB together.
- `--timeout <seconds>` (1 to 600) extends the request timeout of a `call`; tools that support user
  confirmation (`appdata.gmail.createFilter`, `appdata.gmail.updateFilter`) advertise their upper
  timeout automatically.
- `tabs` lists the page tabs of every connected profile, optionally only those whose URL contains
  `--url`. `wait-access` waits, with a bounded `--timeout`, until you approve a site (`--url`) or
  debug access (`--debug <reason>`).
- Exit codes: `0` success, `2` usage, `3` refusal with `{ "ok": false, "code", "message" }` on stdout
  and the line `<code>: <message>` on stderr.
  A refusal names its reason, for example `access_off` or `tool_denied`, so the agent can tell you
  which switch to turn on.

## Build from source

Requirements: Windows or macOS with Brave or Chrome, Node.js 24 or newer (the CLI runs as TypeScript
directly) and Rust (stable `cargo`) for the native host.

```sh
npm ci
npm run build
node cli/browserAgent.ts register
```

`npm run build` bundles the extension into `dist/extension` and the CLI into
`dist/cli/browser-agent.mjs`, and builds the host with `cargo build --release`. `register` runs
`browser-agent-host install --extension dist/extension` on that build: the extension is not copied,
and the install record names `dist/extension`. Then it copies `dist/cli/browser-agent.mjs` beside the
installed host. Then load `dist/extension` as in steps 3 and 4 above. Run `register` again after each
build, so the agents' CLI and the host match the build. With the
switch "Reload Browser Agent after a new build" on, `node cli/browserAgent.ts call <profile>
browser.extension.reload --caller <name>` loads a new extension build without the extensions page.

## How it works

The project has three parts that share one wire protocol (`shared/protocol.ts`):

| Part | Path | Role |
|---|---|---|
| Extension | `extension/`, built into `dist/extension` | Holds the tools, the permission gate, the popup, the settings page and the request log of each profile |
| Native host | `host/` (Rust) | Started by the browser once per profile; relays between the extension and a Windows named pipe or macOS Unix socket |
| CLI | `cli/browserAgent.ts`, installed as `browser-agent.mjs` beside the host | Lists connected profiles, calls a tool, registers the native host |

The browser starts the host when the extension connects, so nothing runs before the agent asks, and a
closed profile simply has no pipe. Design and reasons:
[docs/architecture/agent-channel.md](docs/architecture/agent-channel.md).

### What `install` changes

The browsers start a per-user copy of the host, so the downloaded or built binary can move, and a
rebuild never meets a binary a running browser holds.

- **Windows:** `%LOCALAPPDATA%\BrowserAgent\` (or `%TOOLING_DATA_ROOT%\browser-agent\` when that
  variable is set) receives `browser-agent-host.exe` and the host manifest, and
  `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.ludekvodicka.browser_agent` points at the
  manifest. Chrome and Brave both read that key. No admin rights are needed. A binary that a running
  host still holds is renamed to `browser-agent-host.<time>.old.exe`; a later `install` removes it
  once that host has exited.
- **macOS:** `~/.browser-agent/browser-agent-host`, and a manifest named
  `com.ludekvodicka.browser_agent.json` in both
  `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` and
  `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/`.

Beside the installed host, a release install also places the `extension` folder, and every install
writes `browser-agent.json` with `{ "extension": "<folder>" }`: the folder the profiles load. Other
local applications read it through the registered host manifest; Meeting Recorder shows it in its
Settings. `register` from a checkout also places the bundled CLI `browser-agent.mjs` there, written
under a temporary name and renamed, so a call that starts meanwhile runs the old or the new file.

The macOS host serves `~/.browser-agent/run/browser-agent-<instanceId>.sock`, with mode 0600 in a
directory with mode 0700; it closes and removes the socket on normal exit or SIGINT/SIGTERM. The
entire socket path must be shorter than 104 UTF-8 bytes. A longer home path is refused. An abrupt
kill leaves the socket file behind; the next host of that profile finds that the file refuses
connections, removes it and listens again.

A running profile keeps its old host until its native port reconnects. Reload the extension or
restart the browser to switch to a newly installed host. Each host process takes a few megabytes of
memory.

### Meeting tools

Enable the desired tools in the **Meetings** section of the settings page and allow their site permissions:

| Tool | Matching meeting tabs |
|---|---|
| `meetings.web.googleMeet` | HTTPS `meet.google.com`, path starting with a meeting code such as `/abc-defg-hij` or `/meet/abc-defg-hij` |
| `meetings.web.zoom` | HTTPS subdomains of `zoom.us`, path starting with `/wc/` |
| `meetings.web.teams` | HTTPS `teams.microsoft.com` or `teams.cloud.microsoft`, meeting/call routes in the path or fragment |

Each successful call returns `value: { meetings: [{ key, title, tabId, windowId, audible, lastAccessed }] }`.
The key is host plus path (also the fragment for Teams); query parameters are omitted. Key and title
are capped at 300 UTF-16 code units. No matching tabs means an empty array. These are URL candidates,
not proof that the user joined a call. Missing title, audible state or access time become `""`, `false`
and `0`; access time otherwise is milliseconds since the Unix epoch. Successful meeting calls do
not enter the request log; refusals still do. Each call makes one tab query, with no page
script, subscription or meeting timer.

### Other clients

Clients in other languages can use the same channel directly. Discover Windows pipes starting with
`browser-agent-` in `\\.\pipe\`, or macOS socket files in `~/.browser-agent/run/`; connect to each and
send `{"protocolVersion":4,"op":"describe"}` followed by LF. For a call send
`{"protocolVersion":4,"op":"call","tool":"meetings.web.googleMeet","caller":"meeting-recorder"}`
followed by LF. Each connection returns one UTF-8 JSON line; close the connection after reading it.
Discover and address each profile separately; do not assume labels are unique. The complete shapes,
limits, errors and Python client guidance are in
[Agent channel: client wire format](docs/architecture/agent-channel.md#client-wire-format).

## Add a tool

1. Create `extension/src/tools/<section>/<group>/<tool>.ts` implementing `BrowserTool`
   (`extension/src/tools/browserTool.ts`): an id `<section>.<group>.<name>`, a title, the host
   patterns it reads, `sensitive` when its value is a credential, and `run`. Set `quiet: true` to omit
   successful calls from the request log while keeping refusals. A tool that needs a
   script in the page from `document_start` lists it in `pageScripts`, built from a `*Hook.ts` beside it.
2. Register it in `extension/src/tools/toolRegistry.ts`, adding its section and group when new.
3. Add its host patterns to `optional_host_permissions` in `extension/manifest.json`.
4. Add tests in `extension/tests/`, then `npm run build` and reload the extension in each profile.

The dispatcher, the popup, the settings page and the CLI need no change: they read tools only through the registry data.

## Development

```sh
npm run typecheck
npm test
npm run build
cd host && cargo fmt --check && cargo clippy --all-targets && cargo test
```

`npm test` builds the host and drives the binary through stdin, stdout and a real pipe or socket.
`host/src/protocol.rs` repeats the rules of `shared/protocol.ts`; change both together.

The screenshots in `docs/images/` show the popup and the settings page of the release build with sample data.
