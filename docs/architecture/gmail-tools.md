# Gmail tools (`appdata.gmail.*`)

## Decision

The Gmail tools script Gmail's own page in the user's signed-in tabs: `search` and `thread` read,
`attachments` returns one attachment's bytes into the CLI's `--out` file, `draft` and `reply` fill Gmail's own
compose window. No tool presses Send, labels or deletes mail. Since 2026-12-02 a reply and a draft
can live in a tab that the agent's own call opened, and the tools may discard a draft or reply only
in that case.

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

## Entry points

- `extension/src/tools/appdata/gmail/gmailArgs.ts`: rules, `gmailArgs`, `invalidArgs`.
- `extension/src/tools/appdata/gmail/gmailTabs.ts`: tab selection, `openConversation`, `fillCompose`,
  `discardDraftTab`, `stepFailure`, `GmailStepError`.
- `extension/src/tools/appdata/gmail/gmailComposePage.ts` and `gmailDiscardPage.ts`: page scripts
  (isolated world); a page function cannot import, so the discard rule is written in both.
- `extension/src/tools/browser/tabs/agentTabs.ts`: tabs an agent tool opened, with the draft kind.
- Tests: `extension/tests/gmail*.test.ts`.

## Constraints and trade-offs

- **Gmail's markup is not an API.** The class names (`div.og`, `div.oh`, `div.afV`, `span.ams.bkH`)
  and the `#all/<hex>` link are observed behavior; a Gmail change shows as a named refusal, not as a
  wrong action, because every action is followed by a check.
- **Replace means discard and reopen.** The tool cannot edit a draft in place; text the user added to
  that draft by hand is lost with it, so agents replace only when the user asked for a change.
- **The final Send stays with the user** in every tool (the audit's item 5.12 is undecided).
