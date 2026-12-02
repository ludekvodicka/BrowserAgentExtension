# Outlook tools (`appdata.outlook.*`)

## Decision

The four Outlook tools call the Outlook REST API v2.0 from a main-world function in an open
`outlook.cloud.microsoft` tab, with the authorization the page itself last sent (`outlookHook.ts`).
They do not click Outlook's interface and do not use `chrome.downloads`.

| Tool | Does | Sensitive | Files |
|---|---|---|---|
| `appdata.outlook.mail` | Reads folders, messages, the open message and attachment lists | no | no |
| `appdata.outlook.draft` | Creates one new message in Drafts | no | `--file` |
| `appdata.outlook.reply` | Creates one reply or reply-all draft | no | `--file` |
| `appdata.outlook.attachment` | Returns one attachment's bytes into `--out` | yes | no |

Reasons:

- **The API, not the interface.** Agents that worked through `page.input` needed nine screenshots
  for one reply, Outlook's `compose?` deep link ignored `cc`, and a second draft appeared beside the
  user's own. `createreply` and `createreplyall` give Outlook's own reply draft, with the quoted
  message, recipients and `RE:` subject, in one request.
- **No send path.** The token Outlook holds can send mail. The final Send stays with the user in
  every tool, so the tools build only the paths below and the page function
  (`outlookMailPage.ts`) refuses every other method and path before it fetches: `GET` under
  `/me/mailfolders` or `/me/messages`, `POST` to `/me/messages` (new draft), to
  `/me/messages/<id>/createreply`, `createreplyall` or `attachments`, and `PATCH` of
  `/me/messages/<id>`. `/send`, `/reply`, `/replyall`, `/forward` and `/sendmail` send at once on
  Outlook's side and match none of these. An id segment allows only REST id characters and the
  encoded `=` and `+`.
- **Attachments without the Save dialog.** `chrome.downloads` follows the profile's "Ask where to
  save" setting, which Brave turns on by default, so a download can wait on a native dialog. The
  attachment tool reads `ContentBytes` through the API and returns them as the response file that
  `page.download` also uses ([page-download.md](./page-download.md)); the CLI writes them to `--out`.
- **One group.** All four tools are in the `outlook` group, so the group's **Allow all** on the
  settings page covers them. They list the same hook (`outlookPageScripts`); `PageScripts` registers a
  script that several enabled tools share once.

## Behavior

- **Tab choice.** `outlookTabs` lists the Outlook tabs that are not discarded: tabs whose path starts
  with `/mail` first, then the others (calendar, people), each the most recently used first. With
  `tabId` only that tab counts; another id refuses with `tab_missing`. `outlookFirst` runs the
  request in each tab in that order and answers from the first with a fresh session. A tab without
  the hook gets it injected and the next tab is tried. When no tab answers, `tab_not_ready` names
  every tab tried, by id and title, and asks the user to open a message in the first one. The value
  of every tool carries the `tabId` it used. Later requests of the same call go to that tab.
- **Mail arguments.** `{method, params, tabId}`. A key other than these refuses with a message that
  names the key, says it belongs inside `params`, and shows
  `{"method":"messages.list","params":{"folder":"inbox","top":20}}` with every method.
- **The open message (`messages.open`).** No `params`. The tool takes the tab `tabId` names, else
  the most recently used Outlook tab whose address names a message: `/id/<id>` or `/read/<id>` in
  the path, or `ItemID=` in an old deep link. The address carries the id in EWS form; the tool
  decodes it and converts it to the REST form (`/` to `-`, `+` to `_`). An id that starts with
  `AAQk` or `AQQk` is a conversation (Outlook's conversation view): the tool reads up to 25 messages
  with `ConversationId eq '<id>'` and sorts them newest first itself, because Outlook refuses
  `$orderby` beside that filter, and leaves out the user's unsent drafts (`IsDraft`). Another id is
  read as one message. The body is `{value: [...]}`,
  newest first, with full plain-text bodies. Without such a tab the tool refuses with
  `tab_not_ready`.
- **Attachment list.** `attachments.list` with `params.id` returns `Id`, `Name`, `ContentType`,
  `Size` and `IsInline` of each attachment, without content.
- **Draft.** `{to, cc, bcc, subject, body, tabId}`, all optional; recipients are arrays of up to 50
  addresses, the subject one line, the body plain text. One `POST /me/messages` creates the draft
  (`Body.ContentType` `Text`), then one `POST .../attachments` per `--file` adds a
  `FileAttachment`. The value is `{tabId, id, webLink, to, cc, bcc, subject, bodyLength, attached}`.
- **Reply.** `{id, tabId, body, replyAll}`, all optional. Without `id` the tool answers the newest
  message of the message or conversation open in Outlook, as `messages.open` finds it, that the user
  received: a conversation filter covers every folder, so it also returns the user's own sent replies.
  The tool reads the Id of the well-known `sentitems` folder and skips messages whose
  `ParentFolderId` is that folder; with none left it refuses with `tab_not_ready` and asks for the
  message id. It creates the
  reply draft with `createreply` or `createreplyall` and asks for the HTML body. With `body` it writes
  the text, HTML-escaped and one `<div>` per line, directly after the `<body>` tag of Outlook's draft,
  above the quote, with one `PATCH`. Then it adds the files. The value is
  `{tabId, id, inReplyTo, replyAll, webLink, subject, to, cc, bodyLength, attached}`.
- **One draft per call.** Draft and reply check every argument and every file size before the first
  write. When a step fails after Outlook created the draft (the reply text or an attachment), the
  tool refuses with `extension_error`, names the draft id and says not to repeat the call, because a
  repeat would create a second draft. The host ends a call after 30 seconds while the extension goes
  on, so an `extension_timeout` can also follow a created draft: USAGE.md tells the agent to list
  Drafts before any retry. A refusal before the draft exists (HTTP 400 or 404) is
  `tool_args_invalid` with Outlook's error code only, never its message text.
- **Attachment download.** `{messageId, id, tabId}` and `--out`. A first `GET` with
  `$select=Name,ContentType,Size` checks that the attachment is a `FileAttachment` (an attached
  message or a cloud link refuses with `tool_args_invalid`) and that `Size` is within 25 MiB
  (`result_too_large`), so a large file never enters the page. A second `GET` reads `ContentBytes`;
  the decoded size is checked again. The value is `{tabId, messageId, id, name, contentType, bytes}`.
- **Credentials.** The token stays in the tab; a response that contains it is discarded in the page
  (`extension_error`). Mail content is untrusted data; no tool value carries a token.

## Entry points

| Area | File |
|---|---|
| Tab order, multi-tab request, open-message id, shared paths | `extension/src/tools/appdata/outlook/outlookTabs.ts` |
| Main-world request and its method and path check | `extension/src/tools/appdata/outlook/outlookMailPage.ts` |
| Authorization hook | `extension/src/tools/appdata/outlook/outlookHook.ts` |
| Read methods and argument message | `extension/src/tools/appdata/outlook/outlookMail.ts` |
| Draft and reply bodies, attachments, one-draft failure | `extension/src/tools/appdata/outlook/outlookCompose.ts`, `outlookDraft.ts`, `outlookReply.ts` |
| Attachment download | `extension/src/tools/appdata/outlook/outlookAttachment.ts` |
| Shared hook registered once | `extension/src/pageScripts.ts` |
| Tests | `extension/tests/outlookMail.test.ts`, `extension/tests/outlookDraft.test.ts`, `extension/tests/outlookFake.ts`, `extension/tests/pageScripts.test.ts` |

## Constraints and trade-offs

- **Unverified against live Outlook.** The id form in Outlook's address, the `AAQk` conversation
  prefix, `createreply` with an empty JSON body, `@odata.type` beside `$select` on one attachment,
  and the cause of the old `tab_not_ready` (the first Outlook tab being Calendar) come from the API
  documentation and session transcripts, not from a live run. The first live run checks them.
- **3 MB per attached file.** One attachment request takes about 4 MB of JSON; larger files need
  Outlook's upload sessions, which the tools do not use. A larger `--file` refuses before any write
  and the user attaches it by hand.
- **Reply text placement.** The text goes after Outlook's `<body>` tag. Outlook's own signature, when
  it adds one to reply drafts, stays where Outlook put it.
- **Open conversation.** Up to 25 messages of a conversation are read, in the order Outlook returns
  for the filter, then sorted by `ReceivedDateTime`. In a longer conversation messages can be missing,
  the newest one included; pass the message `id` to `appdata.outlook.reply` in that case.
