export type FilterDialogCriteria = {
  from: string; to: string; subject: string; hasWords: string; doesNotHave: string;
  hasAttachment: boolean; excludeChats: boolean;
  size: { amount: string; operator: "larger" | "smaller"; unitIndex: 0 | 1 | 2 } | null;
};
export type FilterDialogActions = {
  label: string | null; skipInbox: boolean; markRead: boolean; star: boolean;
  neverSpam: boolean; neverImportant: boolean; applyToExisting: boolean;
};
export type ActionClickPoint = { name: string; x: number; y: number };
export type CriteriaFieldStep = { name: string; selector: string; value: string; clear: boolean };
export type MenuClickStep = { x: number; y: number; index: number };
export type UserClickInfo = { type: "click" | "pointerup" | "keydown"; isTrusted: boolean; elapsedMs: number };
export type FilterDialogCommand =
  | { step: "waitReady"; filterId: string | null }
  | { step: "open"; filterId: string | null }
  | { step: "openPoint"; filterId: string | null }
  | { step: "waitDialog"; which: "criteria" | "actions"; ms: number }
  | { step: "fillCriteria"; criteria: FilterDialogCriteria }
  | { step: "criteriaPlan"; criteria: FilterDialogCriteria }
  | { step: "focusCriteriaField"; selector: string }
  | { step: "criteriaContinuePoint"; criteria: FilterDialogCriteria }
  | { step: "fillActions"; actions: FilterDialogActions }
  | { step: "actionPlan"; actions: FilterDialogActions }
  | { step: "menuOptionPoint"; target: { name: string } | { index: number }; prefix: string }
  | { step: "verifyActions"; actions: FilterDialogActions }
  | { step: "submit" }
  | { step: "submitPoint" }
  | { step: "submitButtonInfo" }
  | { step: "focusState" }
  | { step: "userClickWatch"; action: "start" | "ensure" | "read" | "stop" };
export type FilterDialogStepResult =
  | { kind: "ok"; closed?: boolean }
  | { kind: "point"; x: number; y: number }
  | { kind: "button"; label: string }
  | { kind: "focusState"; visibility: string; hasFocus: boolean }
  | { kind: "waitState"; actionsDialogOpen: boolean; criteriaDialogOpen: boolean; watching: boolean; trustedClick: UserClickInfo | null; untrustedClick: UserClickInfo | null }
  | { kind: "criteriaPlan"; fields: CriteriaFieldStep[]; sizeOperator: MenuClickStep | null; sizeUnit: MenuClickStep | null; clicks: ActionClickPoint[] }
  | { kind: "actionPlan"; clicks: ActionClickPoint[]; labelDropdown: { x: number; y: number } | null }
  | { kind: "ready"; filterFound: boolean }
  | { kind: "waiting" }
  | { kind: "failed"; reason: string };

// Runs in the Gmail tab (isolated world) to drive Gmail's own filter create/edit dialog without screen coordinates or
// localized text. Never touches delete, forward, template or category actions and refuses if any of them is checked.
export async function gmailFilterDialogPage(command: FilterDialogCommand): Promise<FilterDialogStepResult>
{
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async <T>(find: () => T | null | undefined, ms: number): Promise<T | null> =>
  {
    const end = Date.now() + ms;
    for (;;)
    {
      const found = find();
      if (found)
        return found;
      if (Date.now() >= end)
        return null;
      await sleep(100);
    }
  };
  const visible = (element: Element | null | undefined): element is HTMLElement =>
  {
    if (!(element instanceof HTMLElement) || !element.isConnected)
      return false;
    if (typeof element.checkVisibility === "function")
      return element.checkVisibility();
    const style = getComputedStyle(element);
    return style.display !== "none" && style.visibility !== "hidden" && !element.hasAttribute("hidden");
  };
  const centerOf = (element: HTMLElement, requireHit = false): { x: number; y: number } | null =>
  {
    const clampedBox = () =>
    {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0)
        return null;
      const left = Math.max(rect.left, 0);
      const top = Math.max(rect.top, 0);
      const right = Math.min(rect.right, window.innerWidth || rect.right);
      const bottom = Math.min(rect.bottom, window.innerHeight || rect.bottom);
      return right - left >= 1 && bottom - top >= 1 ? { left, top, right, bottom } : null;
    };
    const hitPoint = (): { x: number; y: number } | null =>
    {
      const box = clampedBox();
      if (!box)
        return null;
      if (typeof document.elementFromPoint !== "function")
        return { x: box.left + (box.right - box.left) / 2, y: box.top + (box.bottom - box.top) / 2 };
      for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75]])
      {
        const x = box.left + (box.right - box.left) * fx;
        const y = box.top + (box.bottom - box.top) * fy;
        const hit = document.elementFromPoint(x, y);
        if (hit && (hit === element || element.contains(hit) || hit.contains(element)))
          return { x, y };
      }
      return null;
    };
    const already = hitPoint();
    if (already)
      return already;
    element.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
    for (let parent = element.parentElement; parent; parent = parent.parentElement)
    {
      const style = getComputedStyle(parent);
      if (parent.scrollHeight > parent.clientHeight + 2 && /(auto|scroll|overlay)/.test(style.overflowY))
      {
        const elRect = element.getBoundingClientRect();
        const pRect = parent.getBoundingClientRect();
        if (elRect.top < pRect.top || elRect.bottom > pRect.bottom)
          parent.scrollTop += elRect.top - pRect.top - (pRect.height - elRect.height) / 2;
      }
    }
    const after = hitPoint();
    if (after || requireHit)
      return after;
    const box = clampedBox();
    return box ? { x: box.left + (box.right - box.left) / 2, y: box.top + (box.bottom - box.top) / 2 } : null;
  };
  const checkboxClickTarget = (box: HTMLInputElement): HTMLElement =>
  {
    const label = box.id ? box.closest("div.ZZ")?.querySelector<HTMLElement>(`label[for="${CSS.escape(box.id)}"]`) : null;
    if (label && visible(label))
      return label;
    return box;
  };
  const press = (element: HTMLElement) =>
  {
    element.scrollIntoView?.({ block: "center", inline: "nearest" });
    const init = { bubbles: true, cancelable: true, button: 0, view: window };
    for (const type of ["mousedown", "mouseup", "click"])
      element.dispatchEvent(new MouseEvent(type, init));
  };
  const fillInput = (input: HTMLInputElement, value: string) =>
  {
    input.focus();
    const descriptor: { set?: (this: Element, value: string) => void } | undefined = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
    if (descriptor?.set)
      descriptor.set.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const setChecked = (box: HTMLInputElement, wanted: boolean): boolean =>
  {
    if (box.checked !== wanted)
      box.click();
    return box.checked === wanted;
  };
  const normalize = (text: string | null | undefined) => (text ?? "").replace(/\u00a0/g, " ").trim();
  const visibleMenus = (exclude?: Element) => [...document.querySelectorAll<HTMLElement>("div.J-M, [role='menu'], [role='listbox']")]
    .filter(element => element !== exclude && !element.classList.contains("J-JN-M-I") && visible(element)
      && element.querySelectorAll("[role='option'], [role='menuitem'], .J-N").length >= 2);

  // Opens a Google Closure select listbox (div.J-JN-M-I) via DOM events (fallback when chrome.debugger is unavailable).
  const selectMenuDom = async (listbox: HTMLElement, target: { name: string } | { index: number }): Promise<string | null> =>
  {
    const before = new Set(visibleMenus(listbox));
    listbox.scrollIntoView?.({ block: "center", inline: "nearest" });
    listbox.focus();
    const rect = listbox.getBoundingClientRect();
    const point = { bubbles: true, cancelable: true, button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, view: window };
    const findMenu = () =>
    {
      const ownedId = listbox.getAttribute("aria-owns") ?? listbox.getAttribute("aria-controls");
      if (ownedId)
      {
        const owned = document.getElementById(ownedId);
        if (visible(owned) && owned.querySelectorAll("[role='option'], [role='menuitem'], .J-N").length >= 2)
          return owned;
      }
      return visibleMenus(listbox).find(menu => !before.has(menu)) ?? visibleMenus(listbox).at(-1) ?? null;
    };
    listbox.dispatchEvent(new MouseEvent("mousedown", point));
    let menu = await wait(findMenu, 400);
    if (!menu)
    {
      listbox.dispatchEvent(new MouseEvent("mouseup", point));
      listbox.dispatchEvent(new MouseEvent("click", point));
      menu = await wait(findMenu, 1_000);
    }
    if (!menu)
    {
      listbox.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      menu = await wait(findMenu, 1_000);
    }
    if (!menu)
      return "dropdown_did_not_open";
    const options = [...menu.querySelectorAll<HTMLElement>("[role='option'], [role='menuitem'], .J-N")].filter(visible);
    const choice = "index" in target
      ? options[target.index]
      : options.find(option => (option.textContent ?? "").trim() === target.name)
        ?? options.find(option => normalize(option.textContent) === target.name);
    if (!choice)
      return "name" in target ? `option_not_found:${target.name}` : `option_index_missing:${target.index}`;
    choice.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    const choiceRect = choice.getBoundingClientRect();
    const choicePoint = { bubbles: true, cancelable: true, button: 0, clientX: choiceRect.left + choiceRect.width / 2, clientY: choiceRect.top + choiceRect.height / 2, view: window };
    for (const type of ["mouseenter", "mouseover", "mousemove", "mousedown", "mouseup", "click"])
      choice.dispatchEvent(new MouseEvent(type, choicePoint));
    await wait(() => !visible(menu) || null, 1_500);
    return null;
  };

  const criteriaDialog = () => [...document.querySelectorAll<HTMLElement>("div.ZZ")]
    .find(element => visible(element) && visible(element.querySelector("input.aQa")) && visible(element.querySelector("div.bs0 button.mUIrbf-I"))) ?? null;
  const actionsDialog = () => [...document.querySelectorAll<HTMLElement>("div.ZZ")]
    .find(element => visible(element) && visible(element.querySelector("div.btl.lY")) && visible(element.querySelector("div.btl.bti button.UywwFc-I"))) ?? null;
  const editLinksFor = (filterId: string) => [...document.querySelectorAll<HTMLElement>("td.qS span.sA")]
    .filter(element => element.id.endsWith(`#${filterId}`) && visible(element));

  const locateOpenTrigger = (filterId: string | null): { trigger: HTMLElement } | { reason: string } =>
  {
    if (!filterId)
    {
      const trigger = [...document.querySelectorAll<HTMLElement>("td.rG span.sA")].find(visible) ?? null;
      return trigger ? { trigger } : { reason: "no_create_filter_link" };
    }
    const links = editLinksFor(filterId);
    if (links.length === 0)
      return { reason: "filter_not_in_table" };
    if (links.length !== 2)
      return { reason: "ambiguous_filter_links" };
    return { trigger: links[0] };
  };

  const criteriaFieldSpecs = (criteria: FilterDialogCriteria): [string, string, string][] => [
    ["from", "input.aQa", criteria.from],
    ["to", "input.aQf", criteria.to],
    ["subject", "input.aQd", criteria.subject],
    ["hasWords", "input.aQb", criteria.hasWords],
    ["doesNotHave", "input.aP9", criteria.doesNotHave],
  ];

  const fillCriteriaDom = async (criteria: FilterDialogCriteria): Promise<FilterDialogStepResult> =>
  {
    const dialog = criteriaDialog();
    if (!dialog)
      return { kind: "failed", reason: "no_criteria_dialog" };
    for (const [, selector, value] of criteriaFieldSpecs(criteria))
    {
      const input = dialog.querySelector<HTMLInputElement>(selector);
      if (!input)
        return { kind: "failed", reason: `missing_field:${selector}` };
      fillInput(input, value);
    }
    const sizeInput = dialog.querySelector<HTMLInputElement>("div.aQh input.nr");
    if (criteria.size)
    {
      const operatorBox = dialog.querySelector<HTMLElement>("div.aQi div[role='listbox']");
      const unitBox = dialog.querySelector<HTMLElement>("div.aQj div[role='listbox']");
      if (!sizeInput || !operatorBox || !unitBox)
        return { kind: "failed", reason: "missing_size_controls" };
      fillInput(sizeInput, criteria.size.amount);
      const operatorErr = await selectMenuDom(operatorBox, { index: criteria.size.operator === "larger" ? 0 : 1 });
      if (operatorErr)
        return { kind: "failed", reason: `size_operator:${operatorErr}` };
      const unitErr = await selectMenuDom(unitBox, { index: criteria.size.unitIndex });
      if (unitErr)
        return { kind: "failed", reason: `size_unit:${unitErr}` };
    }
    else if (sizeInput && sizeInput.value)
      fillInput(sizeInput, "");

    const checkboxes = [...dialog.querySelectorAll<HTMLInputElement>("input[type='checkbox']")];
    if (!checkboxes[0] || !setChecked(checkboxes[0], criteria.hasAttachment))
      return { kind: "failed", reason: "has_attachment_failed" };
    if (criteria.excludeChats)
    {
      if (!checkboxes[1])
        return { kind: "failed", reason: "no_exclude_chats_control" };
      if (!setChecked(checkboxes[1], true))
        return { kind: "failed", reason: "exclude_chats_failed" };
    }
    else if (checkboxes[1]?.checked)
      setChecked(checkboxes[1], false);

    const next = await wait(() =>
    {
      const button = dialog.querySelector<HTMLButtonElement>("div.bs0 button.mUIrbf-I");
      return button && !button.disabled && visible(button) ? button : null;
    }, 2_000);
    if (!next)
      return { kind: "failed", reason: "continue_button_disabled" };
    press(next);
    return await wait(actionsDialog, 8_000) ? { kind: "ok" } : { kind: "failed", reason: "no_actions_dialog" };
  };

  const buildCriteriaPlan = (criteria: FilterDialogCriteria): FilterDialogStepResult =>
  {
    const dialog = criteriaDialog();
    if (!dialog)
      return { kind: "failed", reason: "no_criteria_dialog" };
    const fields: CriteriaFieldStep[] = [];
    for (const [name, selector, value] of criteriaFieldSpecs(criteria))
    {
      const input = dialog.querySelector<HTMLInputElement>(selector);
      if (!input)
        return { kind: "failed", reason: `missing_field:${selector}` };
      if (input.value !== value)
        fields.push({ name, selector, value, clear: input.value.length > 0 });
    }
    const sizeInput = dialog.querySelector<HTMLInputElement>("div.aQh input.nr");
    let sizeOperator: MenuClickStep | null = null;
    let sizeUnit: MenuClickStep | null = null;
    if (criteria.size)
    {
      const operatorBox = dialog.querySelector<HTMLElement>("div.aQi div[role='listbox']");
      const unitBox = dialog.querySelector<HTMLElement>("div.aQj div[role='listbox']");
      const opPt = operatorBox ? centerOf(operatorBox) : null;
      const unitPt = unitBox ? centerOf(unitBox) : null;
      if (!sizeInput || !opPt || !unitPt)
        return { kind: "failed", reason: "missing_size_controls" };
      if (sizeInput.value !== criteria.size.amount)
        fields.push({ name: "size", selector: "div.aQh input.nr", value: criteria.size.amount, clear: sizeInput.value.length > 0 });
      sizeOperator = { ...opPt, index: criteria.size.operator === "larger" ? 0 : 1 };
      sizeUnit = { ...unitPt, index: criteria.size.unitIndex };
    }
    else if (sizeInput && sizeInput.value)
      fields.push({ name: "size", selector: "div.aQh input.nr", value: "", clear: true });
    const clicks: ActionClickPoint[] = [];
    const checkboxes = [...dialog.querySelectorAll<HTMLInputElement>("input[type='checkbox']")];
    if (!checkboxes[0])
      return { kind: "failed", reason: "has_attachment_failed" };
    if (checkboxes[0].checked !== criteria.hasAttachment)
    {
      const point = centerOf(checkboxClickTarget(checkboxes[0]));
      if (!point)
        return { kind: "failed", reason: "has_attachment_failed" };
      clicks.push({ name: "hasAttachment", ...point });
    }
    if (criteria.excludeChats && !checkboxes[1])
      return { kind: "failed", reason: "no_exclude_chats_control" };
    if (checkboxes[1] && checkboxes[1].checked !== criteria.excludeChats)
    {
      const point = centerOf(checkboxClickTarget(checkboxes[1]));
      if (!point)
        return { kind: "failed", reason: "exclude_chats_failed" };
      clicks.push({ name: "excludeChats", ...point });
    }
    return { kind: "criteriaPlan", fields, sizeOperator, sizeUnit, clicks };
  };

  const criteriaContinuePoint = async (criteria: FilterDialogCriteria): Promise<FilterDialogStepResult> =>
  {
    const dialog = criteriaDialog();
    if (!dialog)
      return { kind: "failed", reason: "no_criteria_dialog" };
    for (const [name, selector, value] of criteriaFieldSpecs(criteria))
    {
      const input = dialog.querySelector<HTMLInputElement>(selector);
      if (!input || input.value !== value)
        return { kind: "failed", reason: `field_not_filled:${name}` };
    }
    const sizeInput = dialog.querySelector<HTMLInputElement>("div.aQh input.nr");
    const expectedSize = criteria.size ? criteria.size.amount : "";
    if (sizeInput && sizeInput.value !== expectedSize)
      return { kind: "failed", reason: "field_not_filled:size" };
    const checkboxes = [...dialog.querySelectorAll<HTMLInputElement>("input[type='checkbox']")];
    if (!checkboxes[0] || checkboxes[0].checked !== criteria.hasAttachment)
      return { kind: "failed", reason: "has_attachment_failed" };
    if (criteria.excludeChats && !checkboxes[1]?.checked)
      return { kind: "failed", reason: "exclude_chats_failed" };
    if (!criteria.excludeChats && checkboxes[1]?.checked)
      return { kind: "failed", reason: "exclude_chats_failed" };
    const next = await wait(() =>
    {
      const button = dialog.querySelector<HTMLButtonElement>("div.bs0 button.mUIrbf-I");
      return button && !button.disabled && visible(button) ? button : null;
    }, 2_000);
    if (!next)
      return { kind: "failed", reason: "continue_button_disabled" };
    const point = centerOf(next);
    return point ? { kind: "point", ...point } : { kind: "failed", reason: "continue_button_disabled" };
  };

  const locateActions = (dialog: HTMLElement) =>
  {
    const rows = [...dialog.querySelectorAll<HTMLElement>("div.btl.lY div.lZ")];
    const isForward = (row: HTMLElement) => row.classList.contains("TGq7Ze") || row.querySelector("span.Z0, button.l0") !== null;
    const hasListbox = (row: HTMLElement) => row.querySelector("div.ZE[role='listbox']") !== null;
    const boxOf = (row: HTMLElement) => row.querySelector<HTMLInputElement>("input.btj[type='checkbox']");
    const labelIndex = rows.findIndex(row => hasListbox(row) && !isForward(row) && row.querySelector("div.ZE.IA") === null);
    if (labelIndex < 0)
      return null;
    const beforeLabel = rows.slice(0, labelIndex).filter(row => !hasListbox(row) && boxOf(row) !== null);
    const afterLabelPlain = rows.slice(labelIndex + 1).filter(row => !hasListbox(row) && !isForward(row) && boxOf(row) !== null);
    if (beforeLabel.length !== 3 || afterLabelPlain.length !== 4)
      return null;
    const forbidden = [afterLabelPlain[0], afterLabelPlain[2], ...rows.filter(isForward), ...rows.slice(labelIndex + 1).filter(hasListbox)]
      .map(boxOf).filter((box): box is HTMLInputElement => box !== null);
    return {
      skipInbox: boxOf(beforeLabel[0])!,
      markRead: boxOf(beforeLabel[1])!,
      star: boxOf(beforeLabel[2])!,
      labelBox: boxOf(rows[labelIndex])!,
      labelList: rows[labelIndex].querySelector<HTMLElement>("div.ZE[role='listbox']")!,
      neverSpam: boxOf(afterLabelPlain[1])!,
      neverImportant: boxOf(afterLabelPlain[3])!,
      forbidden,
    };
  };

  const fillActionsDom = async (actions: FilterDialogActions): Promise<FilterDialogStepResult> =>
  {
    const dialog = actionsDialog();
    if (!dialog)
      return { kind: "failed", reason: "no_actions_dialog" };
    const controls = locateActions(dialog);
    if (!controls)
      return { kind: "failed", reason: "actions_layout_changed" };
    if (controls.forbidden.some(box => box.checked))
      return { kind: "failed", reason: "forbidden_action_checked" };
    const toggles: [string, HTMLInputElement, boolean][] = [
      ["skipInbox", controls.skipInbox, actions.skipInbox],
      ["markRead", controls.markRead, actions.markRead],
      ["star", controls.star, actions.star],
      ["neverSpam", controls.neverSpam, actions.neverSpam],
      ["neverImportant", controls.neverImportant, actions.neverImportant],
    ];
    for (const [name, box, wanted] of toggles)
      if (!setChecked(box, wanted))
        return { kind: "failed", reason: `checkbox_failed:${name}` };
    if (actions.label)
    {
      const shown = () => normalize(controls.labelList.querySelector(".J-JN-M-I-Jm")?.textContent);
      if (shown() !== actions.label)
      {
        const error = await selectMenuDom(controls.labelList, { name: actions.label });
        if (error)
          return { kind: "failed", reason: `label:${error}` };
        if (!await wait(() => shown() === actions.label || null, 1_500))
          return { kind: "failed", reason: `label_not_selected:${actions.label}` };
      }
      if (!setChecked(controls.labelBox, true))
        return { kind: "failed", reason: "checkbox_failed:label" };
    }
    else if (!setChecked(controls.labelBox, false))
      return { kind: "failed", reason: "checkbox_failed:label" };

    const applyBox = dialog.querySelector<HTMLInputElement>("div.btl.ZQ input.btj[type='checkbox']");
    if (actions.applyToExisting)
    {
      if (!applyBox || !setChecked(applyBox, true))
        return { kind: "failed", reason: "checkbox_failed:applyToExisting" };
    }
    else if (applyBox?.checked && !setChecked(applyBox, false))
      return { kind: "failed", reason: "checkbox_failed:applyToExisting" };

    if (controls.forbidden.some(box => box.checked))
      return { kind: "failed", reason: "forbidden_action_checked" };
    return { kind: "ok" };
  };

  const buildActionPlan = (actions: FilterDialogActions): FilterDialogStepResult =>
  {
    const dialog = actionsDialog();
    if (!dialog)
      return { kind: "failed", reason: "no_actions_dialog" };
    const controls = locateActions(dialog);
    if (!controls)
      return { kind: "failed", reason: "actions_layout_changed" };
    if (controls.forbidden.some(box => box.checked))
      return { kind: "failed", reason: "forbidden_action_checked" };
    const clicks: ActionClickPoint[] = [];
    const toggles: [string, HTMLInputElement, boolean][] = [
      ["skipInbox", controls.skipInbox, actions.skipInbox],
      ["markRead", controls.markRead, actions.markRead],
      ["star", controls.star, actions.star],
      ["neverSpam", controls.neverSpam, actions.neverSpam],
      ["neverImportant", controls.neverImportant, actions.neverImportant],
    ];
    for (const [name, box, wanted] of toggles)
      if (box.checked !== wanted)
      {
        const point = centerOf(checkboxClickTarget(box));
        if (!point)
          return { kind: "failed", reason: `checkbox_failed:${name}` };
        clicks.push({ name, ...point });
      }
    let labelDropdown: { x: number; y: number } | null = null;
    if (actions.label)
    {
      const shown = normalize(controls.labelList.querySelector(".J-JN-M-I-Jm")?.textContent);
      // Match Gmail's manual and script flow: tick the label checkbox before opening the label dropdown.
      if (!controls.labelBox.checked)
      {
        const point = centerOf(checkboxClickTarget(controls.labelBox));
        if (!point)
          return { kind: "failed", reason: "checkbox_failed:label" };
        clicks.push({ name: "label", ...point });
      }
      if (shown !== actions.label)
      {
        const point = centerOf(controls.labelList);
        if (!point)
          return { kind: "failed", reason: "label:dropdown_did_not_open" };
        labelDropdown = point;
      }
    }
    else if (controls.labelBox.checked)
    {
      const point = centerOf(checkboxClickTarget(controls.labelBox));
      if (!point)
        return { kind: "failed", reason: "checkbox_failed:label" };
      clicks.push({ name: "label", ...point });
    }
    const applyBox = dialog.querySelector<HTMLInputElement>("div.btl.ZQ input.btj[type='checkbox']");
    if (actions.applyToExisting && (!applyBox || !applyBox.checked))
    {
      const point = applyBox ? centerOf(checkboxClickTarget(applyBox)) : null;
      if (!point)
        return { kind: "failed", reason: "checkbox_failed:applyToExisting" };
      clicks.push({ name: "applyToExisting", ...point });
    }
    else if (!actions.applyToExisting && applyBox?.checked)
    {
      const point = centerOf(checkboxClickTarget(applyBox));
      if (!point)
        return { kind: "failed", reason: "checkbox_failed:applyToExisting" };
      clicks.push({ name: "applyToExisting", ...point });
    }
    return { kind: "actionPlan", clicks, labelDropdown };
  };

  const menuOptionPoint = async (target: { name: string } | { index: number }, prefix: string): Promise<FilterDialogStepResult> =>
  {
    const menu = await wait(() => visibleMenus().at(-1) ?? null, 2_000);
    if (!menu)
      return { kind: "failed", reason: `${prefix}:dropdown_did_not_open` };
    const options = [...menu.querySelectorAll<HTMLElement>("[role='option'], [role='menuitem'], .J-N")].filter(visible);
    const choice = "index" in target
      ? options[target.index]
      : options.find(option => (option.textContent ?? "").trim() === target.name)
        ?? options.find(option => normalize(option.textContent) === target.name);
    if (!choice)
      return { kind: "failed", reason: "name" in target ? `${prefix}:option_not_found:${target.name}` : `${prefix}:option_index_missing:${target.index}` };
    const point = centerOf(choice);
    return point
      ? { kind: "point", ...point }
      : { kind: "failed", reason: "name" in target ? `${prefix}:option_not_found:${target.name}` : `${prefix}:option_index_missing:${target.index}` };
  };

  const verifyActions = (actions: FilterDialogActions): FilterDialogStepResult =>
  {
    const dialog = actionsDialog();
    const controls = dialog ? locateActions(dialog) : null;
    if (!dialog || !controls)
      return { kind: "failed", reason: "no_actions_dialog" };
    if (controls.forbidden.some(box => box.checked))
      return { kind: "failed", reason: "forbidden_action_checked" };
    const expected: [string, HTMLInputElement, boolean][] = [
      ["skipInbox", controls.skipInbox, actions.skipInbox],
      ["markRead", controls.markRead, actions.markRead],
      ["star", controls.star, actions.star],
      ["neverSpam", controls.neverSpam, actions.neverSpam],
      ["neverImportant", controls.neverImportant, actions.neverImportant],
      ["label", controls.labelBox, Boolean(actions.label)],
    ];
    for (const [name, box, wanted] of expected)
      if (box.checked !== wanted)
        return { kind: "failed", reason: `checkbox_failed:${name}` };
    if (actions.label && normalize(controls.labelList.querySelector(".J-JN-M-I-Jm")?.textContent) !== actions.label)
      return { kind: "failed", reason: `label_not_selected:${actions.label}` };
    const applyBox = dialog.querySelector<HTMLInputElement>("div.btl.ZQ input.btj[type='checkbox']");
    if (actions.applyToExisting && !applyBox?.checked)
      return { kind: "failed", reason: "checkbox_failed:applyToExisting" };
    if (!actions.applyToExisting && applyBox?.checked)
      return { kind: "failed", reason: "checkbox_failed:applyToExisting" };
    return { kind: "ok" };
  };

  const waitReady = (filterId: string | null): FilterDialogStepResult =>
  {
    const hasCreate = [...document.querySelectorAll<HTMLElement>("td.rG span.sA")].some(visible);
    if (!hasCreate)
      return { kind: "waiting" };
    return { kind: "ready", filterFound: !filterId || editLinksFor(filterId).length === 2 };
  };

  const openDom = async (filterId: string | null): Promise<FilterDialogStepResult> =>
  {
    const located = locateOpenTrigger(filterId);
    if ("reason" in located)
      return { kind: "failed", reason: located.reason };
    // Native DOM click in the isolated world (matching page.act click) works even when many filters push the link below the fold.
    located.trigger.click();
    return await wait(criteriaDialog, 6_000) ? { kind: "ok" } : { kind: "failed", reason: "no_criteria_dialog" };
  };

  const focusCriteriaField = (selector: string): FilterDialogStepResult =>
  {
    const dialog = criteriaDialog();
    const input = dialog?.querySelector<HTMLInputElement>(selector) ?? null;
    if (!input)
      return { kind: "failed", reason: `missing_field:${selector}` };
    const rect = input.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > (window.innerHeight || rect.bottom) || rect.left < 0 || rect.right > (window.innerWidth || rect.right))
      input.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
    input.focus();
    input.select?.();
    return { kind: "ok" };
  };

  const openPoint = (filterId: string | null): FilterDialogStepResult =>
  {
    const located = locateOpenTrigger(filterId);
    if ("reason" in located)
      return { kind: "failed", reason: located.reason };
    const point = centerOf(located.trigger, true);
    return point ? { kind: "point", ...point } : { kind: "failed", reason: "no_create_filter_link" };
  };

  const waitDialog = async (which: "criteria" | "actions", ms: number): Promise<FilterDialogStepResult> =>
  {
    const finder = which === "criteria" ? criteriaDialog : actionsDialog;
    const reason = which === "criteria" ? "no_criteria_dialog" : "no_actions_dialog";
    return await wait(finder, ms) ? { kind: "ok" } : { kind: "failed", reason };
  };

  const submitDom = async (): Promise<FilterDialogStepResult> =>
  {
    const dialog = actionsDialog();
    const button = dialog?.querySelector<HTMLButtonElement>("div.btl.bti button.UywwFc-I") ?? null;
    if (!button || !visible(button) || button.disabled)
      return { kind: "failed", reason: "no_submit_button" };
    button.scrollIntoView?.({ block: "center", inline: "nearest" });
    button.focus();
    const rect = button.getBoundingClientRect();
    const point = { bubbles: true, cancelable: true, button: 0, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, view: window };
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"])
      button.dispatchEvent(new MouseEvent(type, point));
    button.click();
    const closed = await wait(() => !actionsDialog() || null, 1_500) !== null;
    return { kind: "ok", closed };
  };

  const submitPoint = (): FilterDialogStepResult =>
  {
    const dialog = actionsDialog();
    const button = dialog?.querySelector<HTMLButtonElement>("div.btl.bti button.UywwFc-I") ?? null;
    if (!button || !visible(button) || button.disabled)
      return { kind: "failed", reason: "no_submit_button" };
    const point = centerOf(button);
    return point ? { kind: "point", ...point } : { kind: "failed", reason: "no_submit_button" };
  };

  const submitButtonInfo = (): FilterDialogStepResult =>
  {
    const dialog = actionsDialog();
    const button = dialog?.querySelector<HTMLButtonElement>("div.btl.bti button.UywwFc-I") ?? null;
    if (!button || !visible(button) || button.disabled)
      return { kind: "failed", reason: "no_submit_button" };
    const rect = button.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > (window.innerHeight || rect.bottom) || rect.left < 0 || rect.right > (window.innerWidth || rect.right))
      button.scrollIntoView?.({ block: "center", inline: "nearest" });
    const label = normalize(button.textContent) || normalize(button.getAttribute("aria-label")) || "Create filter";
    return { kind: "button", label };
  };

  // Document-level capture listeners survive Gmail re-rendering the dialog and run before Closure handlers; they record
  // only real primary-button/keyboard activations on the Step 2 save button together with event.isTrusted.
  const clickWatchKey = "__browserAgentFilterClickWatch";
  type ClickWatchState = {
    startedAt: number;
    pointerDownOnSave: boolean | null;
    pointerDownTrusted: boolean;
    trustedClick: UserClickInfo | null;
    untrustedClick: UserClickInfo | null;
    onPointerDown: (event: Event) => void;
    onPointerUp: (event: Event) => void;
    onClick: (event: Event) => void;
    onKeyDown: (event: Event) => void;
  };
  const nowMs = () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now();
  const saveButtonOf = (target: EventTarget | null, allowDisabled = false): HTMLButtonElement | null =>
  {
    const element = target && typeof target === "object" && "closest" in target ? target as Element : null;
    const button = element?.closest<HTMLButtonElement>("div.btl.bti button.UywwFc-I") ?? null;
    if (!button || (!allowDisabled && button.disabled) || !visible(button))
      return null;
    const dialog = button.closest<HTMLElement>("div.ZZ");
    return dialog && visible(dialog) && visible(dialog.querySelector("div.btl.lY")) ? button : null;
  };
  const detachClickWatch = (host: Record<string, ClickWatchState | undefined>) =>
  {
    const existing = host[clickWatchKey];
    if (!existing)
      return null;
    document.removeEventListener("pointerdown", existing.onPointerDown, true);
    document.removeEventListener("pointerup", existing.onPointerUp, true);
    document.removeEventListener("click", existing.onClick, true);
    document.removeEventListener("keydown", existing.onKeyDown, true);
    delete host[clickWatchKey];
    return existing;
  };
  const installClickWatch = (host: Record<string, ClickWatchState | undefined>): ClickWatchState =>
  {
    detachClickWatch(host);
    const state: ClickWatchState = {
      startedAt: nowMs(),
      pointerDownOnSave: null,
      pointerDownTrusted: false,
      trustedClick: null,
      untrustedClick: null,
      onPointerDown: () => {},
      onPointerUp: () => {},
      onClick: () => {},
      onKeyDown: () => {},
    };
    const record = (type: UserClickInfo["type"], isTrusted: boolean) =>
    {
      const info: UserClickInfo = { type, isTrusted, elapsedMs: Math.max(0, Math.round(nowMs() - state.startedAt)) };
      if (isTrusted)
      {
        if (!state.trustedClick)
          state.trustedClick = info;
        else if (state.trustedClick.type !== "click" && type === "click")
          state.trustedClick = { ...state.trustedClick, type: "click" };
      }
      else if (!state.untrustedClick)
        state.untrustedClick = info;
      else if (state.untrustedClick.type !== "click" && type === "click")
        state.untrustedClick = { ...state.untrustedClick, type: "click" };
    };
    const primaryButton = (event: Event) => !("button" in event) || (event as MouseEvent).button === 0;
    state.onPointerDown = (event: Event) =>
    {
      if (!primaryButton(event))
        return;
      const onSave = saveButtonOf(event.target) !== null;
      state.pointerDownOnSave = onSave;
      state.pointerDownTrusted = onSave && Boolean(event.isTrusted);
    };
    state.onPointerUp = (event: Event) =>
    {
      if (!primaryButton(event))
        return;
      const wasDownOnSave = state.pointerDownOnSave;
      const downTrusted = state.pointerDownTrusted;
      state.pointerDownOnSave = null;
      state.pointerDownTrusted = false;
      if (wasDownOnSave === false)
        return;
      if (saveButtonOf(event.target, wasDownOnSave === true))
        record("pointerup", Boolean(event.isTrusted) && (wasDownOnSave === null || downTrusted));
    };
    state.onClick = (event: Event) =>
    {
      if (!primaryButton(event))
        return;
      if (saveButtonOf(event.target))
        record("click", Boolean(event.isTrusted));
    };
    state.onKeyDown = (event: Event) =>
    {
      const key = "key" in event ? (event as KeyboardEvent).key : "";
      if ((key === "Enter" || key === " ") && saveButtonOf(event.target))
        record("keydown", Boolean(event.isTrusted));
    };
    document.addEventListener("pointerdown", state.onPointerDown, true);
    document.addEventListener("pointerup", state.onPointerUp, true);
    document.addEventListener("click", state.onClick, true);
    document.addEventListener("keydown", state.onKeyDown, true);
    host[clickWatchKey] = state;
    return state;
  };
  const userClickWatch = (action: "start" | "ensure" | "read" | "stop"): FilterDialogStepResult =>
  {
    const host = window as unknown as Record<string, ClickWatchState | undefined>;
    let state: ClickWatchState | null;
    let watching: boolean;
    if (action === "start")
    {
      state = installClickWatch(host);
      watching = true;
    }
    else if (action === "ensure")
    {
      state = host[clickWatchKey] ?? installClickWatch(host);
      watching = true;
    }
    else if (action === "read")
    {
      state = host[clickWatchKey] ?? null;
      watching = state !== null;
    }
    else if (action === "stop")
    {
      state = detachClickWatch(host);
      watching = false;
    }
    else throw new Error("Unknown userClickWatch action.");
    return {
      kind: "waitState",
      actionsDialogOpen: actionsDialog() !== null,
      criteriaDialogOpen: criteriaDialog() !== null,
      watching,
      trustedClick: state?.trustedClick ?? null,
      untrustedClick: state?.untrustedClick ?? null,
    };
  };

  switch (command.step)
  {
    case "waitReady":
      return waitReady(command.filterId);
    case "open":
      return await openDom(command.filterId);
    case "openPoint":
      return openPoint(command.filterId);
    case "waitDialog":
      return await waitDialog(command.which, command.ms);
    case "fillCriteria":
      return await fillCriteriaDom(command.criteria);
    case "criteriaPlan":
      return buildCriteriaPlan(command.criteria);
    case "focusCriteriaField":
      return focusCriteriaField(command.selector);
    case "criteriaContinuePoint":
      return await criteriaContinuePoint(command.criteria);
    case "fillActions":
      return await fillActionsDom(command.actions);
    case "actionPlan":
      return buildActionPlan(command.actions);
    case "menuOptionPoint":
      return await menuOptionPoint(command.target, command.prefix);
    case "verifyActions":
      return verifyActions(command.actions);
    case "submit":
      return await submitDom();
    case "submitPoint":
      return submitPoint();
    case "submitButtonInfo":
      return submitButtonInfo();
    case "focusState":
      return { kind: "focusState", visibility: document.visibilityState, hasFocus: typeof document.hasFocus === "function" ? document.hasFocus() : false };
    case "userClickWatch":
      return userClickWatch(command.action);
    default: throw new Error("Unknown filter dialog step.");
  }
}
