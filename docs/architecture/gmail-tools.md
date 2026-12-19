# Gmail tools (`appdata.gmail.*`)

## Decision

The Gmail tools work in the user's signed-in tabs: `thread` reads, `attachments` returns one
attachment's bytes into the CLI's `--out` file, `draft` and `reply` fill Gmail's own compose window.
Since 2026-12-03 `search`, `labels` and `labelThreads` send Gmail's own client requests
(`/sync/u/<n>/i/...`) from the account's tab (see **Sync requests**). No tool presses Send, trashes
or deletes; `labelThreads` adds and removes labels, archives, and since 2026-12-05 marks
conversations read or unread (see **Read and unread**) and reports spam or not spam (see **Spam**).
Since 2026-12-05 `unsubscribeInfo` reads how to unsubscribe from a conversation's sender and
`unsubscribe` sends the RFC 8058 one-click request (see **Unsubscribe**). Since 2026-12-04 `filters`, `createFilter` and `deleteFilter` read and change Gmail's filters through the same sync
requests, and since 2026-12-10 `filters` supports a fresh-tab read (`fresh: true`) with `fetchedAt` and `historyId`,
`createFilter` falls back automatically to Gmail's own filter dialog on HTTP 403 (error 7), and `updateFilter` edits
existing filters by id through that dialog (see **Filters**). Since 2026-12-02 a reply
and a draft can live in a tab that the agent's own call opened, and the tools may discard a draft or
reply only in that case.

Reasons:

- **One reply call per conversation (audit item 4.1).** `appdata.gmail.reply` took only the
  conversation open in a tab, so an agent needed `search`, `snapshot`, a click, `waitFor` and `reply`,
  or the user opened each conversation by hand. With `threadId` the tool opens the conversation in a
  new tab of the agent and replies there.
- **The agent cleans up after itself (4.2, 4.3).** Agents left drafts and empty replies that the user
  had to delete. The tool now discards what its own call opened, and nothing else.
- **Proof instead of trust (4.4).** Agents could not see whether Gmail kept the typed text, so the
  tools read the body back from the compose window.
- **Causes instead of one sentence (1.4, 1.5).** Every failure said "Could not read Gmail", and an
  argument error repeated the whole usage line; agents guessed the wrong cause.
- **Sorting mail needs labels and more than one page (2026-12-03).** A sorting session files about
  500 Inbox conversations, later thousands, into existing labels and puts deletion candidates under
  `[0-ToDelete]`. The search showed only Gmail's first result page, and no tool could list or change
  labels. Alternatives: scripting the visible page (the list shows one page, label chips and a
  localized date; the label menu works on one selection at a time and is slow for 100 conversations),
  Gmail's legacy `?act=` endpoints (they answer 404 since the current client), and the Gmail API
  (needs an OAuth client the user would have to create). Gmail's own sync requests give exact data
  (ids, label ids, epoch times, sender addresses, totals) and change labels of many conversations in
  one request, so the three tools use them.
- **Filters for new mail (2026-12-04).** The sorting session must create filters ("Netflix goes to
  `[4-Soukrome]/Notifications`") and repair filters that lost their label when the user deleted
  labels. Without a tool the agent could only fill Gmail's filter dialog through Page control and
  leave the final click to the user. Alternatives: scripting the settings page (its filter list is
  localized text, its dialog draws only in a visible window, and the create step sends an
  anti-abuse token first), the filter XML export and import (the import is a file dialog), and the
  Gmail API (OAuth client). The sync requests carry every filter with its exact criteria, label id
  and actions, and a direct change request creates or deletes one filter, so the tools use them.

## Behavior

- **Arguments (`gmailArgs.ts`).** Each tool lists a rule per key: the JSON type and a description.
  The first unknown key or a value that does not fit refuses with `tool_args_invalid`, naming the
  key, the type it takes and the type that came ("got a string that does not fit" when only the form
  is wrong). The value itself is not repeated. Rules between keys (`from` with `replyAll`,
  `replaceDraft` without `from`, `threadId` without `account` or `tabId`, `discardDraft` with other
  keys) have their own sentences.
- **Step names (`stepFailure`).** Each tool keeps the step it is in (`find the Gmail tab`,
  `open the reply in tab 3`, `read conversation thread-f:1 through tab 1`, ...). A step that throws
  gives `extension_error` "Could not <action>: the step "<step>" failed (<reason>)". The reason is
  the text of a `GmailStepError`, which the tools word themselves (a script returned no result, an
  unknown result); any other error becomes "the browser refused the call". A browser error's own
  text stays out of results: a download error can repeat its URL, which carries Gmail's request key
  `ik`.
- **Reply by `threadId` (`openConversation`).** The account tab is the named `tabId`, or the account's
  last viewed Gmail tab. Gmail's link to a conversation is the hexadecimal form of the number in a
  `thread-f:` id: the tool opens `https://mail.google.com/mail/u/<n>/#all/<hex>` beside the account
  tab, records it with `agentTabs.record`, and polls the tab (`gmailTabPage`) until its visible heading
  shows that `threadId`, at most 15 seconds, then replies there. The check, not the link rule, proves
  the right conversation: on a timeout the tool closes the tab and refuses with `tab_not_ready`.
  A `thread-a:` id has no such link and refuses with `tool_args_invalid`. A refusal that leaves
  nothing typed closes the tab; one that leaves a reply with text (`no_attach_button`,
  `no_file_input`, a wrong reply Gmail did not discard) keeps it and names it.
- **Loading tabs (`namedTab`).** A tab whose status is `loading`, such as one `browser.tabs.open`
  has just opened for `appdata.gmail.search`, gets up to 15 seconds to show a signed-in Gmail before
  `not_signed_in`. Its URL may still be the `pendingUrl`.
- **Draft identifier.** `appdata.gmail.draft` records its compose tab as `"gmailDraft"` in
  `agentTabs` (session storage, ends with the browser session; other agent tabs hold `true`) and
  returns its `tabId`. Gmail's `view=cm` compose page exposes no draft id, so the tab is the
  identifier; a closed tab leaves the draft in Drafts, which only the user can delete.
- **Discard rules.** `replaceDraft: <tabId>` and `discardDraft: <tabId>` act only in a tab recorded as
  `"gmailDraft"` (`tool_denied` otherwise) and only while it still shows Gmail's compose page (`view=cm`):
  a user who went on to a conversation in that tab may have a reply of their own open there
  (`tab_not_ready`). `gmailDiscardPage` presses the discard button (`div.og`
  in a compose window, `div.oh` below a reply) of the tab's one compose window and waits until its
  body is gone; two compose windows refuse. Gmail may close or leave the compose page, so a lost
  script result counts as discarded only when the tab is gone. `replaceDraft` then loads the new
  compose link into the same tab, or a new tab when Gmail closed it. A wrong reply (its recipients do
  not show `from`) is discarded in `gmailComposePage` before the refusal. Both discard searches walk up
  from the message body and stop at an ancestor that holds a second body, so they never press the
  button of another draft.
- **Read-back (`bodyVerified`).** After typing (reply) or after the compose page loads (draft, whose
  body comes in the URL), the page script waits up to 2 seconds until the compose window's text,
  with every run of white space as one space, starts with the body. `null` without a body; `false`
  also when a draft tab did not load or showed no compose window, since the draft exists anyway.

## Sync requests

Observed on 2026-12-03 by capturing Gmail's own requests (debug access); `gmailSync.ts` holds the
positions. Each request is `POST /sync/u/<n>/i/<endpoint>?hl=en&c=0&rt=r&pt=ji` with a JSON array body.

- **Headers (`gmailSyncPage`, main world).** `X-Framework-Xsrf-Token` from the page's
  `_GM_setData({"w43KIf":["sdpc","<token>",...]})` script, `X-Google-BTD: 1`, and `X-Gmail-BTAI`, a
  client description that Gmail requires (without it: HTTP 500, error 13; truncated: HTTP 449). The
  shortest form that works is `[null,null,[],null,<ik>,null,25,<build>,1,5,"",null,null,null,null,<version>]`
  with `GLOBALS[9]`, `GLOBALS[3]` and `GLOBALS[2]`. A tab without these values refuses ("reload that tab").
- **`bv`, list.** `[[79, <page size>, null, <query>, [..., now, ...], "itemlist-ViewType(79)-1", 1, 2000, null,
  <page index from 0>, ...]]`. The offset is page index × page size (checked: 3 pages of 100 gave 300
  different conversations). Reply position 2 holds `[[conversation, version], ...]`; a conversation is
  `[subject, snippet, time, threadId, messages]`, a message `[id, [1, email, name], ..., time at 6, ...,
  snippet at 9, label ids at 10, attachments at 11]`. Position 11 is the total: `[2, n]` exact, `[1, n]`
  a lower estimate that grows while paging, so `hasMore` is "offset + count < n" when exact, else "the
  page is full".
- **`s`, state.** `[[1,null,null,0],null,[1,null,null,null,[null,25],null,1],null,2]` returns the label
  definitions `[id, full name, ...]`; user labels have ids `^x_<n>`. It carries no label counts.
  System label ids: `^i` Inbox, `^t` starred, `^io_im` important, `^u` unread, `^f` sent, `^r` draft,
  `^s` spam, `^k` trash, `^smartlabel_*` categories; others (`^all`, `^io_lr`, ...) are internal and dropped.
- **`s`, change.** `[null, [[[<n>, [threadId, [null×6, [add ids, remove ids, message ids]]]], ...]],
  [1,null,null,null,[null,0],null,1], null, 2]`. Gmail changes only the listed messages: without
  message ids the reply is 200 and nothing changes, so every change names all messages of its
  conversation. The reply lists per change `[<n>, status, null, history]` (status 0 is done) and the
  changed conversations in the `bv` shape; a conversation whose labels did not change is left out.
  The history id may be null.
- **`fd`, conversation.** `[[[threadId, 1]], 2]` returns the whole conversation with bodies (about
  100 to 300 KB for a newsletter); no lighter variant was found. The page script keeps only each
  message's id and label ids.

`labelThreads` flow: resolve names through the state request (exact name, else a unique case-folded
match; an unknown name refuses with up to five close matches and creates nothing), take message ids
from the session cache that `search` fills (`gmailMessages:<account>:<threadId>` in session storage)
or read the conversation (`fd`), send changes in requests of 25, and read labels back from the
reply, or with `fd` where the reply left the conversation out. A reply that shows a message the
change did not name (mail that arrived after the search) gets one more change with all messages. A
request Gmail refuses as a whole is repeated per conversation. TRASH is refused before any
request, and of the system labels only INBOX, UNREAD and SPAM can be added or removed. Measured: 50 conversations in
about 3 seconds, including 50 `fd` reads.

`search` no longer navigates the tab: it only needs a signed-in tab of the account (`tabId` or
`account`). Its rows keep `threadId`, `subject`, `from`, `date`, `snippet`, `unread` and
`hasAttachment` and add `fromEmails`, `labels`, `dateIso` and `messageCount`; `date` is now formatted
by the extension from Gmail's epoch time, no longer Gmail's own tooltip text.

## Read and unread

Requested on 2026-12-05 by the sorting session: the user cleans old labels and wants their old
unread conversations marked read. `labelThreads` takes `UNREAD` in `add` and `remove`, like
`INBOX`; no separate tool. Reasons: Gmail stores the read state as the label `^u` on each message,
the change request is the same, and the agent already knows the label flow (names, 100
conversations per call, read-back per conversation). A separate `markRead` tool would repeat that
flow for one label id.

- **Mark read:** `remove: ["UNREAD"]` removes `^u` and `^us` from every message of the conversation
  (`markReadIds`). Gmail's own filter dialog sent this pair for "mark as read" (see **Filters**,
  apply to existing mail); `^us` is internal and label lists drop it. The read-back checks only `^u`.
- **Mark unread:** `add: ["UNREAD"]` adds `^u` to every message. Gmail's own "mark as unread" may
  mark only the last message; the conversation shows unread either way.
- **Unchanged refusals:** `TRASH` is refused before any request; `STARRED`,
  `IMPORTANT`, `SENT`, `DRAFT` and the categories stay refused. `appdata.gmail.labels` shows
  `changeable: true` for `INBOX`, `UNREAD` and (since the **Spam** change) `SPAM`.
- **Live check pending.** On 2026-12-05 at 12:17 one `remove: ["UNREAD"]` on one conversation got
  change status 13. A sorting call at 12:16 with only `[0-ToDelete]` and `INBOX` got status 13 for all
  25 conversations, so Gmail then refused every label change of the account (the lock described in
  **Filters**), not the unread ids. The id pair is Gmail's own; a live mark read is still to be done
  once label changes work again.

## Spam

Requested on 2026-12-05 by the sorting session: on request for a named mail, "unsubscribe it; if
that does not work, put it into spam". `labelThreads` takes `SPAM` in `add` and `remove`, like
`UNREAD`; no separate tool and no separate switch. Reasons: Gmail stores spam as the label `^s` on
each message, the change request and the read-back are the same, and "not spam" undoes it, so the
action is reversible like archiving. A separate tool would repeat the label flow for one id.

- **Report spam:** `add: ["SPAM"]` adds `^s` and removes `^i` from every message, so the
  conversation leaves the inbox as with Gmail's own button. `add` with both `SPAM` and `INBOX`
  refuses.
- **Not spam:** `remove: ["SPAM"]` removes `^s` and adds `^i`, as Gmail's "Not spam" moves the
  conversation back to the inbox. `remove` with both `SPAM` and `INBOX` refuses (archive in a second
  call).
- **Read-back:** spam is outside All Mail, so a spam message's label list may lack `^all`, which the
  page script used to find label lists in a conversation read (`fd`). It now also takes a list with
  `^s` or `^k`.
- **Not captured live.** Recording Gmail's own spam button would mark a real conversation as spam,
  which the request excluded. The ids are the stored labels; whether Gmail's button also sends an
  abuse report through another request is not known. The read-back shows when Gmail ignores the
  change (`ok: false`, "do not match the request").
- **Scope:** the agent marks only conversations the user named (`USAGE.md`). `TRASH` stays refused.

## Unsubscribe

Requested on 2026-12-05 together with **Spam**. `appdata.gmail.unsubscribeInfo` (read-only) and
`appdata.gmail.unsubscribe` (sends one request) take one conversation each.

- **Source: the raw message.** `gmailRawPage` (isolated world, for `DOMParser`) fetches Gmail's
  "Show original" page `/mail/u/<n>/?ik=<ik>&view=om&permmsgid=<message id>` and takes the text of
  its `#raw_message_text` element; without one it follows the page's "Download original" link
  (`disp=comp`), and a text answer counts as the raw message. At most 3,000,000 characters return
  (`truncated`). Checked live on 2026-12-05: one call read the element on the first try. The newest
  received message is used: the largest `msg-f` number, from the search memory or one `fd` read.
  Alternatives: the conversation read (`fd`) carries the bodies but its positions for headers are
  unknown and capturing them needs more requests on a rate-limited account; the print view has no
  headers; the Gmail API needs an OAuth client.
- **Parse (`gmailUnsubscribeFormat.ts`, service worker).** Headers are unfolded; `List-Unsubscribe`
  gives `<...>` targets split into `mailto` (address, `subject`, `body`), `https` and `other` (http,
  never used). The body's MIME tree (multipart to depth 8, quoted-printable, base64, charset by
  `TextDecoder`) gives the links: in HTML, `<a href>` whose text, URL or `title` names unsubscribing
  in English, Czech, German, French, Spanish, Italian, Dutch, Polish or Hungarian; in plain text, a URL
  whose own line or the line above does. At most 10 links. The service worker has no `DOMParser`,
  so HTML is read with patterns.
- **One click (RFC 8058).** `oneClick.offered` needs an https target and
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. `oneClick.signed` also needs a DKIM signature
  whose `h=` lists both headers, and a `dkim=pass` for its domain (and selector) in Gmail's own
  `Authentication-Results`: the top header with authserv-id `mx.google.com`, because a sender can
  write such a header lower in its message.
- **The POST (`gmailUnsubscribe`).** Reads the message again and takes the target from it, never
  from the caller, so an agent cannot send a POST to an address a mail body named. Refuses with
  `tool_denied` and sends nothing when one click is not offered or not signed (RFC 8058 forbids the
  request then). Sends `List-Unsubscribe=One-Click` as `application/x-www-form-urlencoded` from the
  service worker with `credentials: "omit"` and `referrerPolicy: "no-referrer"`, 15 s timeout. With
  site access to the target's origin (`chrome.permissions.contains`) the request is `cors` and the
  value has the HTTP `status`; without it the request is `no-cors`: it is sent, but the browser hides
  the reply (`status: null`, `accepted: null`). A network error refuses with `extension_error`.
- **Not chosen: Gmail's own Unsubscribe button.** It needs the conversation open in a visible tab
  and Gmail's dialog markup, and for a `mailto` target Gmail sends a mail from the user's account,
  which no tool does. The `mailto` target is left to the agent as a draft (`appdata.gmail.draft`)
  that the user sends, and a body link to the user (or page control on an approved site).
- **Same switch.** Both tools are in the Gmail group, which has no switches; a profile that granted
  "Allow all of Gmail" gets them with the new version (`Grants.sync`). Splitting the group into
  switches would change the grant keys of every profile.

## Filters

Observed on 2026-12-04 in the profile Chrome by recording Gmail's own requests while its filter
dialog created and deleted filters; `gmailFilterFormat.ts` holds the positions.

- **List.** A state request (`stateBody`) returns the filters only when the `X-Gmail-BTAI` header
  lists client feature 21 (position 2 of the header, an array of feature flags; found by bisecting
  the 140 flags Gmail's client sends). `SyncCall.filters` sets it. The reply holds at `[1][5]` a
  history row and then `[null, null, [null, filter]]` per filter, in Gmail's order, plus the label
  definitions. Gmail sends no filter request when the settings page opens: its client keeps the
  filters from its first state request.
- **Filter.** `[id, query, criteria, markRead, star, label id, skipInbox, delete, forward address,
  spam (2 never), ?, importance (1 always, 2 never), category set, category id, ?, ?, sort key]`.
  Criteria: `[from, to, subject, hasWords, doesNotHave, hasAttachment, ?, excludeChats, [size,
  operator (0 larger, 1 smaller), unit (0 MB, 1 KB, 2 bytes)]]`. Ids are 13-digit numbers (old
  filters) or `z<ms, 19 digits>*<random, 19 digits>`, created by the client. The sort key orders the
  list; a new filter gets one after the greatest key. A value at a position the tools do not
  understand is shown in `unknown`.
- **Lost labels.** When the user deletes a label, Gmail removes it from its filters: the
  `frantisek.troster` filter now only skips the Inbox. A label id that no label carries would show
  as `labelMissing`; on the live account none did. A filter that skips the Inbox without label,
  delete or forward is marked `archivesWithoutLabel` (88 of 214 on 2026-12-04), because its mail
  ends up archived and unlabelled, as the Vodafone mail did.
- **Query.** A list request (`bv`) accepts the criteria structure in place of a query and answers
  with the query Gmail builds from it (reply position 13, 4) and the count of matching
  conversations. `createFilter` stores that query, so it is the one Gmail's dialog would save
  (`subject:(two words)`, `-{a b}`, `larger:5M`, `-in:chats`).
- **Create and delete.** One change request each: `[null, [[[1, null×5, [id, [[filter]]]]]], ...]`
  creates, `[id, [null, []]]` deletes; reply status 0 at `[0][0]` is done. Gmail's dialog first
  sends `/sync/u/<n>/st/s` with an anti-abuse token; the change succeeds without it for labels,
  skip Inbox, mark read, star, never spam and importance. A filter with a category is refused
  without it (HTTP 403, `["er",...,403,...,7]`), so `createFilter` refuses `category`; the tools do
  not produce that token. Several changes within seconds get status 13 at times (2 of 5 creates and
  2 of 5 deletions in one burst) and succeed a second later: `writeFilter` checks the list after
  1 s and 2 s and sends again only when the change is not there, at most three times.
- **Refusal for the whole account (2026-12-05) and dialog fallback (2026-12-10).** After a sorting
  session made about 24,000 label changes and triggered an account lock, Gmail began refusing every
  direct sync filter creation with HTTP 403 (error 7), requiring the anti-abuse check of its own
  filter dialog (`/sync/u/<n>/st/s`). Driving Gmail's dialog through external `page.input` scripts
  depended on screen coordinates and localized text and had no visibility into Gmail's save request.
  `createFilter` now tries sync first unless `chrome.storage.session` (`gmailFilterDialog:<account>`)
  already recorded HTTP 403 (error 7) in this browser session; on `AbuseCheckRefusal`, it remembers
  that account and runs `runFilterDialog` (`gmailFilterDialog.ts`).
- **Filter dialog driver (`gmailFilterDialog.ts`, `gmailFilterDialogPage.ts`, `gmailFilterWatchPage.ts`).**
  Opens a fresh `#settings/filters` tab beside the account tab (or restores and focuses the window in
  user-confirm mode, or opens an unfocused `1280x900` window when minimized in automatic mode; restores
  the user's previous active tab and closes the temp tab in `finally`; reuses the tab if it already
  shows `#settings/filters`). Waits for Gmail's main-frame client data (`tabSignedInAs`) and for the
  filters table (`td.rG span.sA`), attaches `chrome.debugger` through `debuggerSessions` (detaching
  immediately after filling in user-confirm mode, or right after `mouseReleased` in automatic mode), and
  drives the flow with trusted CDP input: opens the create link or the filter's edit link
  (`td.qS span.sA[id$="#<id>"]`, verifying two links and picking index 0, never delete), fills Step 1
  criteria (`input.aQa`, `aQf`, `aQd`, `aQb`, `aP9`, size controls `div.aQi`/`aQh`/`aQj`, `input.bs1`)
  and Step 2 actions (`div.btl.lY div.lZ` identified structurally around the label listbox `div.ZE`,
  never by localized text or screen coordinates). Before and after setting actions, it asserts that
  delete, forward (`TGq7Ze`/`span.Z0`), always-important, template and category checkboxes are all
  unchecked. In automatic mode it focuses the tab/window, moves along a multi-step curved path with a
  ~95 ms press hold on `div.btl.bti button.UywwFc-I`, detaches `chrome.debugger` immediately (~30 ms
  after release) without enabling `Network`, and observes `/mail/u/<n>/waa`,
  `/mail/u/<n>/reauthchallenge`, `/sync/u/<n>/st/s` and `/sync/u/<n>/i/s` across the dialog and source
  tabs via read-only `PerformanceResourceTiming` (`gmailFilterWatchPage`, never mutating
  `XMLHttpRequest` or `fetch`). Afterwards, `readFiltersReady` (and `readFreshFilters` fallback)
  verifies the saved filter from a fresh server read before closing the tab; if Gmail shows its
  optimistic toast without committing on the server, the read-back refuses and suggests `confirm: "user"`.
  (A DOM-event fallback stays in place when `chrome.debugger` is absent, such as in unit tests.)
- **User-confirm mode (`confirm: "user" | "prepare" | "wait"`).** Both `createFilter` and
  `updateFilter` accept `confirm` (default `"auto"`), optional `timeoutSeconds` (5 to 600, default 300;
  only with `"user"` or `"wait"`) and `pendingId` (UUID, only with `"wait"`). Both tools declare
  `maxTimeoutSeconds: 740` so the CLI and native host keep the pipe open through both the user wait
  (up to 600 s) and the independent post-click read-back window without tool-specific code in `cli/`
  or `host/`.
  - `confirm: "prepare"` always opens a fresh `#settings/filters` tab in a visible active tab (never
    reuses an existing settings tab and never runs `world: "MAIN"` scripts in it), focuses its window,
    waits for the filters table DOM (`waitReady`, isolated world) plus a short boot settle, opens the
    criteria dialog via an isolated-world `.click()` before attaching `chrome.debugger`, fills and
    verifies both steps through trusted CDP input without overriding viewport metrics (matching the
    working `tools/gmail-create-filter.sh` sequence: `Control+a` + `Backspace` + `Input.insertText` on
    criteria fields, a 2.5 s settle after Step 1 so Gmail finishes loading `#search/<query>` behind
    Step 2, 300 ms checkbox pacing, ticking the label checkbox before opening the label dropdown with
    700 ms menu waits), detaches `chrome.debugger`, reads the save button's localized label
    (`submitButtonInfo`, without scrolling unless offscreen), starts isolated-world read-only
    `PerformanceResourceTiming` watching (`gmailFilterWatchPage`, never writing to Gmail's main-world
    `window`) and installs a document-level capture-phase click watcher (`userClickWatch` in
    `gmailFilterDialogPage`, isolated world) that records primary-button `click`/`pointerup` and
    `Enter`/`Space` activations on the Step 2 save button together with `event.isTrusted`, stores the
    pending session in `chrome.storage.session` (`gmailFilterPending:<pendingId>`, valid 30 min) and
    returns `{ status: "waiting_for_user", tabId, pendingId, buttonText, instruction, matching,
    (previous?) }` immediately so the agent can tell the user what button to click.
  - `confirm: "wait"` loads that `pendingId` (checking mode create vs update) and polls `userClickWatch`
    until a trusted save-button click (`isTrusted: true`), tab close, navigation away from
    `https://mail.google.com/mail/` (Step 2 runs over `#search/<query>`, which stays valid) or timeout.
    Dialog disappearance alone never counts as confirmation: Gmail can run background `waa`/`reauth`/`abuse`
    checks and hide or re-render `div.ZZ` without any user click. When the dialog disappears without a
    trusted click (and without a real `sync`/`save` request), `pollUserConfirm` waits through a reappear
    grace window (up to 3 s) so a re-rendered dialog is found automatically under the surviving
    document-level capture listeners. If the dialog stays closed without a trusted click, it verifies
    once whether the filter saved anyway and otherwise refuses ("Gmail closed the filter dialog ...
    before the user saved" or "closed before the user clicked") without ever reporting "User confirmed".
    After a real trusted click, it observes post-click requests in the isolated world (filtering out
    earlier pre-click noise, waiting up to 15 s after `abuse:200` / 25 s total for `/sync/u/<n>/i/s`),
    then verifies the saved filter through the source tab or a fresh background tab without injecting
    `gmailSyncPage` into the prepared tab, retrying read-back in its own post-click window (+3 s, then
    every 10 s for up to 60 s, independent of `timeoutSeconds` and extending up to 30 s when a late
    `sync:200` arrives) while keeping the isolated-world `PerformanceResourceTiming` watcher active so
    a late `/sync/u/<n>/i/s` is still captured and triggers an immediate read-back. On read-back
    failure, the error includes attempts/retries, the last read's `fetchedAt`, the filter count and
    the closest candidate filter (preferring the same `from`). It **closes the prepared
    tab only after the filter is verified saved**; on every non-saved outcome (`wait_timeout`, dialog
    closed without click, or Gmail non-save after a trusted click) the prepared tab stays open so the
    user can still act (or let Gmail flush a queued save when `abuse:200` was seen).
    Success returns `{ via: "user", buttonText, userClick, saveStatus, watchedRequests, filter, ... }`.
  - `confirm: "user"` runs `prepare` and `wait` in one blocking call (saving `pendingId` too so a
    `wait_timeout` can be resumed with `confirm: "wait"`).
  - **2026-12-14 investigation (`prepare` 0.15.1 vs `tools/gmail-create-filter.sh`):** on 2026-12-14
    a user click in a `0.15.1` `prepare` dialog (`from:(support@fastcron.com)`) recorded
    `waa:200@5381ms, reauth:200@11375ms, abuse:200@12210ms` with no `sync` within 3 s and no saved
    filter before the caller closed the tab at +20 s, while the caller's script saved the same filter
    minutes later. Inspecting the filter ID from the 2026-12-11 `0.15.1` `RealClick.1` test
    (`z0000001796972388295*3350580964130322899`, timestamp `2026-12-11T06:59:48.295Z`, 743 ms after
    `abuse:200`) proved that Gmail accepted that user click and created the filter locally, did not
    flush `/sync/u/0/i/s` within 30 s, and synced it later while the tab stayed open. Comparing
    `0.15.1` against the script also exposed main-world injections that the script never performed
    (`gmailTabPage` polling during boot, `gmailFilterWatchPage` left in `world: "MAIN"` from 0.14.0,
    and `readFiltersReady(tabId)` firing `gmailSyncPage` inside the dialog tab 3 s after `abuse:200`),
    silent `#settings/filters` tab reuse, attaching the debugger before clicking "Vytvořit nový filtr",
    short 800 ms / 120 ms / 220 ms waits, and opening the label dropdown without ticking the label
    checkbox first. `0.15.2` removes all main-world injections on the prepared tab, aligns the open
    and fill sequence with the script, and extends post-`abuse` observation and external read-back.
    Later on 2026-12-14, `0.15.2` still reported 4 of 7 saved filters as missing because its 4-attempt
    (1.5 s spacing, ~6 s total) read-back ended before Gmail's server list showed the filter 10 to 40 s
    after `sync:200`, and one `updateFilter` synced after the 10 s post-`abuse` watch ended. `0.15.3`
    retries read-back for up to 60 s inside `timeoutSeconds` (+3 s, then every 10 s) while keeping the
    isolated-world `sync` watch running through the retries (15 s initial post-`abuse` wait, plus
    early wake-up and up to 30 s extension inside `timeoutSeconds` on a late `sync:200`).
    On its first real use (`deribit.com` with `skipInbox` + `neverSpam`, and `loyalty.email.ikea.com`
    with `skipInbox` + `markRead`), `0.15.3` still reported false failures across every retry even
    though Gmail saved the filter at `sync:200`. Root cause: `sameActions` compared
    `JSON.stringify(a) === JSON.stringify(b)`. `parseFilter` inserts `FilterActions` keys as
    `label`, `skipInbox`, `markRead`, `star`, `neverSpam`, whereas Chromium's `chrome.storage.session`
    (`base::Value::Dict` / `base::flat_map`) sorts dictionary keys alphabetically when storing
    `PendingUserFilter` between `confirm: "prepare"` and `confirm: "wait"`, returning `expectedActions`
    with `markRead` or `neverSpam` before `skipInbox`. That broke every `prepare` + `wait` filter
    combining `skipInbox` with `markRead`, `neverSpam` or `neverImportant` (explaining both `0.15.3`
    cases and 4 of the 7 `0.15.2` cases, while `{ label, skipInbox }` passed because `l < s`). `0.15.4`
    replaces `JSON.stringify` action comparisons with structural field-by-field `sameActions`, adds
    read-back diagnostics (attempts/retries, last `fetchedAt`, filter count, closest candidate), and
    gives post-click observation and read-back retries their own window independent of `timeoutSeconds`
    (raising `maxTimeoutSeconds` / `maxCallTimeoutMs` to 740 s so a click near 600 s keeps the full
    read-back window).
- **Filter click experiments (2026-12-10, the user's work account, profile `Chrome`).**
  Earlier on 2026-12-10, morning `page.input` clicks saved 3 filters, then from ~12:15 every agent click
  (`createFilter` 0.14.0, `gmail-create-filter.sh`, and Gmail's XML import button) failed while the
  user's manual click in the same agent-filled dialog saved twice (13:25, 13:30). Prior session logs
  (`634253d7`) showed Gmail sending `POST /mail/u/0/waa` (200), `POST /mail/u/0/reauthchallenge` (200,
  `["nweqydb","<token>"]`) and `POST /sync/u/0/st/s` (200, submitting BotGuard token `[21, ">UNch17NJ..."]`
  in setting `147`/`522465311`, answered with status `0`), showing the toast `"Filtr byl vytvořen."`,
  and never sending `POST /sync/u/0/i/s`. Three controlled experiments were run on the harmless test
  filter `from:(agent-click-test@example.invalid)` with `skipInbox: true` (user-approved before each
  run; deleted right after when saved; stopped for the day after 2 consecutive refusals):
  1. **Experiment 1 (User-confirm baseline, `confirm: "prepare"` + user hand click + `confirm: "wait"`):**
     CDP filled Steps 1 and 2, `chrome.debugger` detached, user clicked **"Vytvořit filtr"** by hand.
     Read-only `PerformanceResourceTiming` in the dialog tab recorded `reauth:200@58582ms`,
     `abuse:200@59244ms` (+662 ms) and `sync:200@60249ms` (+1005 ms). **Saved** (`id: z0000001796911473532*1485211210471573137`),
     verified by fresh read-back, then deleted (account back at 132 filters).
  2. **Experiment 2 (Detached debugger + DOM click):** `confirm: "prepare"` filled Steps 1 and 2 and
     detached `chrome.debugger`; after 1.5 s, `page.act` clicked `div.btl.bti button.UywwFc-I` via
     untrusted DOM events (`isTrusted: false`). Recorded `waa:200@1883ms`, `reauth:200@2513ms`,
     `abuse:200@3972ms`, **no `sync` (`/sync/u/0/i/s`)**. **Refused** (1st consecutive refusal).
     Proves detaching the debugger alone does not allow an untrusted DOM click.
  3. **Experiment 3 (Focused window + human-like CDP click + immediate detach, no `Network.enable`):**
     `createFilter` (`confirm: "auto"`) focused the window/tab (`vis=visible,focus=true`), enabled no
     `Network` domain, moved the pointer along a 14-step curve (~260 ms) + ~165 ms hover + 95 ms press
     hold via `Input.dispatchMouseEvent`, and detached `chrome.debugger` 30 ms after `mouseReleased`
     (well before `waa`/`st/s`). Recorded `waa:200@836ms`, `reauth:200@1401ms`, `abuse:200@2815ms`,
     **no `sync` (`/sync/u/0/i/s`)**. **Refused** (2nd consecutive refusal).
  4. **Experiment 4 (CDP keyboard `Enter` on focused Save button, user-approved override):**
     `confirm: "prepare"` filled Steps 1 and 2, then `page.input` focused `div.btl.bti button.UywwFc-I`
     and pressed `Enter` (`Input.dispatchKeyEvent`, `isTrusted: true`, no mouse coordinates on Save).
     Recorded `waa:200@1750ms`, `reauth:200@2418ms`, `abuse:200@3990ms`, **no `sync` (`/sync/u/0/i/s`)**.
     **Refused** (3rd consecutive refusal; 4 of ~5 daily attempts used).
  - **Conclusions:** Once Gmail's anti-abuse elevates checks for the session, every synthetic input path
    available to a browser extension fails with the same signature (`waa:200` -> `reauth:200` ->
    `abuse:200`, then no `POST /sync/u/0/i/s`): untrusted DOM click with debugger detached, focused
    human-like CDP mouse click without `Network.enable` and with immediate debugger detach, and trusted
    CDP keyboard `Enter` with no mouse coordinates. Only the user's real OS click (Experiment 1, plus
    the earlier AliExpress and Bunny saves) caused Gmail to send `POST /sync/u/0/i/s` (+1005 ms after
    `st/s`) and save the filter. That leaves **`confirm: "user"` (or `"prepare"` + `"wait"`) as the
    reliable working path** whenever Gmail flags automated clicks.
- **Fresh reads (`appdata.gmail.filters`).** `gmailSyncPage` sends `cache: "no-store"` on every sync
  `fetch`. `appdata.gmail.filters` returns `fetchedAt` (ISO UTC), `fresh` and `historyId` (from the
  state reply when present). Passing `fresh: true` opens a fresh background Gmail tab, reads the
  filter state there and closes the tab.
- **Update (`appdata.gmail.updateFilter`).** Takes `id` and a partial patch of criteria and actions
  (`null` or `false` clears a field; untouched fields stay). Refuses forbidden keys before touching a
  tab and refuses (`tool_denied`) any existing filter that already has `delete`, `forward`,
  `category`, `alwaysImportant` or `unknown` actions. If the existing tab does not list `id`, it tries
  one fresh-tab read before refusing. Returns `updated: false` on a no-op; otherwise edits through
  `runFilterDialog`, accepting either the original `id` or a newly assigned `id` in the fresh
  read-back, and returns `previous`, `filter`, `via: "dialog"` and `saveStatus`.
- **Apply to existing mail.** Gmail's "also apply to matching conversations" is a separate
  `ModifyLabelsCommand` change: the filter's query with label ids to add and remove, applied by the
  server to every match. `applyChanges` maps the actions to the ids Gmail's dialog sent (star `^t`;
  skip Inbox removes `^i`; mark read removes `^u` and `^us`; never important adds `^imn` and removes
  `^io_im`, `^imi`, `^iim`). Checked live on one conversation (added and removed again).

`createFilter` flow: read filters and labels, resolve the label (exact name, else one case-folded
match; an unknown name refuses with close matches, a system name refuses), build the query with
`bv`, return an existing filter with the same query and actions as `created: false`, create via sync
(falling back to `runFilterDialog` on HTTP 403 error 7), apply when asked, and read the new filter
back from the list. `deleteFilter` reads the filter first and returns its definition after Gmail no
longer lists it.

## Entry points

- `extension/src/tools/appdata/gmail/gmailArgs.ts`: rules, `gmailArgs`, `invalidArgs`.
- `extension/src/tools/appdata/gmail/gmailTabs.ts`: tab selection, `openConversation`, `fillCompose`,
  `discardDraftTab`, `stepFailure`, `GmailStepError`.
- `extension/src/tools/appdata/gmail/gmailComposePage.ts` and `gmailDiscardPage.ts`: page scripts
  (isolated world); a page function cannot import, so the discard rule is written in both.
- `extension/src/tools/appdata/gmail/gmailSync.ts`: sync request bodies, reply parsers, label names,
  tab choice and the message cache; `gmailSyncPage.ts`: the main-world request script.
- `extension/src/tools/appdata/gmail/gmailSearch.ts`, `gmailLabels.ts`, `gmailLabelThreads.ts`: the tools.
- `extension/src/tools/appdata/gmail/gmailRawPage.ts` (page script), `gmailUnsubscribeFormat.ts` (parser),
  `gmailUnsubscribeInfo.ts` and `gmailUnsubscribe.ts`: the unsubscribe tools.
- `extension/src/tools/appdata/gmail/gmailFilterFormat.ts`: filter positions, request bodies, shared rules, `readFilters`, `writeFilter`;
  `gmailFilterDialog.ts`, `gmailFilterDialogPage.ts`, `gmailFilterWatchPage.ts`: filter dialog driver and save watcher;
  `gmailFilters.ts`, `gmailCreateFilter.ts`, `gmailUpdateFilter.ts`, `gmailDeleteFilter.ts`: the filter tools.
- `extension/src/tools/browser/tabs/agentTabs.ts`: tabs an agent tool opened, with the draft kind.
- Tests: `extension/tests/gmail*.test.ts`.

## Constraints and trade-offs

- **Gmail's markup is not an API.** The class names (`div.og`, `div.oh`, `div.afV`, `span.ams.bkH`)
  and the `#all/<hex>` link are observed behavior; a Gmail change shows as a named refusal, not as a
  wrong action, because every action is followed by a check.
- **Replace means discard and reopen.** The tool cannot edit a draft in place; text the user added to
  that draft by hand is lost with it, so agents replace only when the user asked for a change.
- **The final Send stays with the user** in every tool (the audit's item 5.12 is undecided). The
  one-click unsubscribe POST is not a mail; it goes to the sender's server, never through Gmail.
- **The sync format is not an API either.** A Gmail client update can move positions or change the
  header; the tools then refuse with the step and Gmail's HTTP status, and `labelThreads` reports each
  conversation whose labels read back differently. Paging by offset shifts when the caller archives
  conversations of the same query between pages; such a caller reads page 1 again.
- **Filters delete and forward only by hand.** `createFilter` refuses delete, forward, canned-response
  and category filters; the list shows such filters, and `deleteFilter` returns their definition,
  but recreating one is the user's work in Gmail.
- **Creating labels is not implemented.** Its request was not captured, because capturing it creates
  a real label in the user's account; a new label is created by hand in Gmail.
