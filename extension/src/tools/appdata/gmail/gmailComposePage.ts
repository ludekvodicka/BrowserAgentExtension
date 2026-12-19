import type { TypedFile } from "../../fileTypes.ts";

// typeBody false: the compose page already holds body (appdata.gmail.draft fills it through the URL), so it is only read back.
export type GmailComposeRequest = { reply: "reply" | "replyAll" | null; body: string | null; typeBody: boolean; files: TypedFile[];
  from: string | null; replaceDraft: boolean };
// bodyVerified: null without a body, else whether the compose window's text starts with it.
export type GmailComposeResult = { kind: "filled"; attached: { name: string; shown: boolean }[]; discarded: number; bodyVerified: boolean | null }
  | { kind: "no_reply_link" } | { kind: "no_message" } | { kind: "no_message_reply" } | { kind: "other_recipient"; discarded: boolean } | { kind: "no_discard" }
  | { kind: "no_compose" } | { kind: "no_attach_button"; bodyVerified: boolean | null } | { kind: "no_file_input"; bodyVerified: boolean | null };

// Runs in the Gmail tab (isolated world). It only opens a reply, types into the message body, hands files to the compose
// window's file input and discards a draft or reply this call itself chose: it never dispatches a key event and never
// touches the send button.
// With `from`, it replies to the latest message of that sender through the message's own reply button; with
// `replaceDraft` it first discards the open draft replies to that sender below that message.
export async function gmailComposePage({ reply, body, typeBody, files, from, replaceDraft }: GmailComposeRequest): Promise<GmailComposeResult>
{
  const wait = async <T>(find: () => T | null | undefined, ms: number): Promise<T | null> =>
  {
    const end = Date.now() + ms;
    for (;;)
    {
      const found = find();
      if (found || Date.now() >= end)
        return found ?? null;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const press = (element: Element) =>
  {
    for (const type of ["mousedown", "mouseup", "click"])
      element.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  };
  const editorSelector = "div[contenteditable='true'][role='textbox']";
  const editors = () => [...document.querySelectorAll<HTMLElement>(editorSelector)].filter(element => element.checkVisibility());
  // Gmail's discard button is div.oh below a reply and div.og in a compose window; its label depends on the display language.
  // The search stops at an ancestor that holds a second message body, so it never reaches another draft's button.
  const discard = async (editor: HTMLElement) =>
  {
    let button: HTMLElement | null = null;
    for (let scope = editor.parentElement; !button && scope && scope.querySelectorAll(editorSelector).length === 1; scope = scope.parentElement)
      button = scope.querySelector<HTMLElement>("[role='button'].oh, [role='button'].og");
    if (!button)
      return false;
    press(button);
    return await wait(() => !editor.isConnected || !editor.checkVisibility() || null, 3000) !== null;
  };
  const replyFromSender = async (sender: string): Promise<{ editor: HTMLElement | null; discarded: number } | GmailComposeResult> =>
  {
    // Each message of the open conversation is a list item whose first address element is its sender.
    const target = sender.toLowerCase();
    const message = () => [...document.querySelectorAll<HTMLElement>("[role='main'] [role='listitem']")]
      .filter(element => element.querySelector("[email]")?.getAttribute("email")?.toLowerCase() === target).at(-1);
    // A longer conversation hides its middle messages behind a count bubble (div.adv, its button span.adx).
    const bubble = [...document.querySelectorAll<HTMLElement>("[role='main'] div.adv [role='button']")].find(element => element.checkVisibility());
    if (!message() && bubble)
      press(bubble);
    const item = message() ?? (bubble ? await wait(message, 3000) : undefined);
    if (!item)
      return { kind: "no_message" };
    let discarded = 0;
    if (replaceDraft)
    {
      // An open draft reply is a region inside the message it answers, with its recipients as [email] elements (div.afV chips
      // when expanded) and Gmail's discard button div.oh.
      const drafts = [...item.querySelectorAll<HTMLElement>("[role='region']")].filter(region => region.querySelector(editorSelector)
        && [...region.querySelectorAll("[email], div.afV")].some(element => (element.getAttribute("email") ?? element.getAttribute("data-hovercard-id") ?? "").toLowerCase() === target));
      for (const region of drafts)
      {
        const button = region.querySelector<HTMLElement>("[role='button'].oh");
        if (!button)
          return { kind: "no_discard" };
        press(button);
        if (!await wait(() => !button.isConnected || !button.checkVisibility() || null, 3000))
          return { kind: "no_discard" };
        discarded++;
      }
    }
    // The message's reply button (a plain <button>) carries the same localized label as the reply link below the
    // conversation; that link may be hidden by an open reply, so its text is read regardless of visibility.
    // button.DILLkc is the reply button's class when no such link exists.
    const label = document.querySelector<HTMLElement>("span.ams.bkH")?.textContent?.trim();
    const button = () => [...item.querySelectorAll<HTMLElement>("button, [role='button']")].filter(element => element.checkVisibility())
      .find(element => label && (element.getAttribute("aria-label") === label || element.getAttribute("data-tooltip") === label) || element.matches("button.DILLkc"));
    // A collapsed message expands on a press of its header row (div.kv; div.kQ when hidden behind the count).
    if (!button())
      press(item.querySelector<HTMLElement>(".kv, .kQ") ?? item.querySelector("[email]")!.parentElement!);
    const found = await wait(button, 3000);
    if (!found)
      return { kind: "no_message_reply" };
    const before = new Set(editors());
    press(found);
    const opened = await wait(() => editors().find(element => !before.has(element)), 4000);
    // The reply's recipients are chips (div.afV, address in data-hovercard-id) above its body, hidden while collapsed;
    // the nearest ancestor of the body that holds chips is that reply's own recipient area.
    // Gmail adds the chips a moment after the body appears, so they are awaited.
    const recipients = () =>
    {
      let scope: HTMLElement | null = opened;
      while (scope && !scope.querySelector("div.afV"))
        scope = scope.parentElement;
      return [...scope?.querySelectorAll("div.afV") ?? []].map(chip => (chip.getAttribute("data-hovercard-id") ?? chip.getAttribute("email") ?? "").toLowerCase());
    };
    if (opened && !await wait(() => recipients().includes(target) || null, 3000))
      return { kind: "other_recipient", discarded: await discard(opened) };
    return { editor: opened, discarded };
  };
  // Gmail may show the text a moment after the body appears; non-breaking spaces and line breaks count as spaces.
  const normalized = (text: string) => text.replace(/\s+/g, " ").trim();
  const verify = async (editor: HTMLElement) => body
    ? await wait(() => normalized(editor.innerText).startsWith(normalized(body)) || null, 2000) !== null
    : null;
  const attachFiles = async (target: HTMLElement, discarded: number, bodyVerified: boolean | null): Promise<GmailComposeResult> =>
  {
    // Each compose window has its own attach button with command="Files"; pressing it makes Gmail create the file input it reads.
    let root: HTMLElement | null = target;
    while (root && !root.querySelector("div[command='Files']"))
      root = root.parentElement;
    const button = root?.querySelector("div[command='Files']");
    if (!root || !button)
      return { kind: "no_attach_button", bodyVerified };
    const inputsBefore = new Set(document.querySelectorAll("input[type='file']"));
    press(button);
    const input = await wait(() => [...document.querySelectorAll<HTMLInputElement>("input[type='file']")].find(element => !inputsBefore.has(element)), 2000)
      ?? [...document.querySelectorAll<HTMLInputElement>("input[type='file']")].at(-1);
    if (!input)
      return { kind: "no_file_input", bodyVerified };
    const transfer = new DataTransfer();
    for (const file of files)
    {
      const binary = atob(file.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++)
        bytes[i] = binary.charCodeAt(i);
      transfer.items.add(new File([bytes], file.name, { type: file.type }));
    }
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
    const compose = root;
    await wait(() => files.every(file => compose.innerText.includes(file.name)) || null, 6000);
    return { kind: "filled", attached: files.map(file => ({ name: file.name, shown: compose.innerText.includes(file.name) })), discarded, bodyVerified };
  };
  let editor: HTMLElement | null;
  let discarded = 0;
  if (reply && from)
  {
    const opened = await replyFromSender(from);
    if ("kind" in opened)
      return opened;
    editor = opened.editor;
    discarded = opened.discarded;
  }
  else if (reply)
  {
    // The reply links below the open conversation keep these class names in every display language.
    const link = [...document.querySelectorAll(reply === "reply" ? "span.ams.bkH" : "span.ams.bkI")].filter(element => element.checkVisibility()).at(-1);
    if (!link)
      return { kind: "no_reply_link" };
    const before = new Set(editors());
    press(link);
    editor = await wait(() => editors().find(element => !before.has(element)), 4000);
  }
  else editor = await wait(() => editors()[0], 8000);
  if (!editor)
    return { kind: "no_compose" };
  if (body && typeBody)
  {
    editor.focus();
    const range = document.createRange();
    range.setStart(editor, 0);
    range.collapse(true);
    getSelection()?.removeAllRanges();
    getSelection()?.addRange(range);
    body.split("\n").forEach((line, index) =>
    {
      if (index)
        document.execCommand("insertLineBreak");
      if (line)
        document.execCommand("insertText", false, line);
    });
  }
  const bodyVerified = await verify(editor);
  return files.length ? attachFiles(editor, discarded, bodyVerified) : { kind: "filled", attached: [], discarded, bodyVerified };
}
