# Trusted input for Page control

## Decision

Page control has two input paths. `page.act` dispatches DOM events from an injected script; the
browser marks them `isTrusted=false`. `page.input` sends mouse and keyboard input through
`chrome.debugger` and the CDP `Input` domain (`Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`,
`Input.insertText`); the browser treats it like a person's input (`isTrusted=true`, user activation).
`page.capture` takes a screenshot through CDP `Page.captureScreenshot`, so it needs no `activeTab`
click on the toolbar icon.

Reasons:

- **Editors and menu libraries ignore untrusted events.** Live in Word Online (cross-origin editor
  frame), `page.act click` on the Track Changes menu button set `aria-expanded="true"`, but the
  Fluent UI flyout never rendered; `press Enter` and `Escape` also had no effect. Only trusted
  input reaches such sites, and that is what a person uses.
- **CDP input is generic.** The tools hold no site-specific code: the same click, key or text works
  on every site, so no branch on a product name enters the page tools.
- **The agent must check its own work.** `page.screenshot` needs the user to click the extension icon
  on the tab (`activeTab`), which an unattended agent cannot do. The debugger already attached for
  input can capture the page.
- **The `debugger` permission was already required** by `debug.evaluate`, so the manifest and the
  install prompt do not change.

## Separate switch

The trusted tools have their own switch in the Page control section of the settings page, **Allow real mouse, keyboard and
screenshots on approved sites**, off by default, beside **Allow page control on approved sites**.
Both read the same approved sites. Reasons for a second switch instead of one:

- **Visible side effect:** attaching the debugger makes the browser show "Browser Agent started
  debugging this browser" above the pages, and that bar resizes them while it shows.
- **More power than DOM mode:** trusted input carries user activation, so a page lets it open
  popups and file choosers, paste from the clipboard, start downloads and run keyboard shortcuts it
  refuses to scripts. A user who allowed DOM page control before this version does not get that
  silently with an update.
- **Enabling stays one click** in the section the user already uses for page control.

Implementation: `ToolGroup.switches` lists the switches of a group, each with its tool IDs; the
settings page draws one card per switch, and `Grants.setGroupEnabled` writes that switch's tools. The
dispatcher still checks every tool ID by itself, so stored grants stay valid. `pageStatus` gives the
trusted switch card the line of `DebuggerSessions.state()`: the attached tabs and the seconds until the
idle session detaches. The popup shows the same state in its facts.

## Behavior

- **Tools:** `page.input` with actions `click` (`button` left, right or middle; `clickCount` 1 to 3),
  `hover`, `type` (`text`), `fill` (`text`), `press` (`key`, optional `repeat` 1 to 100), `scroll`
  (`x`/`y` wheel offsets) and `upload` (the files of `--file`, see Upload), or a batch `steps` array (1 to 50 steps, including `wait` with `ms`, total
  wait at most 10,000 ms inside the 15-second host deadline), each with optional `activate`;
  `page.capture` with optional `format` (`jpeg` or `png`), JPEG `quality` (1 to 100) and `clip`
  (`{x, y, width, height}` in CSS pixels). Both are in section `page`, group `control`. Locators are
  those of `page.act`: one `ref` from `page.snapshot`, a unique CSS `selector`, `role` with exact
  `name` or with a `query`, or a unique `query` alone, with an optional `frameId` for the fallback
  locators.
- **Grants:** each call checks the top origin of the tab like every page tool, and the origin of the
  element's frame. Moving the point across frames needs a grant for every frame between the
  element's frame and the top page (below). `page.capture` is sensitive: its image goes only into
  the CLI's `--out` file (decoded binary for `.jpg`/`.jpeg`/`.png`, JSON otherwise), never printed
  on stdout.
- **Pointer actions** (`click`, `hover`, `scroll` with a locator):
  1. The `locate` operation of `pageDocument` resolves the element in its frame, refuses a disabled one,
     scrolls it to the centre only when it is not fully visible (a scroll can close the menu that
     holds it), and takes the centre of its largest visible client rectangle. When
     `elementFromPoint` there (followed into open shadow roots) is not the element or inside it, it
     tries four more points of that rectangle and otherwise refuses and names the covering element.
     It installs a capture-phase `mousemove` listener in the frame's isolated world.
  2. A point in a child frame moves to top-page coordinates (below).
  3. A point outside the top viewport refuses. **Frame route:** when the element's frame is a
     cross-origin frame with its own debugger target (its URL matches exactly one `iframe` child
     target), the mouse events go to that target's CDP session with the frame-local point
     (`route: "frame"` in the value). The browser then does not route the event by frame position
     at all. Reason: it routes input into a cross-origin frame by the frame positions of the last
     rendered image, and a hidden or covered window renders none. Measured live: in a background tab
     the click landed 90 pixels below the button; with the Brave window covered by another window,
     no mouse event reached the Word frame at all, although keyboard input (which needs no routing)
     worked. **Page route:** any other element gets the top-page point, after a one-pixel
     `Page.captureScreenshot` for an element in a child frame, which renders the current layout first.
     Two `mouseMoved` events (one pixel apart, so the page sees movement when the mouse already rests
     there) go to the point.
  4. The `verify` operation checks that a trusted `mousemove` reached the element or a descendant.
     Otherwise the call refuses and names what the pointer reached; **nothing is pressed**. This
     checks the whole path (CDP, the browser's routing into frames, page zoom) after the fact,
     instead of trusting the computed coordinates.
  5. `click` sends `mousePressed` and `mouseReleased` for each count; `scroll` sends `mouseWheel`.
- **Upload:** `page.input` action `upload` puts the files of `--file` into the page's file input
  (a SharePoint upload, an Outlook Web attachment), which the agent cannot do through the native
  file dialog. `page.input` is the only page tool with `acceptsFiles`; it refuses files for every
  other action and for `steps`, and `upload` without files. The files travel as for every tool
  that takes `--file` (CLI, native host chunks, `RelayRequest.files`), with the same limits
  (20 files, 25 MB). Sequence:
  1. `Page.enable` and `Page.setInterceptFileChooserDialog {enabled: true}` on the page target and
     on every `iframe` child target, because a cross-origin frame opens its own file chooser.
  2. A trusted `click` on the locator or point, with the pointer check of the pointer actions.
     The control is a visible `<input type="file">` or the button, menu item or label whose click
     opens one; the click carries the user activation that a file chooser needs.
  3. `DebuggerSessions.nextEvent` waits up to 3 seconds for `Page.fileChooserOpened` from any
     session of the tab. None: the call refuses ("opened no file chooser"); the click was made.
     `mode: "selectSingle"` with several files refuses before the files are set.
  4. `Page.createIsolatedWorld` in the event's `frameId`, `DOM.resolveNode` of its `backendNodeId`
     in that world, and `Runtime.callFunctionOn` of `setInputFiles`, all on the session that sent
     the event: the function builds `File` objects from base64 into a `DataTransfer`, each with the
     MIME type `mimeTypeOf` (`extension/src/tools/fileTypes.ts`) gives its file extension, assigns
     `input.files`, fires `input` (bubbling, composed) and `change` (bubbling), and returns the
     names the input holds, which the value carries as `files` (`status: "uploaded"`).
  5. Interception is turned off again on every session, also after a refusal.

  Decisions: `DOM.setFileInputFiles` takes local paths that the browser process reads, so it would
  need a second transfer path for the files, and Chromium refuses it to an extension client without
  "Allow access to file URLs". The isolated world keeps page scripts from replacing `DataTransfer`
  or `File`. Clicking the control instead of finding a hidden input covers pages that create the
  input only when the user clicks.
- **Point instead of a locator:** `click` and `hover` take `at: {x, y}`, CSS pixels of the visible
  page, for editors that draw their content without accessible elements (a Word Online page body
  has no element a snapshot names). `frameOffset` moves the point down: the top page takes
  `elementFromPoint`; when that is an iframe, it subtracts the iframe's content box and posts the
  local point to the iframe's window, whose granted listener repeats this, until a document shows
  no iframe there. That document's element at the point becomes the target: the pointer check and
  the frame route then work as for a locator, and the value names the element (`target`). A point
  inside a frame that is not an approved site refuses. `page.capture` returns `viewport` (CSS
  pixels), `image` (pixels) and `scale` (image pixels per CSS pixel), so a point read from the
  screenshot divides by `scale`.
- **Child targets:** every fresh session sends `Target.setAutoAttach` with `flatten: true`; the
  session keeps `Target.attachedToTarget`, `detachedFromTarget` and `targetInfoChanged` events from
  `chrome.debugger.onEvent`, and repeats the auto-attach in each child for nested frames.
- **Hidden tabs:** a background tab, or a minimized or covered window, runs no animation frames.
  Menu libraries that position and show a flyout in an animation frame then leave it closed:
  live in Word Online, the trusted click reached Track Changes in a background tab and no flyout
  appeared; the same click with the tab in front opened it. `locate` reports
  `document.visibilityState`, and the value of a call on a hidden tab carries `hidden: true` and a
  `note`. `activate: true` makes the tab the active tab of its window (`chrome.tabs.update`) before
  the action. It does not focus the window, so a minimized or covered window stays hidden. Decision:
  activation changes what the user sees, so it is an explicit argument, never automatic.
- **Keyboard actions:** `type` and `press` without a locator go to the element that has focus, which
  a trusted click placed; with a locator the element is focused by script first and must then hold
  focus. `fill` focuses the field (or a single visible inner editable inside a `textbox`/`searchbox`/
  `combobox`/`spinbutton` wrapper), selects its content, sends a trusted `Control+a`/`Meta+a` and
  `Backspace`, then inserts the text (an empty text leaves the cleared field). Text goes in as
  `Input.insertText` (an IME commit, any characters); each line break becomes a real Enter key press.
  `press` sends modifier key downs, the key, and modifier key ups (`Control+Shift+E`), repeated
  `repeat` times (1 to 100); on macOS the editing keys also carry their CDP `commands` (`selectAll`,
  `deleteBackward` and others), because there the browser, not the page, turns keys into editing
  commands. Browser shortcuts such as `Control+W` reach the page only, not the browser.
- **Batch steps:** `page.input` with `steps` runs 1 to 50 steps inside one `debuggerSessions.run`
  burst and stops on the first failing step (`Step N/M (<action>) failed: ...`), avoiding repeated
  CLI process startup and IPC round-trips for multi-step edits.
- **Frames:** extension frame IDs have no mapping to CDP frame IDs, so frame offsets are measured in
  the pages. `frameOffset` (`frameOffsetPage.ts`) runs in three steps: every granted frame installs a
  `message` listener with a fresh nonce; the element's frame posts its point to `window.parent`; each
  parent finds the iframe whose `contentWindow` is the message source (also inside open shadow
  roots), adds that iframe's border box position, `clientLeft`/`clientTop` border and padding,
  multiplied by its CSS transform scale (`getBoundingClientRect` size divided by `offsetWidth`), and
  posts the result to its own parent; the top page keeps it, and the background reads it. An
  ungranted frame in between breaks the chain, and the call refuses after 2 seconds. A forged
  message from a page can at most move the point; the pointer check in step 4 then refuses before a
  press.
- **Debugger sessions** (`debuggerSessions.ts`): one session per tab, attached on the first call and
  detached 15 seconds after the last one, so a burst of calls keeps one bar instead of making the
  page jump at every call. After a fresh attach the session polls `Page.getLayoutMetrics` until the
  viewport size holds still, because the bar resizes the page. Refusals:
  - **DevTools or another extension attached:** `tool_denied`. An "already attached" error is first
    tried as this extension's own session left by a restarted service worker: detach, attach again.
  - **Tab closed** before or during the call: `tab_missing`.
  - **Cancel on the browser's bar** (`canceled_by_user`): the running call stops with `tool_denied`,
    and the tab refuses trusted calls for 10 minutes (`chrome.storage.session`
    `debuggerStopped:<tabId>`), so the agent must ask the user instead of attaching again at once.
- **Capture:** `Page.captureScreenshot` (JPEG default quality 60, or PNG, visible viewport or CSS
  `clip` `{x, y, width, height}`). The tab's URL and grant are checked again after capture, and the
  image is discarded when either changed. A tab the browser does not render (minimized window,
  background tab) can leave the command without an answer; after 8 seconds the call refuses with
  `tab_not_ready`. The 800,000-character cap of `page.screenshot` applies; `pngSize`/`jpegSize` read
  the pixel dimensions so `scale` relates image pixels to CSS pixels (relative to `clip.width` when
  clipped).

- **Visibility of elements** (all page tools): `visibility` is inherited, but a child may set it
  back to `visible`, so only the element's own computed `visibility` counts; ancestors are checked
  for `display: none`, `hidden`, `inert` and `aria-hidden`. A `display: contents` element has no
  box and counts as visible when one of its children is. Decision: the Word Online flyout sits in a
  `visibility: hidden` layer with a visible menu inside, and the earlier ancestor check left it out of
  every snapshot although the screenshot showed it.

## Entry points

| Entry | File |
|---|---|
| Tools, argument validation, pointer and keyboard sequences | `extension/src/tools/page/trustedTools.ts` |
| Key combinations and typing steps as CDP events | `extension/src/tools/page/trustedInput.ts` |
| Debugger session per tab, refusals, event waits (`nextEvent`) | `extension/src/tools/page/debuggerSessions.ts` |
| File upload (`performUpload`, `setInputFiles`) | `extension/src/tools/page/trustedTools.ts` |
| MIME type of a passed file (`mimeTypeOf`, `typedFiles`) | `extension/src/tools/fileTypes.ts` |
| Element point, hit test, focus and pointer check (`locate`, `verify`) | `extension/src/tools/page/pageDocument.ts` |
| Frame offsets across origins | `extension/src/tools/page/frameOffsetPage.ts` |
| Shared tab, ref and frame resolution | `tabFor`, `frameTarget` in `extension/src/tools/page/pageTools.ts` |
| Switch cards | `ToolGroup.switches` in `extension/src/tools/browserTool.ts`, `extension/src/options.ts`, `extension/src/tools/toolRegistry.ts` |
| Detach and closed-tab events | `extension/src/background.ts` |
| Manual check page (trusted-only menu, editor, cross-origin frame) | `scripts/trusted-input-fixture.mjs` |

## Constraints and trade-offs

- **The final send stays an agent rule.** Trusted input can press any button a person can, so the
  rule "never trigger the final send, post, save or pay" in the skill is unchanged and has no
  technical lock, as for `page.act`.
- **The bar is visible and resizes every page of the browser** while a session is attached. The
  idle timeout keeps that to one appearance per burst of calls.
- **Real input moves no physical mouse** but the page sees the pointer at the point: a menu that
  opens on hover stays open until the pointer moves elsewhere.
- **A hidden tab** opens no animation-frame menus (see Hidden tabs), and a page may handle input
  differently while its window has no focus. No focus emulation is applied, so detaching changes
  no focus state of the page.
- **CSS transforms other than scale** (rotation, skew) on an iframe are not modelled; the pointer
  check refuses such a click instead of pressing the wrong element.
- **A point click presses whatever element is at the point.** The value names that element; the
  agent reads it before the next step. The pointer check still refuses when the pointer lands on
  another element than the one at the point.
- **The MIME type comes from the file extension** (`mimeTypeOf`): images, PDF, Office and
  OpenDocument files, text, archives, audio and video; any other extension, or none, gives
  `application/octet-stream`. The CLI and the native host pass only name and content, so a file
  whose extension does not match its content gets the type of its extension. Until 0.15.5 `File.type`
  was empty, and pages that check it (Bazoš's Dropzone with `accept="image/*"`) refused every file.
- **Interception covers the targets known at the click.** A frame that attaches during the call,
  or a file chooser opened more than 3 seconds after the click, shows the native dialog to the
  user, who closes it; the call has refused by then.
- **The frame route matches a frame by URL.** Two cross-origin frames with the same URL in one tab,
  or a same-site frame nested inside a cross-origin frame, fall back to the page route.
