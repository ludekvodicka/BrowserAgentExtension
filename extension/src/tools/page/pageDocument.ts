// A query (unique part of the name, value or placeholder) may stand alone or narrow a role.
export type PageLocator = { ref?: string; selector?: string; role?: string; name?: string; query?: string };
export type PageAction = "click" | "fill" | "type" | "select" | "check" | "press" | "scroll" | "hover" | "highlight";
// locate and verify serve page.input: locate finds the element's point and prepares it, verify checks where a trusted pointer landed.
export type PagePrepare = "pointer" | "focus" | "select";
export type PageRect = { x: number; y: number; width: number; height: number };
export type PageCommand = { operation: "snapshot" | "read" | "act" | "locate" | "verify" | "check"; origins: string[]; generation: string; limit: number;
  locator?: PageLocator; action?: PageAction; text?: string; values?: string[]; checked?: boolean; key?: string;
  x?: number; y?: number; format?: "text" | "html"; newTab?: boolean; label?: string; prepare?: PagePrepare; nonce?: string;
  at?: { x: number; y: number }; filterRole?: string; query?: string; filterSelector?: string; includeRect?: boolean; waitText?: string;
  all?: boolean; nth?: number; includeHidden?: boolean };
export type PageElement = { ref: string; role: string; name: string; value?: string; checked?: boolean; disabled?: boolean;
  expanded?: boolean; pressed?: boolean; selected?: boolean; placeholder?: string; rect?: PageRect };
export type PageDocumentResult = { ok: true; elements?: PageElement[]; truncated?: boolean; content?: string; status?: string; origin?: string; url?: string;
  point?: { x: number; y: number }; hidden?: boolean; target?: string; matched?: boolean; match?: string; items?: string[]; count?: number; hint?: string;
  blockedFrames?: string[] }
  // origin names the frame of a refused document, so a snapshot can list the frames it could not include.
  | { ok: false; code: PageFailureCode; message: string; origin?: string };
type PageFailureCode = "permission_missing" | "tool_args_invalid" | "tool_denied" | "locator_not_found" | "locator_ambiguous" | "stale_ref" | "element_not_actionable";

// Serialized into the isolated world: every runtime helper stays inside this function.
export function pageDocument(command: PageCommand): PageDocumentResult
{
  const fail = (code: PageFailureCode, message: string): PageDocumentResult => ({ ok: false, code, message });
  const documentOrigin = window.origin;
  if (documentOrigin === "null")
    return fail("permission_missing", "This frame's exact origin is not granted.");
  if (!command.origins.includes(documentOrigin))
    return { ...fail("permission_missing", "This frame's exact origin is not granted."), origin: documentOrigin };
  type Snapshot = { generation: string; url: string; root: Element; refs: Map<string, Element> };
  const context = globalThis as typeof globalThis & { __browserAgentSnapshots?: Map<string, Snapshot> };
  const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
  function visible(element: Element): boolean
  {
    if (!element.isConnected)
      return false;
    // visibility is inherited, but a child may set it back to visible, so only the element's own computed value counts.
    const own = getComputedStyle(element);
    if (own.visibility === "hidden" || own.visibility === "collapse")
      return false;
    // A display:contents wrapper (common for portals) has no box of its own; its children have.
    if (!element.getClientRects().length && !(own.display === "contents" && [...element.children].some(visible)))
      return false;
    let current: Element | null = element;
    while (current)
    {
      const style = getComputedStyle(current);
      if (current.hasAttribute("hidden") || current.hasAttribute("inert") || current.getAttribute("aria-hidden") === "true"
        || style.display === "none")
        return false;
      current = current.parentElement ?? (current.getRootNode() as ShadowRoot).host ?? null;
    }
    return true;
  }
  function scan(root: Document | ShadowRoot | Element): { elements: Element[]; truncated: boolean }
  {
    const result: { elements: Element[]; truncated: boolean } = { elements: [], truncated: false };
    function visit(parent: Document | ShadowRoot | Element): void
    {
      for (const element of parent.children)
      {
        if (result.elements.length >= 10_000)
        {
          result.truncated = true;
          return;
        }
        result.elements.push(element);
        if (element.shadowRoot)
          visit(element.shadowRoot);
        visit(element);
        if (result.truncated)
          return;
      }
    }
    visit(root);
    return result;
  }
  function role(element: Element): string
  {
    const explicit = element.getAttribute("role")?.split(/\s/)[0];
    if (explicit)
      return explicit;
    if (element instanceof HTMLInputElement)
    {
      switch (element.type)
      {
        case "hidden": return "";
        case "checkbox": return "checkbox";
        case "radio": return "radio";
        case "range": return "slider";
        case "number": return "spinbutton";
        case "button": case "submit": case "reset": case "image": return "button";
        default: return "textbox";
      }
    }
    if (element instanceof HTMLTextAreaElement || element.getAttribute("contenteditable") === "true" || element.getAttribute("contenteditable") === "")
      return "textbox";
    if (element instanceof HTMLButtonElement || element.tagName === "SUMMARY")
      return "button";
    if (element instanceof HTMLSelectElement)
      return element.multiple ? "listbox" : "combobox";
    if (element instanceof HTMLAnchorElement && element.hasAttribute("href"))
      return "link";
    return element.hasAttribute("tabindex") ? "generic" : "";
  }
  // A label that wraps its field holds the field's text too (React writes a textarea's value into its text), so the
  // field is left out: otherwise the name would change as the user types.
  function labelText(label: Element, field: Element): string
  {
    return [...label.childNodes].map(node => node === field ? "" : node instanceof Element ? labelText(node, field) : node.textContent ?? "").join("");
  }
  function name(element: Element): string
  {
    const ids = element.getAttribute("aria-labelledby")?.trim().split(/\s+/);
    const labelled = ids?.map(id => { const label = (element.getRootNode() as Document | ShadowRoot).getElementById(id); return label ? labelText(label, element) : ""; }).join(" ");
    const labels = "labels" in element ? (element as HTMLInputElement).labels : null;
    return normalize(labelled || element.getAttribute("aria-label") || (labels?.length ? [...labels].map(label => labelText(label, element)).join(" ") : "")
      || element.getAttribute("alt") || (element instanceof HTMLInputElement && ["button", "submit", "reset"].includes(element.type) ? element.value : "")
      || (role(element) === "textbox" ? "" : element.textContent) || element.getAttribute("title") || element.getAttribute("placeholder") || "").slice(0, 300);
  }
  function placeholderOf(element: Element): string
  {
    const raw = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement
      ? element.placeholder : element.getAttribute("aria-placeholder") ?? "";
    return normalize(raw).slice(0, 200);
  }
  function valueOf(element: Element): string | undefined
  {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement)
      return element instanceof HTMLInputElement && element.type === "password" ? "[redacted]" : element.value.slice(0, 1000);
    if (element instanceof HTMLElement && element.isContentEditable)
      return (element.textContent ?? "").slice(0, 1000);
    return undefined;
  }
  // The current text of a form field, which its child nodes and attributes do not follow after the user or a page edits it.
  function fieldText(element: Element): string | undefined
  {
    if (element instanceof HTMLTextAreaElement)
      return element.value;
    if (element instanceof HTMLSelectElement)
      return [...element.selectedOptions].map(option => normalize(option.text)).join(", ");
    if (!(element instanceof HTMLInputElement) || ["hidden", "checkbox", "radio", "file", "image"].includes(element.type))
      return undefined;
    return element.type === "password" ? "[redacted]" : element.value;
  }
  // fields reads form fields by their current value; hidden also walks elements that are not drawn.
  function visibleText(root: Element, options: { fields?: boolean; hidden?: boolean } = {}): string
  {
    const parts: string[] = [];
    function walk(node: Node): void
    {
      for (const child of node.childNodes)
        if (child.nodeType === Node.TEXT_NODE)
          parts.push(child.textContent ?? "");
        else if (child instanceof Element && !child.matches("script,style,noscript,iframe") && (options.hidden || visible(child)))
        {
          const field = options.fields ? fieldText(child) : undefined;
          if (field !== undefined)
          {
            parts.push(` ${field} `);
            continue;
          }
          walk(child);
          if (child.shadowRoot)
            walk(child.shadowRoot);
          parts.push(" ");
        }
    }
    walk(root);
    if (root.shadowRoot)
      walk(root.shadowRoot);
    return normalize(parts.join(""));
  }
  function matchesFilter(element: Element, elementRole: string, entryName: string, entryValue: string | undefined, entryPlaceholder: string): boolean
  {
    if (command.filterRole && elementRole !== command.filterRole)
      return false;
    if (command.filterSelector && !element.matches(command.filterSelector))
      return false;
    if (command.query)
    {
      const needle = command.query.toLowerCase();
      if (!entryName.toLowerCase().includes(needle) && !(entryValue ?? "").toLowerCase().includes(needle)
        && !entryPlaceholder.toLowerCase().includes(needle))
        return false;
    }
    return true;
  }

  // The origin a visible child frame loads, from its src or from the form that targets it by name (how a host page posts to an embedded editor).
  function frameOrigin(element: Element): string | null
  {
    if (!(element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement) || !visible(element))
      return null;
    const frameName = element.getAttribute("name");
    const form = frameName ? [...document.forms].find(item => item.getAttribute("target") === frameName) : undefined;
    const address = element.getAttribute("src") || form?.getAttribute("action");
    if (!address)
      return null;
    try
    {
      const url = new URL(address, document.baseURI);
      return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
    }
    catch
    {
      return null;
    }
  }

  function runCheck(): PageDocumentResult
  {
    if (command.waitText && !command.filterRole && !command.query && !command.filterSelector)
    {
      const text = visibleText(document.body ?? document.documentElement);
      const matched = text.toLowerCase().includes(command.waitText.toLowerCase());
      return { ok: true, matched, ...(matched ? { match: command.waitText } : {}), origin: documentOrigin };
    }
    const scanned = scan(document);
    const waitNeedle = command.waitText?.toLowerCase();
    for (const element of scanned.elements)
    {
      if (!visible(element))
        continue;
      const elementRole = role(element);
      if (!elementRole && !command.filterSelector)
        continue;
      const entryName = name(element);
      const entryValue = valueOf(element);
      const entryPlaceholder = placeholderOf(element);
      if (!matchesFilter(element, elementRole, entryName, entryValue, entryPlaceholder))
        continue;
      if (waitNeedle && !visibleText(element).toLowerCase().includes(waitNeedle) && !entryName.toLowerCase().includes(waitNeedle))
        continue;
      return { ok: true, matched: true, match: `${elementRole || element.tagName.toLowerCase()} "${entryName.slice(0, 80)}"`, origin: documentOrigin };
    }
    return { ok: true, matched: false, origin: documentOrigin };
  }

  function runSnapshot(): PageDocumentResult
  {
    const refs = new Map<string, Element>();
    const entries: PageElement[] = [];
    const scanned = scan(document);
    let truncated = scanned.truncated;
    for (const element of scanned.elements)
    {
      const elementRole = role(element);
      if (!elementRole || !visible(element))
        continue;
      const entryName = name(element);
      const entryValue = valueOf(element);
      const entryPlaceholder = placeholderOf(element);
      if (!matchesFilter(element, elementRole, entryName, entryValue, entryPlaceholder))
        continue;
      if (entries.length >= command.limit)
      {
        truncated = true;
        break;
      }
      const ref = `e${entries.length + 1}`;
      refs.set(ref, element);
      const entry: PageElement = { ref, role: elementRole, name: entryName };
      if (entryValue !== undefined)
        entry.value = entryValue;
      if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type))
        entry.checked = element.checked;
      else if (element.hasAttribute("aria-checked"))
        entry.checked = element.getAttribute("aria-checked") === "true";
      if (element.hasAttribute("aria-expanded"))
        entry.expanded = element.getAttribute("aria-expanded") === "true";
      if (element.hasAttribute("aria-pressed"))
        entry.pressed = element.getAttribute("aria-pressed") === "true";
      if (element.hasAttribute("aria-selected"))
        entry.selected = element.getAttribute("aria-selected") === "true";
      if (entryPlaceholder && entryPlaceholder !== entryName)
        entry.placeholder = entryPlaceholder;
      if (element.matches(":disabled") || element.getAttribute("aria-disabled") === "true")
        entry.disabled = true;
      if (command.includeRect)
      {
        const box = element.getBoundingClientRect();
        entry.rect = { x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) };
      }
      entries.push(entry);
    }
    const blockedFrames = new Set<string>();
    for (const element of scanned.elements)
    {
      const origin = frameOrigin(element);
      if (origin && !command.origins.includes(origin))
        blockedFrames.add(origin);
    }
    const history = context.__browserAgentSnapshots ?? new Map<string, Snapshot>();
    const previous = [...history.values()].at(-1);
    if (previous && (previous.url !== location.href || previous.root !== document.documentElement))
      history.clear();
    history.set(command.generation, { generation: command.generation, url: location.href, root: document.documentElement, refs });
    while (history.size > 4)
      history.delete(history.keys().next().value!);
    context.__browserAgentSnapshots = history;
    return { ok: true, elements: entries, truncated, origin: documentOrigin, ...(blockedFrames.size ? { blockedFrames: [...blockedFrames] } : {}) };
  }

  type Pointer = { nonce: string; target: Element; hit: Element | null; listener: (event: MouseEvent) => void };
  const pointerContext = globalThis as typeof globalThis & { __browserAgentPointer?: Pointer };
  // True when inner is element itself or lies inside it, also across open shadow roots.
  function within(element: Element, inner: Element | null): boolean
  {
    for (let current: Node | null = inner; current; current = current.parentNode ?? (current as ShadowRoot).host ?? null)
      if (current === element)
        return true;
    return false;
  }
  const describe = (element: Element | null) => element ? `${role(element) || element.tagName.toLowerCase()} "${name(element).slice(0, 80)}"` : "nothing";
  const deepHit = (x: number, y: number) =>
  {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot)
    {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit)
        break;
      hit = inner;
    }
    return hit;
  };

  function runVerify(): PageDocumentResult
  {
    const pointer = pointerContext.__browserAgentPointer;
    if (!pointer || pointer.nonce !== command.nonce)
      return fail("element_not_actionable", "The pointer check of this operation is missing. Retry the action.");
    if (pointer.hit && within(pointer.target, pointer.hit))
    {
      document.removeEventListener("mousemove", pointer.listener, true);
      return { ok: true, status: "hit" };
    }
    return fail("element_not_actionable", pointer.hit ? `The pointer reached ${describe(pointer.hit)} instead of ${describe(pointer.target)}; nothing was pressed. Something covers the element, or the page moved.`
      : `No trusted pointer event reached ${describe(pointer.target)}; nothing was pressed. Another frame or overlay may cover it.`);
  }

  // The elements a selector, role or query locator names. A query keeps only the innermost matches, because the
  // accessible name of a container holds the text of every element inside it.
  function locatorMatches(locator: PageLocator): Element[] | PageDocumentResult
  {
    const scanned = scan(document);
    if (scanned.truncated)
      return fail("locator_ambiguous", "The DOM scan was truncated; locator uniqueness cannot be established. Use a snapshot ref.");
    const needle = locator.query?.toLowerCase();
    const named = (element: Element) =>
    {
      const elementRole = role(element);
      if (locator.role === undefined ? !elementRole : elementRole !== locator.role)
        return false;
      if (needle === undefined)
        return name(element) === locator.name;
      return [name(element), valueOf(element) ?? "", placeholderOf(element)].some(text => text.toLowerCase().includes(needle));
    };
    let matches: Element[];
    try
    {
      matches = scanned.elements.filter(element => (command.includeHidden || visible(element)) && (locator.selector ? element.matches(locator.selector) : named(element)));
    }
    catch
    {
      return fail("tool_args_invalid", "Invalid CSS selector.");
    }
    if (needle === undefined)
      return matches;
    const found = new Set<Node>(matches);
    const outer = new Set<Node>();
    for (const element of matches)
      for (let node: Node | null = element.parentNode; node; node = node.parentNode ?? (node as ShadowRoot).host ?? null)
        if (found.has(node))
          outer.add(node);
    return matches.filter(element => !outer.has(element));
  }

  function resolveTarget(): Element | PageDocumentResult
  {
    const locator = command.locator;
    let target: Element | undefined;
    if (locator?.ref)
    {
      const snapshot = context.__browserAgentSnapshots?.get(command.generation);
      if (!snapshot || snapshot.url !== location.href || snapshot.root !== document.documentElement)
        return fail("stale_ref", "Stale element ref. Take a new page.snapshot before using refs.");
      target = snapshot.refs.get(locator.ref);
      if (!target?.isConnected)
        return fail("stale_ref", "Stale or missing element ref. Take a new page.snapshot.");
    }
    else if (locator)
    {
      const matches = locatorMatches(locator);
      if (!Array.isArray(matches))
        return matches;
      const shown = command.includeHidden ? "" : " visible";
      if (command.nth !== undefined && command.nth >= matches.length)
        return fail("locator_not_found", `Locator matches ${matches.length}${shown} elements; nth ${command.nth} is out of range (nth counts from 0).`);
      if (command.nth === undefined && matches.length !== 1)
        return fail(matches.length ? "locator_ambiguous" : "locator_not_found", `Locator matches ${matches.length}${shown} elements; `
          + `${command.operation === "read" ? "add nth or all:true, or " : ""}use a unique ref from page.snapshot${locator.query === undefined ? "" : " or a longer query"}.`);
      target = matches[command.nth ?? 0];
    }
    else if (command.at && command.operation === "locate")
      target = deepHit(command.at.x, command.at.y) ?? undefined;
    else target = document.body;
    if (!target && command.at)
      return fail("locator_not_found", "Nothing is drawn at that point of the page. Take a new page.capture and choose the point again.");
    // The element at a point is drawn there by definition, even when aria-hidden hides it from snapshots.
    if (!target || !command.at && !command.includeHidden && !visible(target))
      return fail("element_not_actionable", "The element is not visible. Take a new snapshot after the page is ready.");
    return target;
  }

  function prepareFocus(target: HTMLElement | SVGElement): PageDocumentResult
  {
    let focusTarget: Element = target;
    const isEditableRole = ["textbox", "searchbox", "combobox", "spinbutton"].includes(role(target));
    if (command.prepare === "select" && !(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLElement && target.isContentEditable) && isEditableRole)
    {
      const inner = [...target.querySelectorAll("input, textarea, [contenteditable=\"true\"], [contenteditable=\"\"]")].filter(visible);
      if (inner.length === 1)
        focusTarget = inner[0];
    }
    (focusTarget as HTMLElement).focus();
    let active: Element | null = document.activeElement;
    while (active?.shadowRoot?.activeElement)
      active = active.shadowRoot.activeElement;
    if (!active || !within(target, active) && !within(active, target))
      return fail("element_not_actionable", "The element does not take keyboard focus. Click it with page.input first, then type without a locator.");
    if (command.prepare === "select")
    {
      if (focusTarget instanceof HTMLInputElement || focusTarget instanceof HTMLTextAreaElement)
        focusTarget.select();
      else if (focusTarget instanceof HTMLElement && focusTarget.isContentEditable)
      {
        const range = document.createRange();
        range.selectNodeContents(focusTarget);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
      }
      else if (!isEditableRole)
        return fail("element_not_actionable", "fill needs a text field or an editable element.");
    }
    return { ok: true, status: "focused", hidden: document.visibilityState === "hidden" };
  }

  function runLocate(target: Element): PageDocumentResult
  {
    if (!(target instanceof HTMLElement || target instanceof SVGElement) || target.matches(":disabled") || target.getAttribute("aria-disabled") === "true")
      return fail("element_not_actionable", "The element cannot be operated or is disabled.");
    if (command.prepare === "focus" || command.prepare === "select")
      return prepareFocus(target);
    else if (command.prepare !== "pointer")
      throw new Error("Unknown prepare step.");
    const watch = (point: { x: number; y: number }): PageDocumentResult =>
    {
      const previous = pointerContext.__browserAgentPointer;
      if (previous)
        document.removeEventListener("mousemove", previous.listener, true);
      const pointer: Pointer = { nonce: command.nonce!, target: target, hit: null, listener: event =>
      {
        const origin = event.composedPath()[0];
        if (event.isTrusted)
          pointer.hit = origin instanceof Element ? origin : event.target as Element;
      } };
      pointerContext.__browserAgentPointer = pointer;
      document.addEventListener("mousemove", pointer.listener, true);
      setTimeout(() => document.removeEventListener("mousemove", pointer.listener, true), 10_000);
      return { ok: true, status: "located", point, hidden: document.visibilityState === "hidden", url: location.href, target: describe(target) };
    };
    // A point names no element: the element there is the target, and the page is not scrolled.
    if (command.at)
      return watch(command.at);
    const inside = (rect: DOMRect) => rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
    // Scroll only when needed: a scroll can close the menu that holds the element.
    if (!inside(target.getBoundingClientRect()))
      target.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    const boxes = [...target.getClientRects()].map(rect => ({ left: Math.max(rect.left, 0), top: Math.max(rect.top, 0),
      right: Math.min(rect.right, innerWidth), bottom: Math.min(rect.bottom, innerHeight) })).filter(box => box.right - box.left >= 1 && box.bottom - box.top >= 1);
    if (!boxes.length)
      return fail("element_not_actionable", "The element is outside the visible part of its page. Scroll it into view, then retry.");
    const area = (box: { left: number; top: number; right: number; bottom: number }) => (box.right - box.left) * (box.bottom - box.top);
    const box = boxes.reduce((best, item) => area(item) > area(best) ? item : best);
    let covering: Element | null = null;
    for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]])
    {
      const x = box.left + (box.right - box.left) * fx;
      const y = box.top + (box.bottom - box.top) * fy;
      const hit = deepHit(x, y);
      if (!within(target, hit))
      {
        covering ??= hit;
        continue;
      }
      return watch({ x, y });
    }
    return fail("element_not_actionable", `${describe(covering)} covers ${describe(target)}. Close what covers it or scroll, then retry.`);
  }

  function readContent(target: Element): string
  {
    if (command.format === "html")
    {
      const clone = target.cloneNode(true) as Element;
      const copies = [clone, ...clone.querySelectorAll("*")];
      // A clone carries the default value of a field; write the current one into the markup.
      [target, ...target.querySelectorAll("*")].forEach((original, index) =>
      {
        const copy = copies[index];
        if (original instanceof HTMLTextAreaElement)
          copy.textContent = original.value;
        else if (original instanceof HTMLOptionElement)
          copy.toggleAttribute("selected", original.selected);
        else if (original instanceof HTMLInputElement && ["checkbox", "radio"].includes(original.type))
          copy.toggleAttribute("checked", original.checked);
        else if (original instanceof HTMLInputElement && !["password", "hidden", "file"].includes(original.type))
          copy.setAttribute("value", original.value);
      });
      const removed = `script,style,noscript,input[type=hidden]${command.includeHidden ? "" : ",[hidden],[aria-hidden=true]"}`;
      for (const element of copies)
      {
        if (element.matches(removed))
          element.remove();
        for (const attribute of [...element.attributes])
          if (/^on/i.test(attribute.name) || attribute.name === "value" && element.matches("input[type=password]"))
            element.removeAttribute(attribute.name);
      }
      return clone.outerHTML;
    }
    else if (command.format === "text" || command.format === undefined)
      return fieldText(target) ?? visibleText(target, { fields: true, hidden: command.includeHidden });
    else throw new Error("Unknown read format.");
  }

  function runRead(target: Element): PageDocumentResult
  {
    const content = readContent(target);
    const result: PageDocumentResult = { ok: true, content: content.slice(0, command.limit), truncated: content.length > command.limit };
    // HTML of an empty page still holds its markup, so emptiness is judged by the text in both formats.
    const empty = !(command.format === "html" ? visibleText(target, { fields: true }) : content).trim();
    const frames = command.locator || !empty ? 0
      : scan(document).elements.filter(element => (element instanceof HTMLIFrameElement || element instanceof HTMLFrameElement) && visible(element)).length;
    if (frames)
      result.hint = `This frame has no text; the page shows its content in ${frames} frame${frames === 1 ? "" : "s"}. `
        + "Take a page.snapshot and read with the frameId of the frame you need; frames whose origin is not approved are listed under blockedFrames.";
    return result;
  }

  function runReadAll(): PageDocumentResult
  {
    const matches = locatorMatches(command.locator!);
    if (!Array.isArray(matches))
      return matches;
    const items: string[] = [];
    let used = 0;
    for (const element of matches)
    {
      const content = readContent(element);
      if (used + content.length > command.limit)
      {
        if (used < command.limit)
          items.push(content.slice(0, command.limit - used));
        return { ok: true, items, count: matches.length, truncated: true };
      }
      items.push(content);
      used += content.length;
    }
    return { ok: true, items, count: matches.length, truncated: false };
  }

  function runHighlight(target: Element): PageDocumentResult
  {
    for (const previous of document.querySelectorAll("[data-browser-agent-highlight]"))
      previous.remove();
    target.scrollIntoView?.({ block: "center", inline: "nearest" });
    const box = document.createElement("div");
    box.setAttribute("data-browser-agent-highlight", "");
    box.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;border:3px solid #f97316;"
      + "border-radius:4px;box-shadow:0 0 0 4px rgba(249,115,22,.35),0 0 16px 4px rgba(249,115,22,.6);";
    if (command.label)
    {
      const caption = document.createElement("div");
      caption.textContent = command.label;
      caption.style.cssText = "position:absolute;left:-3px;bottom:100%;margin-bottom:4px;padding:2px 8px;border-radius:4px;background:#f97316;"
        + "color:#fff;font:600 13px/1.4 system-ui,sans-serif;white-space:nowrap;";
      box.append(caption);
    }
    document.documentElement.append(box);
    const expires = Date.now() + 20_000;
    const place = () =>
    {
      if (!box.isConnected)
        return;
      if (Date.now() > expires || !target.isConnected)
      {
        box.remove();
        return;
      }
      const rect = target.getBoundingClientRect();
      Object.assign(box.style, { left: `${rect.left - 4}px`, top: `${rect.top - 4}px`, width: `${rect.width + 8}px`, height: `${rect.height + 8}px` });
      requestAnimationFrame(place);
    };
    place();
    return { ok: true, status: "highlighted" };
  }

  function insert(target: HTMLElement, text: string, replace: boolean): boolean
  {
    target.scrollIntoView?.({ block: "nearest" });
    target.focus();
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)
    {
      if (target.readOnly || target instanceof HTMLInputElement && !["text", "search", "email", "url", "tel", "password", "number"].includes(target.type))
        return false;
      const start = replace ? 0 : target.selectionStart ?? target.value.length;
      const end = replace ? target.value.length : target.selectionEnd ?? target.value.length;
      const next = target.value.slice(0, start) + text + target.value.slice(end);
      const descriptor: { set?: (this: Element, value: string) => void } | undefined =
        Object.getOwnPropertyDescriptor(target instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype, "value");
      descriptor!.set!.call(target, next);
      if (target.selectionStart !== null)
        target.setSelectionRange(start + text.length, start + text.length);
      target.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, inputType: "insertText", data: text }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }
    if (target.isContentEditable)
    {
      const selection = getSelection();
      const range = document.createRange();
      range.selectNodeContents(target);
      if (!replace)
        range.collapse(false);
      selection?.removeAllRanges();
      selection?.addRange(range);
      return document.execCommand("insertText", false, text);
    }
    return false;
  }

  function applyTextKey(target: HTMLInputElement | HTMLTextAreaElement, key: string, options: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): boolean
  {
    if (key.toLowerCase() === "a" && (options.ctrlKey || options.metaKey))
    {
      target.select();
      return true;
    }
    if (["Backspace", "Delete"].includes(key))
    {
      const start = target.selectionStart;
      const end = target.selectionEnd;
      if (start !== null && end !== null)
      {
        target.setSelectionRange(start === end && key === "Backspace" ? Math.max(0, start - 1) : start,
          start === end && key === "Delete" ? Math.min(target.value.length, end + 1) : end);
        insert(target, "", false);
      }
      return true;
    }
    if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(key))
    {
      const start = target.selectionStart;
      if (start !== null)
      {
        const position = key === "Home" ? 0 : key === "End" ? target.value.length : Math.max(0, Math.min(target.value.length, start + (key === "ArrowLeft" ? -1 : 1)));
        target.setSelectionRange(options.shiftKey ? start : position, position);
      }
      return true;
    }
    return false;
  }

  function runPress(target: HTMLElement): void
  {
    target.focus();
    const parts = command.key!.split("+");
    const key = parts.at(-1)!;
    const options = { key, bubbles: true, composed: true, cancelable: true, ctrlKey: parts.includes("Control"),
      metaKey: parts.includes("Meta"), altKey: parts.includes("Alt"), shiftKey: parts.includes("Shift") };
    const accepted = target.dispatchEvent(new KeyboardEvent("keydown", options));
    if (accepted)
    {
      if ((key === "Enter" || key === " ") && (target instanceof HTMLButtonElement || target instanceof HTMLAnchorElement))
        target.click();
      else if (key === "Enter" && (target instanceof HTMLTextAreaElement || target.isContentEditable))
        insert(target, "\n", false);
      else if ((target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && applyTextKey(target, key, options))
      {
        // Handled by applyTextKey.
      }
      else if (key === "Tab")
      {
        const focusable = scan(document).elements.filter(element => element instanceof HTMLElement && element.tabIndex >= 0 && visible(element) && !element.matches(":disabled"));
        const index = focusable.indexOf(target);
        (focusable[(index + (options.shiftKey ? -1 : 1) + focusable.length) % focusable.length] as HTMLElement | undefined)?.focus();
      }
      else if (key.length === 1 && !options.ctrlKey && !options.metaKey && !options.altKey)
        insert(target, key, false);
    }
    target.dispatchEvent(new KeyboardEvent("keyup", options));
  }

  function runSelect(target: HTMLElement): PageDocumentResult | null
  {
    if (!(target instanceof HTMLSelectElement) || !target.multiple && command.values!.length !== 1)
      return fail("tool_args_invalid", "Select needs a select element and one value unless it allows multiple values.");
    if (command.values!.some(value => ![...target.options].some(option => option.value === value && !option.disabled)))
      return fail("tool_args_invalid", "A requested option is absent or disabled.");
    for (const option of target.options)
      option.selected = command.values!.includes(option.value);
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return null;
  }

  function runAct(target: Element): PageDocumentResult
  {
    // Highlight only shows the user an element, so it also marks disabled controls.
    if (command.action === "highlight")
      return runHighlight(target);
    if (!(target instanceof HTMLElement) || target.matches(":disabled") || target.getAttribute("aria-disabled") === "true")
      return fail("element_not_actionable", "The element cannot be operated or is disabled.");
    switch (command.action)
    {
      case "click": {
        if (!command.newTab)
        {
          target.click();
          break;
        }
        // The extension opens the link itself: a synthetic Ctrl+click is untrusted, so the popup blocker stops it.
        const link = target.closest<HTMLAnchorElement | HTMLAreaElement>("a[href], area[href]");
        if (!link || !["http:", "https:"].includes(link.protocol))
          return fail("tool_args_invalid", "newTab needs a link with an http(s) address. This element is not such a link; click it without newTab.");
        return { ok: true, status: "link", url: link.href };
      }
      case "fill": case "type":
        if (!insert(target, command.text!, command.action === "fill"))
          return fail("element_not_actionable", "This is not an editable text field, or the editor refused text insertion.");
        break;
      case "select": {
        const failed = runSelect(target);
        if (failed)
          return failed;
        break;
      }
      case "check":
        if (!(target instanceof HTMLInputElement) || !["checkbox", "radio"].includes(target.type) || target.type === "radio" && !command.checked)
          return fail("tool_args_invalid", "Check needs a checkbox, or a radio with checked:true.");
        if (target.checked !== command.checked)
          target.click();
        if (target.checked !== command.checked)
          return fail("element_not_actionable", "The page did not accept the checked state.");
        break;
      case "press":
        runPress(target);
        break;
      case "scroll":
        if (command.locator)
          target.scrollBy({ left: command.x ?? 0, top: command.y ?? 0, behavior: "instant" });
        else window.scrollBy({ left: command.x ?? 0, top: command.y ?? 0, behavior: "instant" });
        break;
      case "hover":
        target.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, composed: true, pointerType: "mouse" }));
        target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, composed: true }));
        target.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
        break;
      default: throw new Error("Unknown page action.");
    }
    return { ok: true, status: "acted" };
  }

  if (command.operation === "snapshot" || command.operation === "check")
  {
    if (command.filterSelector)
    {
      try
      {
        document.documentElement.matches(command.filterSelector);
      }
      catch
      {
        return fail("tool_args_invalid", "Invalid CSS selector.");
      }
    }
    return command.operation === "check" ? runCheck() : runSnapshot();
  }
  else if (command.operation === "verify")
    return runVerify();
  else if (command.operation !== "read" && command.operation !== "act" && command.operation !== "locate")
    throw new Error("Unknown page operation.");

  if (command.operation === "read" && command.all)
    return runReadAll();
  const resolved = resolveTarget();
  if ("ok" in resolved)
    return resolved;
  if (command.operation === "locate")
    return runLocate(resolved);
  else if (command.operation === "read")
    return runRead(resolved);
  else if (command.operation === "act")
    return runAct(resolved);
  else throw new Error("Unknown page operation.");
}
