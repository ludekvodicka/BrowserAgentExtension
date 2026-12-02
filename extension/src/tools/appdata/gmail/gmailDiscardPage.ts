export type GmailDiscardResult = { kind: "discarded" } | { kind: "no_compose" } | { kind: "several_composes" } | { kind: "no_discard" };

// Runs isolated in the compose tab that appdata.gmail.draft opened and presses Gmail's discard button of its one compose window.
// It repeats the discard rule of gmailComposePage, because a page function cannot import.
export async function gmailDiscardPage(): Promise<GmailDiscardResult>
{
  const editorSelector = "div[contenteditable='true'][role='textbox']";
  const end = Date.now() + 3000;
  let editors = [...document.querySelectorAll<HTMLElement>(editorSelector)].filter(element => element.checkVisibility());
  for (; !editors.length && Date.now() < end; editors = [...document.querySelectorAll<HTMLElement>(editorSelector)].filter(element => element.checkVisibility()))
    await new Promise(resolve => setTimeout(resolve, 100));
  if (!editors.length)
    return { kind: "no_compose" };
  if (editors.length > 1)
    return { kind: "several_composes" };
  const [editor] = editors;
  let button: HTMLElement | null = null;
  for (let scope = editor.parentElement; !button && scope && scope.querySelectorAll(editorSelector).length === 1; scope = scope.parentElement)
    button = scope.querySelector<HTMLElement>("[role='button'].og, [role='button'].oh");
  if (!button)
    return { kind: "no_discard" };
  for (const type of ["mousedown", "mouseup", "click"])
    button.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
  for (const until = Date.now() + 3000; Date.now() < until; await new Promise(resolve => setTimeout(resolve, 100)))
    if (!editor.isConnected || !editor.checkVisibility())
      return { kind: "discarded" };
  return { kind: "no_discard" };
}
